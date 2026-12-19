'use strict';

const fs = require('node:fs');
const io = fs.promises;
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { ROOT } = require('./db');
const comfy = require('./comfyui');

const extract = promisify(execFile);
const ARCHIVE = {
  url: 'https://github.com/Comfy-Org/ComfyUI/releases/download/v0.46.0/ComfyUI_windows_portable_nvidia.7z',
  size: 2085169944,
  sha: '6a5255c7ec01fdc54bdbd8e4507073cf6acda2fbeea74ae1829a50681af5fac6',
};
const MODEL = {
  url: 'https://civitai.com/api/download/models/2947166?fileId=2826432',
  size: 6775464.119140625 * 1024,
  sha: '635f3a0b8c8f56f00d45b3dff14ba2a1abc68a96828fabb48b38ac3924bef031',
};

function problem(code, status, message) {
  return Object.assign(new Error(message), { code, status });
}

async function stat(p) {
  try { return await io.stat(p); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function hashFile(file, signal) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

async function openDownload(url, { offset, token, signal }) {
  let current = new URL(url);
  for (let i = 0; i <= 5; i++) {
    if (current.protocol !== 'https:' || current.username || current.password)
      throw problem('SOURCE_UNAVAILABLE', 502, 'Источник загрузки недоступен');
    const headers = { 'Accept-Encoding': 'identity' };
    if (offset) headers.Range = 'bytes=' + offset + '-';
    if (token && current.origin === 'https://civitai.com') headers.Authorization = 'Bearer ' + token;
    const response = await fetch(current, { headers, redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]) });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const destination = response.headers.get('location');
    await response.body?.cancel();
    if (!destination) break;
    current = new URL(destination, current);
    const host = current.hostname;
    if (!['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'civitai.com'].includes(host)
      && !host.endsWith('.civitai.com') && !host.endsWith('.r2.cloudflarestorage.com'))
      throw problem('SOURCE_UNAVAILABLE', 502, 'Неизвестный сервер загрузки');
  }
  throw problem('SOURCE_UNAVAILABLE', 502, 'Источник загрузки недоступен');
}

async function transfer(asset, file, signal, progress, token) {
  const existing = await stat(file);
  if (existing) {
    if (existing.size === asset.size && await hashFile(file, signal) === asset.sha) return;
    throw problem('DESTINATION_EXISTS', 409, 'Файл назначения уже существует и отличается от ожидаемого');
  }
  const part = file + '.part';
  let offset = (await stat(part))?.size || 0;
  if (offset > asset.size) {
    await io.unlink(part);
    offset = 0;
  }
  if (offset < asset.size) {
    let response = await openDownload(asset.url, { offset, signal });
    if (response.status === 401) {
      await response.body?.cancel();
      if (!token) throw problem('CIVITAI_KEY_REQUIRED', 401, 'Нужен ключ Civitai');
      response = await openDownload(asset.url, { offset, token, signal });
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw problem(response.status === 401 ? 'CIVITAI_KEY_REJECTED' : 'SOURCE_UNAVAILABLE',
        502, response.status === 401 ? 'Civitai отклонил ключ' : 'Источник загрузки недоступен');
    }
    if (response.status === 200) offset = 0;
    else if (response.status !== 206 || !response.headers.get('content-range')?.startsWith('bytes ' + offset + '-')) {
      await response.body.cancel();
      throw problem('BAD_RANGE', 502, 'Источник вернул другой диапазон файла');
    }
    let bytes = offset;
    progress(bytes, asset.size);
    const meter = new Transform({
      transform(chunk, _, callback) {
        bytes += chunk.length;
        if (bytes > asset.size) return callback(problem('BAD_SIZE', 502, 'Размер файла превышает ожидаемый'));
        progress(bytes, asset.size);
        callback(null, chunk);
      },
    });
    let timer;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => meter.destroy(problem('DOWNLOAD_IDLE', 504, 'Источник перестал передавать данные')), 45_000);
      timer.unref();
    };
    meter.on('data', refresh);
    refresh();
    try {
      await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(part, { flags: offset ? 'a' : 'w' }), { signal });
    } finally { clearTimeout(timer); }
  }
  if ((await stat(part))?.size !== asset.size) throw problem('BAD_SIZE', 502, 'Загрузка файла прервалась');
  if (await hashFile(part, signal) !== asset.sha) {
    await io.unlink(part);
    throw problem('BAD_HASH', 502, 'Контрольная сумма файла не совпала');
  }
  await io.link(part, file);
  await io.unlink(part);
}

async function download(asset, file, signal, progress, token) {
  try {
    await transfer(asset, file, signal, progress, token);
  } catch (error) {
    if (signal.aborted) {
      await io.unlink(file + '.part').catch(cleanup => { if (cleanup.code !== 'ENOENT') throw cleanup; });
    }
    throw error;
  }
}

async function install(folder, { signal, progress, token }) {
  if (process.platform !== 'win32') throw problem('WINDOWS_REQUIRED', 400, 'Мастер поддерживает Windows с NVIDIA');
  const extractor = path.join(ROOT, 'tools', 'bin', '7zr.exe');
  const expected = '256feca8e274e5da655e2a284fabafd9f554365eb164862089dacd4e8276d282';
  if (await hashFile(extractor, signal).catch(() => '') !== expected)
    throw problem('EXTRACTOR_MISSING', 503, 'Распаковщик поставки отсутствует или повреждён');
  const root = await io.realpath(folder);
  const free = await io.statfs(root, { bigint: true });
  const required = 15_000_000_000n;
  const available = free.bavail * free.bsize;
  if (available < required) throw problem('DISK_SPACE', 507, 'Нужно ' + required + ' байт, доступно ' + available + ' байт');
  const destination = path.join(root, 'ComfyUI_windows_portable');
  const modelDir = path.join(destination, 'ComfyUI', 'models', 'checkpoints');
  const archive = path.join(root, 'ComfyUI-v0.46.0-nvidia.7z');
  if (!await stat(destination)) {
    await download(ARCHIVE, archive, signal, (loaded, total) => progress('archive', loaded, total));
    progress('extract');
    const staging = await io.mkdtemp(path.join(root, '.sanguine-comfy-'));
    try {
      await extract(extractor, ['x', archive, '-o' + staging, '-y'], {
        signal, windowsHide: true, timeout: 20 * 60_000, maxBuffer: 1024 * 1024,
      });
      const unpacked = path.join(staging, 'ComfyUI_windows_portable');
      await io.access(path.join(unpacked, 'ComfyUI', 'main.py'));
      await io.rename(unpacked, destination);
    } finally {
      await io.rm(staging, { recursive: true, force: true });
    }
    await io.unlink(archive);
  }
  await io.access(path.join(destination, 'ComfyUI', 'main.py'));
  await io.mkdir(modelDir, { recursive: true });
  await download(MODEL, path.join(modelDir, 'illustriousRealism_bss_fp16_v40.safetensors'), signal,
    (loaded, total) => progress('model', loaded, total), token);
  signal.throwIfAborted();
  progress('verify');
  const cfg = { ...comfy.config(), dir: destination };
  if (!await comfy.isUp(cfg.baseUrl)) {
    try { await comfy.ensureRunning(cfg, { isCancelled: () => signal.aborted }); }
    finally { await comfy.stopLaunched(); }
  }
  return destination;
}

function civitaiId(link) {
  const url = new URL(link);
  if (url.origin !== 'https://civitai.com' || !/^\/models\/\d+(?:\/[^/]+)?\/?$/.test(url.pathname))
    throw problem('INVALID_MODEL', 400, 'Ожидается ссылка на модель Civitai');
  const id = url.searchParams.get('modelVersionId') || '';
  if (id && !/^\d+$/.test(id)) throw problem('INVALID_MODEL', 400, 'Неизвестная версия модели');
  return { model: url.pathname.split('/')[2], version: id };
}

async function identify(link, signal) {
  let ids;
  try { ids = civitaiId(link); }
  catch { throw problem('INVALID_MODEL', 400, 'Ожидается ссылка на модель Civitai'); }
  const address = 'https://civitai.com/api/v1/' + (ids.version ? 'model-versions/' + ids.version : 'models/' + ids.model);
  const response = await fetch(address, { signal, redirect: 'error' });
  if (!response.ok) throw problem('SOURCE_UNAVAILABLE', 502, 'Civitai не вернул метаданные модели');
  const doc = await response.json();
  const version = ids.version ? doc : doc.modelVersions?.[0];
  if (ids.version && String(version?.modelId) !== ids.model) throw problem('INVALID_MODEL', 400, 'Версия относится к другой модели');
  const type = doc.type || version?.model?.type;
  if (!['Checkpoint', 'LORA'].includes(type)) throw problem('INVALID_MODEL', 422, 'Поддерживаются только checkpoint и LoRA');
  const file = version?.files?.find(item => item.primary && item.name?.endsWith('.safetensors'));
  const size = file?.sizeKB * 1024;
  const sha = file?.hashes?.SHA256?.toLowerCase();
  if (!file || !/^[a-z0-9][\w .()-]*\.safetensors$/i.test(file.name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(file.name) || !Number.isSafeInteger(size) || size <= 0 ||
      !sha || !/^[a-f0-9]{64}$/.test(sha) || !Number.isSafeInteger(file.id) || !Number.isSafeInteger(version.id))
    throw problem('INVALID_MODEL', 422, 'У модели нет проверяемого основного файла Safetensors');
  return {
    type, name: file.name, size, sha,
    url: 'https://civitai.com/api/download/models/' + version.id + '?fileId=' + file.id,
  };
}

async function installModel(asset, { signal, progress, token }) {
  const cfg = comfy.config();
  if (!cfg.dir) throw problem('COMFY_NOT_CONFIGURED', 409, 'Сначала укажите папку ComfyUI');
  const dir = await io.realpath(cfg.dir);
  const portable = await stat(path.join(dir, 'ComfyUI', 'main.py'));
  if (!portable && !await stat(path.join(dir, 'main.py')))
    throw problem('COMFY_NOT_CONFIGURED', 409, 'Папка ComfyUI не содержит main.py');
  const target = path.join(dir, ...(portable ? ['ComfyUI'] : []), 'models', asset.type === 'LORA' ? 'loras' : 'checkpoints');
  await io.mkdir(target, { recursive: true });
  const free = await io.statfs(target, { bigint: true });
  if (free.bavail * free.bsize < BigInt(asset.size)) throw problem('DISK_SPACE', 507, 'Недостаточно места для модели');
  await download(asset, path.join(target, asset.name), signal, (loaded, total) => progress('model', loaded, total), token);
}


async function verifyKey(token, signal) {
  if (!token) return false;
  const response = await openDownload(MODEL.url, { offset: 1, token, signal });
  await response.body?.cancel();
  return response.ok;
}

module.exports = { install, identify, installModel, verifyKey };
