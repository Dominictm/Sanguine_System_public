'use strict';

const fs = require('node:fs');
const io = fs.promises;
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { writeFileAtomic } = require('./db');
const llama = require('./llamacpp/paths');
const models = require('./llamacpp/models');
const comfy = require('./comfyui');

const CATALOG = [
  { modelId: 'qwen-2.5-1.5b-instruct-q4-k-m', engine: 'llamacpp', name: 'Qwen2.5 1.5B Instruct Q4_K_M',
    publisher: 'Qwen', format: 'GGUF', license: 'Apache-2.0', licenseFile: 'LICENSE',
    repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF', revision: '91cad51170dc346986eccefdc2dd33a9da36ead9',
    filename: 'qwen2.5-1.5b-instruct-q4_k_m.gguf', size: 1117320736,
    sha: '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e' },
  { modelId: 'sdxl-base-1.0', engine: 'comfyui', name: 'SDXL Base 1.0',
    publisher: 'Stability AI', format: 'Safetensors', license: 'Open RAIL++', licenseFile: 'LICENSE.md',
    repo: 'stabilityai/stable-diffusion-xl-base-1.0', revision: '462165984030d82259a11f4367a4eed129e94a7b',
    filename: 'sd_xl_base_1.0.safetensors', size: 6938078334,
    sha: '31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b' },
];
const HOSTS = new Set(['huggingface.co', 'us.aws.cdn.hf.co']);
const ACTIVE = new Set(['preparing', 'downloading', 'verifying', 'publishing']);
const issue = (code, status = 409) => Object.assign(new Error(code), { code, status });
const source = (m, action, file) => 'https://huggingface.co/' + m.repo + '/' + action + '/' + m.revision + '/' + file;
const inside = (root, dir) => {
  const rel = path.relative(root, dir);
  return rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};
const stat = p => io.lstat(p).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

async function destination(model, create = false) {
  let root, dir, configuration;
  if (model.engine === 'llamacpp') {
    if (create) await llama.ensureDirs();
    root = llama.llmRoot();
    dir = llama.modelsDir();
    configuration = path.resolve(root);
  } else {
    const cfg = comfy.config();
    const host = new URL(cfg.baseUrl).hostname;
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host) || !cfg.dir) throw issue('DESTINATION_UNAVAILABLE');
    const options = comfy.modelRoots(cfg.dir, 'checkpoints');
    if (options.length !== 1) throw issue('DESTINATION_UNAVAILABLE');
    root = cfg.dir;
    [dir] = options;
    configuration = JSON.stringify([cfg.baseUrl, path.resolve(root)]);
  }
  const [physicalRoot, physicalDir] = await Promise.all([io.realpath(root), io.realpath(dir)]);
  const identity = await io.stat(physicalDir);
  if (!inside(physicalRoot, physicalDir) || !identity.isDirectory()) throw issue('DESTINATION_UNAVAILABLE');
  return { dir: physicalDir, configuration, dev: identity.dev, ino: identity.ino };
}

const sameDestination = (a, b) => a?.dir === b?.dir && a?.configuration === b?.configuration && a?.dev === b?.dev && a?.ino === b?.ino;

async function detect(model) {
  if (model.engine === 'llamacpp') {
    if (!llama.isInstalled()) return 'engineUnavailable';
    return (await models.list()).some(item => item.id === model.filename) ? 'ready' : 'notListed';
  }
  const { baseUrl } = comfy.config();
  if (!await comfy.isUp(baseUrl)) return 'engineUnavailable';
  return (await comfy.listCheckpoints(baseUrl)).includes(model.filename) ? 'ready' : 'notListed';
}

async function matches(file, model, signal) {
  const info = await stat(file);
  if (!info) return null;
  if (!info.isFile() || info.size !== model.size) return false;
  const sha = createHash('sha256');
  for await (const block of fs.createReadStream(file, { signal })) sha.update(block);
  return sha.digest('hex') === model.sha && fingerprint(await stat(file)) === fingerprint(info);
}

async function transfer(model, file, signal, update, fetcher) {
  let url = new URL(source(model, 'resolve', model.filename));
  let response;
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  let timer;
  const deadline = ms => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(issue('TIMEOUT', 504)), ms);
    timer.unref();
  };
  try {
    for (let redirects = 0; ; redirects++) {
      if (url.protocol !== 'https:' || url.port || url.username || url.password || !HOSTS.has(url.hostname))
        throw issue('SOURCE_REJECTED', 502);
      deadline(15000);
      try { response = await fetcher(url, { redirect: 'manual', signal: combined, headers: { 'Accept-Encoding': 'identity' } }); }
      catch (error) { if (combined.aborted) throw combined.reason; throw issue('NETWORK_ERROR', 502); }
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const next = response.headers.get('location');
      await response.body?.cancel();
      if (!next || redirects >= 5) throw issue('SOURCE_REJECTED', 502);
      try { url = new URL(next, url); } catch { throw issue('SOURCE_REJECTED', 502); }
    }
    if (response.status !== 200 || !response.body) throw issue('NETWORK_ERROR', 502);
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) !== model.size) throw issue('INTEGRITY_FAILED', 502);
    let bytes = 0;
    const sha = createHash('sha256');
    const meter = new Transform({
      transform(block, _, done) {
        deadline(30000);
        bytes += block.length;
        if (bytes > model.size) return done(issue('INTEGRITY_FAILED', 502));
        sha.update(block);
        update(bytes);
        done(null, block);
      },
    });
    deadline(30000);
    const input = Readable.fromWeb(response.body);
    let networkFailure = false;
    input.on('error', error => { networkFailure = !!error.cause || error.message === 'terminated'; });
    try { await pipeline(input, meter, fs.createWriteStream(file, { flags: 'wx' }), { signal: combined }); }
    catch (error) {
      if (combined.aborted) throw combined.reason;
      throw networkFailure ? issue('NETWORK_ERROR', 502) : error;
    }
    return { bytes, digest: sha.digest('hex') };
  } finally {
    clearTimeout(timer);
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
  }
}

// Keep the lock file in place: the operating system releases ownership when the
// helper exits. EOF on its stdin also releases it if the application crashes.
async function lockDirectory(dir) {
  const file = path.join(dir, 'owner.lock');
  const windows = process.platform === 'win32';
  const helper = windows
    ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $lock=[IO.File]::Open($env:VTM_DOWNLOAD_LOCK,'OpenOrCreate','ReadWrite','None'); " +
      "try { [Console]::WriteLine('LOCKED'); [void][Console]::In.ReadToEnd() } finally { $lock.Dispose() }"],
    { env: { ...process.env, VTM_DOWNLOAD_LOCK: file }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    : spawn('flock', ['--nonblock', file, process.execPath, '-e',
      'console.log("LOCKED"); process.stdin.resume()'], { stdio: ['pipe', 'pipe', 'ignore'] });
  helper.stdin.on('error', () => {});
  const exited = new Promise(resolveExit => {
    helper.once('exit', resolveExit);
    helper.once('error', resolveExit);
  });
  let timer;
  try {
    await Promise.race([
      new Promise(resolveReady => {
        let output = '';
        helper.stdout.on('data', chunk => {
          output += chunk.toString();
          if (output.includes('LOCKED\n') || output.includes('LOCKED\r\n')) resolveReady();
        });
      }),
      exited.then(() => { throw issue('DOWNLOADS_UNAVAILABLE', 503); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(issue('DOWNLOADS_UNAVAILABLE', 503)), 5000); }),
    ]);
  } catch (error) {
    helper.stdin.end();
    helper.kill();
    throw error;
  } finally { clearTimeout(timer); }
  helper.unref();
  helper.stdout.unref?.();
  helper.stdin.unref?.();
  return {
    async close() {
      helper.ref();
      helper.stdin.end();
      await exited;
    },
  };
}

function fingerprint(info) {
  return info?.isFile() ? [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':') : null;
}

function createModelDownloads({ catalog = CATALOG, resolve = destination, discover = detect,
  fetcher = (...args) => fetch(...args), home = () => path.join(llama.llmRoot(), '.model-downloads') } = {}) {
  const records = new Map();
  let owner, opening, active, journal;
  let writes = Promise.resolve();
  const save = () => {
    const snapshot = JSON.stringify([...records.values()]);
    const pending = writes.then(() => writeFileAtomic(journal, snapshot, 'utf8'));
    writes = pending.catch(() => {});
    return pending;
  };
  const tmp = (job, target) => path.join(target.dir, '.model-' + job.id + '.part');
  const final = (model, target) => path.join(target.dir, model.filename);
  const cleanup = async job => {
    if (!job.target) return;
    const real = await io.realpath(job.target.dir);
    const identity = await io.stat(real);
    if (real !== job.target.dir || identity.dev !== job.target.dev || identity.ino !== job.target.ino)
      throw issue('DESTINATION_CHANGED');
    await io.unlink(tmp(job, job.target)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  };
  const modelOf = id => catalog.find(item => item.modelId === id);
  async function refresh(job, model) {
    try {
      const target = await resolve(model);
      if (!sameDestination(target, job.target)) return 'notListed';
      const file = final(model, target);
      const current = fingerprint(await stat(file));
      if (!current || (current !== job.fileFingerprint && !await matches(file, model))) return 'notListed';
      const result = await discover(model, target);
      if (!sameDestination(await resolve(model), target) || fingerprint(await stat(file)) !== current) return 'notListed';
      job.fileFingerprint = current;
      return result;
    } catch { return 'checkFailed'; }
  }
  async function open() {
    if (owner) return;
    if (!opening) opening = (async () => {
      let lock;
      try {
        const dir = home();
        await io.mkdir(dir, { recursive: true });
        const canonical = await io.realpath(dir);
        lock = await lockDirectory(canonical);
        journal = path.join(canonical, 'jobs.json');
        const entries = JSON.parse(await io.readFile(journal, 'utf8').catch(error => {
          if (error.code === 'ENOENT') return '[]';
          throw error;
        }));
        records.clear();
        for (const job of entries) {
          const model = modelOf(job.modelId);
          if (!model || !/^[a-f0-9-]{36}$/.test(job.id)) continue;
          if (ACTIVE.has(job.state)) {
            let match = null;
            if (job.state === 'publishing' && job.target) {
              const current = await resolve(model).catch(() => null);
              if (sameDestination(current, job.target)) match = await matches(final(model, current), model).catch(() => null);
            }
            job.state = match === true ? 'installed' : match === false ? 'failed' : 'interrupted';
            job.errorCode = match === false ? 'FILE_CONFLICT' : null;
            if (match === true) job.detection = await refresh(job, model);
          }
          await cleanup(job).catch(() => console.warn('[model-downloads]', job.modelId, 'cleanup', 'DESTINATION_UNAVAILABLE'));
          records.set(job.id, job);
        }
        await save();
        owner = lock;
      } catch {
        await lock?.close();
        throw issue('DOWNLOADS_UNAVAILABLE', 503);
      }
    })().finally(() => { opening = null; });
    await opening;
  }

  const view = job => {
    if (!job) return null;
    const { target, fileFingerprint, ...rest } = job;
    return rest;
  };
  async function currentView(job, model, location) {
    const state = view(job);
    if (state?.state !== 'installed') return state;
    if (!sameDestination(location, job.target)) {
      state.detection = 'notListed';
      state.destinationChanged = true;
    } else {
      const current = fingerprint(await stat(final(model, location)).catch(() => null));
      state.fileMissing = !current;
      if (!current || current !== job.fileFingerprint) state.detection = 'notListed';
    }
    return state;
  }
  const transition = async (job, state) => {
    job.state = state;
    await save();
  };
  async function run(job, model, controller) {
    const { signal } = controller;
    try {
      job.target = await resolve(model, true).catch(error => { throw error.status ? error : issue('DESTINATION_UNAVAILABLE'); });
      const file = final(model, job.target);
      signal.throwIfAborted();
      const prior = await stat(file);
      if (prior) {
        await transition(job, 'verifying');
        if (!await matches(file, model, signal)) throw issue('FILE_CONFLICT');
        signal.throwIfAborted();
        await transition(job, 'publishing');
        if (!sameDestination(await resolve(model).catch(() => null), job.target)) throw issue('DESTINATION_CHANGED');
      } else {
        const free = await io.statfs(job.target.dir, { bigint: true });
        if (free.bavail * free.bsize < BigInt(model.size)) throw issue('NO_SPACE', 507);
        await transition(job, 'downloading');
        signal.throwIfAborted();
        const part = tmp(job, job.target);
        const { bytes, digest } = await transfer(model, part, signal, value => { job.receivedBytes = value; }, fetcher);
        await transition(job, 'verifying');
        if (bytes !== model.size || digest !== model.sha) throw issue('INTEGRITY_FAILED', 502);
        const fd = await io.open(part, 'r+');
        try { await fd.sync(); } finally { await fd.close(); }
        signal.throwIfAborted();
        // There is no await between the cancellation check and changing phase.
        await transition(job, 'publishing');
        if (!sameDestination(await resolve(model).catch(() => null), job.target)) throw issue('DESTINATION_CHANGED');
        try { await io.link(part, file); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          if (!await matches(file, model)) throw issue('FILE_CONFLICT');
        }
      }
      await cleanup(job).catch(() => console.warn('[model-downloads]', job.modelId, 'cleanup', 'DESTINATION_UNAVAILABLE'));
      job.receivedBytes = model.size;
      job.fileFingerprint = fingerprint(await stat(file));
      job.detection = await refresh(job, model);
      await transition(job, 'installed');
    } catch (error) {
      job.errorCode = signal.aborted ? null : error.status ? error.code : error.code === 'ENOSPC' ? 'NO_SPACE' : 'WRITE_FAILED';
      await transition(job, signal.aborted ? 'cancelled' : 'failed').catch(() => {});
    } finally {
      await cleanup(job).catch(() => console.warn('[model-downloads]', job.modelId, 'cleanup', 'DESTINATION_UNAVAILABLE'));
      console.info('[model-downloads]', job.modelId, job.state, job.errorCode || job.detection || '');
      active = null;
    }
  }

  function get(id) {
    const job = records.get(id);
    if (!job) throw issue('JOB_NOT_FOUND', 404);
    return job;
  }
  return {
    async close() {
      if (active) throw issue('DOWNLOAD_BUSY');
      if (owner) await owner.close();
      owner = null;
    },
    async list() {
      let available = true;
      try { await open(); } catch { available = false; }
      return Promise.all(catalog.map(async model => {
        const { sha, repo, revision, licenseFile, ...item } = model;
        const location = available ? await resolve(model, model.engine === 'llamacpp').catch(() => null) : null;
        const job = [...records.values()].reverse().find(entry => entry.modelId === model.modelId);
        const state = await currentView(job, model, location);
        return { ...item, manualUrl: source(model, 'resolve', model.filename), licenseUrl: source(model, 'blob', licenseFile),
          destination: location?.dir || null, canDownload: !!location, unavailableCode: available ? null : 'DOWNLOADS_UNAVAILABLE',
          job: state };
      }));
    },
    async start(modelId) {
      const model = modelOf(modelId);
      if (!model) throw issue('UNKNOWN_MODEL', 400);
      await open();
      if (active) {
        if (active.job.modelId === modelId) return view(active.job);
        throw issue('DOWNLOAD_BUSY');
      }
      const job = { id: randomUUID(), modelId, state: 'preparing', receivedBytes: 0, totalBytes: model.size, errorCode: null };
      const controller = new AbortController();
      active = { job, controller };
      records.set(job.id, job);
      run(job, model, controller);
      return view(job);
    },
    async status(id) {
      await open();
      const job = get(id);
      if (job.state !== 'installed') return view(job);
      const model = modelOf(job.modelId);
      return currentView(job, model, await resolve(model).catch(() => null));
    },
    async cancel(id) {
      await open();
      const job = get(id);
      if (active?.job === job && ['preparing', 'downloading', 'verifying'].includes(job.state)) active.controller.abort();
      return view(job);
    },
    async recheck(id) {
      await open();
      const job = get(id);
      if (job.state !== 'installed') throw issue('NOT_INSTALLED');
      job.detection = await refresh(job, modelOf(job.modelId));
      await save();
      return view(job);
    },
  };
}

module.exports = { createModelDownloads, destination };
