'use strict';
// Генерация изображений персонажей и локаций через локальный ComfyUI (spec doc/design/archive/comfyui).
// Генерация — фоновое задание (первая загрузка модели идёт минутами): POST запускает, GET опрашивает.
// Результат — кандидат в art/_candidates/, текущий арт не трогается до явного «Принять».

const express = require('express');
const path = require('path');
const fs = require('fs').promises;
const crypto = require('crypto');
const { serverError, aiRateLimit } = require('../lib/http');
const { ROOT, reqCity, charsDir, locsDir, getAllCharacters, findLocMdPath, invalidateChars, invalidateLocs, writeFileAtomic } = require('../lib/db');
const { parseLocation, parseDistrictMd, DISTRICT_FILENAME } = require('../lib/parsers');
const { saveCharacterArt, saveLocationArt, saveDistrictArt, readDistrictPrompts } = require('../lib/art-store');
const comfy = require('../lib/comfyui');
const { PORTRAIT_NEGATIVE_PROMPT, validPositivePrompt } = require('../lib/image-prompt-rules');
const libraryArt = require('../lib/library-art');
const libraryInstaller = require('../lib/comfyui-library-install');
const { isLocalRequest } = require('../lib/access');
const { createMonitor } = require('../lib/llamacpp/monitor');

const CITIES_DIR = path.join(ROOT, 'cities');
// Размер по умолчанию — если в промте нет «W×H» (spec FR14): персонаж — портрет, локация — пейзаж.
const KINDS = {
  library: { width: 1024, height: 1024, preset: 'square' },
  character: { width: 832, height: 1216, preset: 'portrait' },
  location:  { width: 1216, height: 832, preset: 'landscape' },
  district:  { width: 1216, height: 832, preset: 'landscape' },
};
const presetById = id => comfy.SIZE_PRESETS.find(p => p.id === id) || null;
// Размер, который модалка предлагает по умолчанию: из промта (подогнан к пресету) → по виду сущности.
function suggestedSize(kind, positive) {
  const fromPrompt = kind === 'library' ? null : comfy.promptSize(positive);
  return { promptSize: fromPrompt, preset: fromPrompt ? comfy.fitPreset(fromPrompt) : presetById(KINDS[kind].preset) };
}
const JOB_TTL_MS = 3600_000;
const SLUG_RE = /^[^\\/]+$/;
// Заглушки шаблонов карточек — это не промт (characters.js, _locCardTemplate).
const isPlaceholderPrompt = s => !s || /^⏳|^\[промт\]$/i.test(s.trim());

const jobs = new Map();          // jobId → { status, phase, step, steps, log, res, …, candidate, error }
let installJob = null;
let running = null;              // jobId текущей генерации (одна за раз — spec FR8)
const LOG_MAX = 200;

// Нагрузка CPU/RAM/GPU/VRAM — тот же монитор, что у модалки llama.cpp (spec FR10).
let monitorJob = null;
const monitor = createMonitor(s => { if (monitorJob) monitorJob.res = s; });

function _log(job, text) {
  const d = new Date();
  const hh = [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
  job.log.push(`[${hh}] ${text}`);
  if (job.log.length > LOG_MAX) job.log.splice(0, job.log.length - LOG_MAX);
}

// Оценка оставшегося времени по средней длительности шага (первый шаг — с загрузкой, не в счёт).
function _etaSec(job) {
  if (!['generating', 'refining'].includes(job.phase) || !job.steps || job.step < 2 || !job.stepT0) return null;
  const per = (job.stepAt - job.stepT0) / (job.step - 1);
  return Math.max(0, Math.round((per * (job.steps - job.step)) / 1000));
}

function _pruneJobs(now = Date.now()) {
  for (const [id, j] of jobs) if (j.finishedAt && now - j.finishedAt > JOB_TTL_MS) jobs.delete(id);
}

function _imgUrl(file) {
  return '/city-img/' + path.relative(CITIES_DIR, file).split(path.sep).map(encodeURIComponent).join('/');
}

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

// Выбранный «Образ» (location-image-quality FR4). Не задан — первый. Нецелое, отрицательное
// или за границами списка — 400: молча взять другой промт хуже, чем сказать об ошибке.
function _promptIndex(raw, len) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const max = Math.max(1, len) - 1;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > max)
    throw new HttpError(400, `promptIndex: ожидается целое от 0 до ${max}`);
  return raw;
}

// Список «Образов» локации: по элементу на блок «### Образ N — …», негатив — свой у каждого.
// Блоков нет (старый формат карточки) — один элемент из imagePrompt/negativePrompt.
function _locPrompts(loc) {
  const clean = v => isPlaceholderPrompt(v) ? '' : String(v || '').trim();
  const imgs = loc.imagePrompts || [];
  if (!imgs.length) return [{ title: '', positive: clean(loc.imagePrompt), negative: clean(loc.negativePrompt) }];
  return imgs.map((p, i) => ({ title: p.title || '', positive: clean(p.value),
    negative: clean((loc.negativePrompts || [])[i]?.value) }));
}

// Сущность карточки: папка, промты, запись принятого арта.
// promptIndex — выбранный «Образ» локации; у персонажа и района промт один (FR4).
async function resolveEntity(city, kind, slug, promptIndex) {
  if (!Object.hasOwn(KINDS, kind)) throw new HttpError(400, 'kind: ожидается character, location или district, либо library');
  slug = String(slug || '');
  if (!slug || !SLUG_RE.test(slug) || slug.includes('..')) throw new HttpError(400, 'Недопустимый slug');
  if (kind === 'library') {
    const [section, entry, extra] = slug.split(':');
    if (extra !== undefined || !libraryArt.validKey(section, entry)) throw new HttpError(400, 'Недопустимая запись библиотеки');
    const art = await libraryArt.resolve(section, entry);
    if (!art) throw new HttpError(404, 'Запись библиотеки не найдена');
    return {
      ...art, slug, dir: path.join(libraryArt.userRoot, '_jobs', section, entry),
      prompts: [{ ...art, title: '' }], promptIndex: 0,
      save: buffer => libraryArt.save(section, entry, buffer),
      candidateUrl: file => '/api/comfyui/library-candidate/' + encodeURIComponent(slug) + '/' + encodeURIComponent(file),
    };
  }
  if (kind === 'character') {
    const char = (await getAllCharacters(city)).find(c => c.slug === slug);
    if (!char) throw new HttpError(404, 'Персонаж не найден');
    const dir = path.join(charsDir(city), char.lineageFolder, char.slug);
    const prompts = [{ title: '',
      positive: isPlaceholderPrompt(char.imagePrompt) ? '' : char.imagePrompt.trim(),
      negative: isPlaceholderPrompt(char.negativePrompt)
        ? (validPositivePrompt('character', char.imagePrompt) ? PORTRAIT_NEGATIVE_PROMPT : '')
        : String(char.negativePrompt || '').trim() }];
    const sel = prompts[_promptIndex(promptIndex, prompts.length)];
    return {
      dir, slug, name: char.name, gender: char.gender && !char.gender.includes('⚠️') ? char.gender : '',
      prompts, promptIndex: prompts.indexOf(sel), positive: sel.positive, negative: sel.negative,
      save: async buf => { const r = await saveCharacterArt(dir, char.slug, buf, 'png'); invalidateChars(city); return r; },
    };
  }
  if (kind === 'district') {
    // findLocMdPath пропускает district.md (db.js) — резолвер района свой: папка района.
    // Инвалидация кэша локаций не нужна: getAllLocations art-папки районов не читает.
    const dir = path.join(locsDir(city), slug);
    const raw = await fs.readFile(path.join(dir, DISTRICT_FILENAME), 'utf-8').catch(() => null);
    if (raw === null) throw new HttpError(404, 'Район не найден');
    const { name } = parseDistrictMd(raw);
    const { positive, negative } = await readDistrictPrompts(dir);
    const prompts = [{ title: '',
      positive: isPlaceholderPrompt(positive) ? '' : positive.trim(),
      negative: isPlaceholderPrompt(negative) ? '' : negative.trim() }];
    const sel = prompts[_promptIndex(promptIndex, prompts.length)];
    return {
      dir, slug, name: name || slug,
      prompts, promptIndex: prompts.indexOf(sel), positive: sel.positive, negative: sel.negative,
      save: async buf => saveDistrictArt(dir, slug, buf, 'png'),
    };
  }
  const mdPath = await findLocMdPath(slug, city);
  if (!mdPath) throw new HttpError(404, 'Локация не найдена');
  const loc = parseLocation(await fs.readFile(mdPath, 'utf-8'), slug);
  const prompts = _locPrompts(loc);
  const idx = _promptIndex(promptIndex, prompts.length);
  return {
    dir: path.dirname(mdPath), slug, name: loc.title || slug,
    prompts, promptIndex: idx, positive: prompts[idx].positive, negative: prompts[idx].negative,
    save: async buf => { const r = await saveLocationArt(mdPath, slug, buf, 'png'); invalidateLocs(city); return r; },
  };
}

const candDir = ent => path.join(ent.dir, 'art', comfy.CANDIDATES_DIR);

async function listCandidates(ent) {
  const dir = candDir(ent);
  const files = (await fs.readdir(dir).catch(() => [])).filter(f => comfy.CANDIDATE_RE.test(f)).sort().reverse();
  return files.map(file => ({ file, url: candidateUrl(ent, file) }));
}

function candidateUrl(ent, file) {
  return ent.candidateUrl ? ent.candidateUrl(file) : _imgUrl(path.join(candDir(ent), file));
}

function _checkFile(file) {
  if (!comfy.CANDIDATE_RE.test(String(file || ''))) throw new HttpError(400, 'Недопустимое имя кандидата');
  return String(file);
}

// Архитектура каждой LoRA (sdxl / sd15 / flux / other / null) — настройки помечают несовместимые.
async function _loraArchMap(dir, loras) {
  const out = {};
  for (const n of loras) out[n] = await comfy.loraArch(dir, n);
  return out;
}

function _send(res, e) {
  if (e instanceof HttpError || e instanceof comfy.ComfyError) return res.status(e.status).json({ ok: false, error: e.message });
  return serverError(res, e);
}

module.exports = function comfyuiRouter({ makeGenerationClient, genTextWithRetry } = {}) {
  const router = express.Router();

  router.route('/api/comfyui/library-install')
    .all((req, res, next) => isLocalRequest(req) ? next() : res.sendStatus(403))
    .get((req, res) => {
      const { controller, ...job } = installJob || { status: 'idle' };
      res.json(job);
    })
    .post(express.json(), (req, res) => {
      const { folder, confirmed } = req.body || {};
      if (confirmed !== true || typeof folder !== 'string' || !path.isAbsolute(folder) || /[\r\n]/.test(folder))
        return res.status(400).json({ error: 'Подтвердите установку и укажите абсолютный путь к существующей папке' });
      if (running || installJob?.status === 'running') return res.status(409).json({ error: 'ComfyUI выполняет другую задачу' });
      const controller = new AbortController();
      const job = installJob = { controller, status: 'running', phase: 'checking' };
      libraryInstaller.install(folder, {
        signal: controller.signal, token: process.env.CIVITAI_API_KEY,
        progress: (phase, loaded, total) => Object.assign(job, { phase, loaded, total }),
      }).then(dir => Object.assign(job, { status: 'done', dir }), error => {
        const msg = error.code && error.status ? error.message : 'Установка не завершена. Проверьте папку и доступ к источнику.';
        Object.assign(job, { status: controller.signal.aborted ? 'cancelled' : 'error', error: msg, code: error.code });
      });
      res.status(202).json({ status: 'running' });
    })
    .delete((req, res) => {
      if (installJob?.status === 'running') installJob.controller.abort();
      res.sendStatus(204);
    });

  router.post('/api/comfyui/civitai/check-key', aiRateLimit, async (req, res) => {
    if (!isLocalRequest(req)) return res.sendStatus(403);
    try {
      const accepted = await libraryInstaller.verifyKey(process.env.CIVITAI_API_KEY, AbortSignal.timeout(15_000));
      res.json({ ok: true, accepted });
    } catch {
      res.status(502).json({ error: 'Не удалось проверить ключ Civitai' });
    }
  });

  router.post('/api/comfyui/civitai/inspect', aiRateLimit, express.json(), async (req, res) => {
    if (!isLocalRequest(req)) return res.sendStatus(403);
    try {
      const asset = await libraryInstaller.identify(req.body?.link, AbortSignal.timeout(15_000));
      const { url, ...file } = asset;
      res.json({ ok: true, file });
    } catch (error) {
      res.status(error.status || 502).json({ error: error.status ? error.message : 'Не удалось проверить модель' });
    }
  });
  router.post('/api/comfyui/civitai/download', aiRateLimit, express.json(), async (req, res) => {
    if (!isLocalRequest(req)) return res.sendStatus(403);
    if (running || installJob?.status === 'running') return res.sendStatus(409);
    const controller = new AbortController();
    const job = installJob = { controller, status: 'running', phase: 'checking', type: 'model' };
    try {
      const asset = await libraryInstaller.identify(req.body?.link, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
      if (asset.sha !== req.body?.sha) throw new HttpError(409, 'Файл модели изменился после проверки');
      res.status(202).json({ ok: true });
      await libraryInstaller.installModel(asset, {
        signal: controller.signal, token: process.env.CIVITAI_API_KEY,
        progress: (phase, loaded, total) => Object.assign(job, { phase, loaded, total }),
      });
      job.status = 'done';
    } catch (error) {
      const message = error.status ? error.message : 'Загрузка модели не завершена';
      Object.assign(job, { status: controller.signal.aborted ? 'cancelled' : 'error', error: message, code: error.code });
      if (!res.headersSent) res.status(error.status || 502).json({ error: message });
    }
  });

  router.post('/api/comfyui/portrait-assets', aiRateLimit, async (req, res) => {
    if (!isLocalRequest(req)) return res.sendStatus(403);
    if (running || installJob?.status === 'running')
      return res.status(409).json({ error: 'ComfyUI выполняет другую задачу' });
    const controller = new AbortController();
    const job = installJob = { controller, status: 'running', phase: 'checking', type: 'portrait-assets' };
    res.status(202).json({ ok: true });
    try {
      const cfg = comfy.config();
      const live = await comfy.isUp(cfg.baseUrl);
      for (const expected of comfy.PORTRAIT_ASSETS) {
        const isLora = expected.type === 'LORA';
        const names = await comfy.listLocalModels(cfg.dir, isLora ? 'loras' : 'checkpoints');
        if (live) names.push(...await (isLora ? comfy.listLoras(cfg.baseUrl) : comfy.listCheckpoints(cfg.baseUrl)));
        if (comfy.findPortraitAsset(names, expected.name)) continue;
        Object.assign(job, { phase: 'checking', asset: expected.name, loaded: 0, total: 0 });
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
        const asset = await libraryInstaller.identify(expected.link, signal);
        if (asset.name.toLowerCase() !== expected.name.toLowerCase() || asset.type !== expected.type)
          throw new HttpError(409, 'Файл портретного пресета изменился на Civitai');
        await libraryInstaller.installModel(asset, {
          signal: controller.signal, token: process.env.CIVITAI_API_KEY,
          progress: (phase, loaded, total) => Object.assign(job, { phase, loaded, total }),
        });
      }
      job.status = 'done';
    } catch (error) {
      Object.assign(job, { status: controller.signal.aborted ? 'cancelled' : 'error',
        error: error.status ? error.message : 'Загрузка файлов портрета не завершена' });
    }
  });

  router.get('/api/comfyui/status', async (req, res) => {
    try {
      const cfg = comfy.config();
      const cur = running && jobs.get(running);
      res.json({ ok: true, available: await comfy.isUp(cfg.baseUrl), baseUrl: cfg.baseUrl, dir: cfg.dir,
        busy: !!running, autostart: !!cfg.dir,
        // Идущее задание — чтобы страница после перезагрузки снова показала его модалку.
        job: cur ? { id: running, kind: cur.kind, slug: cur.slug } : null });
    } catch (e) { _send(res, e); }
  });

  // Профили генерации (profiles-spec §4.2): списки моделей и LoRA + сохранённые профили портретов и локаций.
  // ComfyUI не запущен — списки с диска из папки автозапуска (source: 'disk'), чтобы настроить заранее.
  router.get('/api/comfyui/profiles', async (req, res) => {
    try {
      const cfg = comfy.config();
      const available = await comfy.isUp(cfg.baseUrl);
      const [checkpoints, loras, profiles, files] = await Promise.all([
        available ? comfy.listCheckpoints(cfg.baseUrl) : comfy.listLocalModels(cfg.dir, 'checkpoints'),
        available ? comfy.listLoras(cfg.baseUrl) : comfy.listLocalModels(cfg.dir, 'loras'),
        comfy.loadProfiles(),
        comfy.familyFiles(cfg, available),
      ]);
      // selected — модель, которая реально возьмётся (сохранённая или по умолчанию вида).
      // defaults — что возьмётся при «По умолчанию».
      const selected = {}, defaults = {};
      const sdxlCheckpoints = checkpoints.filter(name => !['sd3', 'flux'].includes(comfy.ckptArch(name)));
      const painted = comfy.portraitPreset({ preset: comfy.PAINTED_PORTRAIT.id }, checkpoints, loras);
      for (const kind of comfy.KIND_LIST) {
        defaults[kind] = comfy.pickCheckpoint(sdxlCheckpoints, '', kind);
        const profile = profiles[kind];
        const active = comfy.activeProfile(profile);
        const ckpt = !active.family && comfy.isPortraitPreset(active.preset) && painted ? painted.ckpt : active.ckpt;
        selected[kind] = active.family === 'flux2' ? active.unet : active.family === 'sd35' ? ckpt
          : checkpoints.length ? comfy.pickCheckpoint(sdxlCheckpoints, ckpt, kind) : ckpt;
      }
      // Архитектура и «модель на тегах» каждого чекпоинта (и сохранённых, которых нет в списке).
      const ckptInfo = {};
      for (const name of [...checkpoints, ...Object.values(profiles).map(p => p.ckpt)]) if (name) ckptInfo[name] = comfy.ckptInfo(name);
      // recommended / loraSumMax — для подсказки и кнопки «Привести к рекомендуемому» (FR9):
      // набор и порог живут в коде одним местом (lib/comfyui.js), клиент их не дублирует.
      const hasLocalModels = checkpoints.length || Object.values(files).some(names => names.length);
      res.json({ ok: true, available, source: available ? 'live' : hasLocalModels ? 'disk' : 'none', checkpoints, loras, ckptInfo, files,
        loraArch: await _loraArchMap(cfg.dir, loras), profiles, selected, defaults, maxLoras: comfy.MAX_LORAS,
        recommended: comfy.RECOMMENDED_PROFILE, loraSumMax: comfy.LORA_SUM_MAX, placeKinds: comfy.PLACE_KINDS,
        paintedPortraitAvailable: !!painted, local: isLocalRequest(req),
        hasCivitaiKey: isLocalRequest(req) && !!process.env.CIVITAI_API_KEY });
    } catch (e) { _send(res, e); }
  });

  router.get('/api/comfyui/families', async (_, res) => {
    try {
      const profiles = await comfy.loadProfiles();
      res.json(Object.fromEntries(comfy.KIND_LIST.map(kind => [kind, profiles[kind].family || 'sdxl'])));
    } catch (e) { _send(res, e); }
  });

  router.put('/api/comfyui/profiles', express.json(), async (req, res) => {
    try {
      res.json({ ok: true, profiles: await comfy.saveProfiles(req.body) });
    } catch (e) { _send(res, e); }
  });

  // Данные окна перед генерацией (spec FR14): пресеты размеров, предложенный размер и чем будет нарисовано.
  router.get('/api/comfyui/prepare', async (req, res) => {
    try {
      const ent = await resolveEntity(reqCity(req), req.query.kind, req.query.slug);
      const { promptSize, preset } = suggestedSize(req.query.kind, ent.positive);
      // Размер подсказывается по каждому «Образу» отдельно: «W×H» бывает прописан только в одном
      // из них, и при смене выбора окно должно пересчитать подсказку, а не держать размер первого.
      const sizes = ent.prompts.map(p => {
        const s = suggestedSize(req.query.kind, p.positive);
        return { promptSize: s.promptSize, suggested: s.preset.id };
      });
      const profileRaw = comfy.activeProfile(req.query.kind === 'library' ? comfy.LIBRARY_PROFILE : (await comfy.loadProfiles())[req.query.kind]);
      let profile = profileRaw;
      // Чекпоинт по умолчанию для локаций и районов, если в профиле не выбран конкретный файл
      // (location-image-quality FR1): подбирается из доступных через pickCheckpoint.
      const isPlace = comfy.PLACE_KINDS.includes(req.query.kind);
      const ckpts = isPlace && !profileRaw.ckpt ? await (async () => {
        const cfg = comfy.config();
        const live = await comfy.isUp(cfg.baseUrl);
        return live ? comfy.listCheckpoints(cfg.baseUrl) : comfy.listLocalModels(cfg.dir, 'checkpoints');
      })() : null;
      if ((!profile.family || profile.family === 'sdxl') && comfy.isPortraitPreset(profile.preset)) {
        const cfg = comfy.config();
        const live = await comfy.isUp(cfg.baseUrl);
        const [checkpoints, loras] = await Promise.all([
          live ? comfy.listCheckpoints(cfg.baseUrl) : comfy.listLocalModels(cfg.dir, 'checkpoints'),
          live ? comfy.listLoras(cfg.baseUrl) : comfy.listLocalModels(cfg.dir, 'loras'),
        ]);
        // Файлов пресета нет — окно показывает сохранённый профиль, тот же, что возьмёт
        // generate() (lib/comfyui.js): иначе окно описывает одну генерацию, а идёт другая.
        profile = comfy.portraitPreset(profile, checkpoints, loras) || profile;
      }
      const finalCkpt = profile.ckpt || (ckpts ? comfy.pickSdxlCheckpoint(ckpts, '', req.query.kind) : '');
      res.json({ ok: true, name: ent.name, hasPrompt: !!ent.positive, presets: req.query.kind === 'library' ? [preset] : comfy.SIZE_PRESETS, promptSize, suggested: preset.id,
        // Список «Образов» для селекта в окне генерации (FR4); у персонажа и района он из одного элемента.
        prompts: ent.prompts.map((p, i) => ({ title: p.title, hasPrompt: !!p.positive, hasNegative: !!p.negative,
          promptSize: sizes[i].promptSize, suggested: sizes[i].suggested })),
        family: profile.family || 'sdxl', ckpt: profile.unet || finalCkpt, loras: profile.loras.map(({ name, strength }) => ({ name, strength })), detail: profile.family !== 'flux2' && !!profile.detail });
    } catch (e) { _send(res, e); }
  });

  router.post('/api/comfyui/generate', aiRateLimit, express.json(), async (req, res) => {
    try {
      _pruneJobs();
      const city = reqCity(req);
      const { kind, slug, size, promptIndex } = req.body || {};
      const ent = await resolveEntity(city, kind, slug, promptIndex);
      if (!ent.positive) throw new HttpError(400, 'Сначала сгенерируй или заполни промт для изображения.');
      // Размер — только из пресетов (SDXL ~1 Мп); не задан — из промта, затем по виду сущности.
      if (size !== undefined && size !== null && size !== '' && !presetById(size))
        throw new HttpError(400, `Неизвестный размер «${size}»`);
      const frame = kind !== 'library' && size ? presetById(size) : suggestedSize(kind, ent.positive).preset;
      if (installJob?.status === 'running') throw new HttpError(409, 'Идёт установка ComfyUI');
      if (running) {
        const cur = jobs.get(running);
        return res.status(409).json({ ok: false, error: 'Генерация изображения уже идёт — дождись её окончания.',
          job: cur ? { id: running, kind: cur.kind, slug: cur.slug } : null });
      }
      // Профиль вида: персонаж — портреты, локация и район — локации (profiles-spec FR5).
      const profile = kind === 'library' ? comfy.LIBRARY_PROFILE : (await comfy.loadProfiles())[kind];
      const cfg = { ...comfy.config(), profile };
      if (!await comfy.isUp(cfg.baseUrl)) {
        const problem = comfy.autostartProblem(cfg);
        if (problem) throw new HttpError(503, problem);
      }

      const jobId = crypto.randomUUID();
      const job = {
        status: 'running', phase: 'loading', startedAt: Date.now(), kind, slug: ent.slug, name: ent.name, city,
        width: frame.width, height: frame.height, size: frame.id, step: 0, steps: 0, stepT0: 0, stepAt: 0, log: [], warnings: [], res: null, ckpt: profile.ckpt || '',
        loras: [], detail: false, upscale: null,
        prompt: { positive: ent.positive, negative: ent.negative }, cancel: false,
      };
      jobs.set(jobId, job);
      running = jobId;
      res.status(202).json({ ok: true, jobId });

      (async () => {
        monitorJob = job;
        monitor.start();
        _log(job, `Генерация: ${ent.name} (${kind === 'character' ? 'персонаж' : kind === 'district' ? 'район' : kind === 'library' ? 'запись Библиотеки' : 'локация'})`
          + (ent.prompts.length > 1 ? ` · ${ent.prompts[ent.promptIndex].title || `Образ ${ent.promptIndex + 1}`}` : ''));
        try {
          const buf = await comfy.generate({ positive: ent.positive, negative: ent.negative, gender: ent.gender, kind,
            width: frame.width, height: frame.height }, cfg, {
            onPhase: p => { job.phase = p; },
            onLog: text => _log(job, text),
            // Предупреждение задания (FR16): в модалке — постоянным блоком, не строкой журнала,
            // которую пользователь не разворачивает. Один код — одна запись.
            onWarn: (code, text) => { if (!job.warnings.some(w => w.code === code)) job.warnings.push({ code, text }); },
            // Во вкладку «Промт» — то, что реально ушло в ComfyUI (с тегами пола и триггерами LoRA);
            // loras — только применённые (несовместимые и отсутствующие пропущены).
            onInfo: ({ ckpt, loras, detail, upscale, positive, negative, width, height }) => {
              job.ckpt = ckpt; job.detail = detail; job.upscale = upscale;
              job.width = width; job.height = height;   // размер готовой картинки (после детализации и апскейла)
              job.loras = loras.map(({ name, strength }) => ({ name, strength }));
              job.prompt = { positive, negative };
            },
            onProgress: ({ step, steps }) => {
              const now = Date.now();
              if (step <= 1 || !job.stepT0) job.stepT0 = now;
              job.step = step; job.steps = steps; job.stepAt = now;
            },
            isCancelled: () => job.cancel,
          });
          job.phase = 'saving';
          const dir = candDir(ent);
          await fs.mkdir(dir, { recursive: true });
          const file = `candidate_${Date.now()}.png`;
          await writeFileAtomic(path.join(dir, file), buf);
          job.candidate = { file, url: candidateUrl(ent, file) };
          _log(job, `Кандидат сохранён: ${file}`);
          job.phase = 'done';
          job.status = 'done';
        } catch (e) {
          if (job.cancel || e.status === 499) { job.status = 'cancelled'; _log(job, 'Генерация отменена'); }
          else {
            job.status = 'error';
            job.error = e instanceof comfy.ComfyError ? e.message : `Ошибка генерации: ${e.message}`;
            job.errorStatus = e.status || 500;
            _log(job, `Ошибка: ${job.error}`);
            console.error('[comfyui]', job.error);
          }
        } finally {
          job.finishedAt = Date.now();
          if (monitorJob === job) { monitor.stop(); monitorJob = null; }
          // ComfyUI, поднятый автозапуском, закрываем — освобождаем видеопамять (spec FR9).
          if (await comfy.stopLaunched().catch(() => false)) _log(job, 'ComfyUI закрыт — видеопамять освобождена');
          if (running === jobId) running = null;
        }
      })();
    } catch (e) { _send(res, e); }
  });

  router.get('/api/comfyui/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: 'Задание не найдено (сервер перезапускался?) — кандидат, если он готов, есть в карточке.' });
    const { status, phase, startedAt, finishedAt, candidate, error, errorStatus, kind, slug, name, width, height,
      step, steps, ckpt, loras, detail, upscale, prompt, res: resources } = job;
    res.json({ ok: true, status, phase, startedAt, finishedAt, elapsedMs: (finishedAt || Date.now()) - startedAt,
      candidate, error, errorStatus, kind, slug, name, width, height, step, steps, etaSec: _etaSec(job), ckpt, loras, detail, upscale, prompt,
      res: resources, log: job.log, warnings: job.warnings || [],
      stopping: running === req.params.id && status !== 'running' });
  });

  router.post('/api/comfyui/jobs/:id/cancel', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: 'Задание не найдено' });
    if (job.status !== 'running') return res.json({ ok: true, status: job.status });
    job.cancel = true;
    _log(job, 'Запрошена отмена…');
    res.json({ ok: true, status: 'cancelling' });
  });

  router.get('/api/comfyui/library-scene/:section/:slug', async (req, res) => {
    try {
      const { section, slug } = req.params;
      if (!libraryArt.validKey(section, slug)) throw new HttpError(400, 'Недопустимая запись библиотеки');
      const { scene, custom } = await libraryArt.readRecord(section, slug);
      const hasUserArt = await fs.stat(path.join(libraryArt.userRoot, section, slug + '.png'))
        .then(info => info.isFile()).catch(error => { if (error.code === 'ENOENT') return false; throw error; });
      res.json({ ok: true, scene, custom, hasUserArt });
    } catch (e) { _send(res, e); }
  });

  router.put('/api/comfyui/library-scene/:section/:slug', aiRateLimit, express.json(), async (req, res) => {
    try {
      const { section, slug } = req.params;
      if (!libraryArt.validKey(section, slug)) throw new HttpError(400, 'Недопустимая запись библиотеки');
      const record = await libraryArt.readRecord(section, slug);
      if (!record.custom) throw new HttpError(403, 'Сюжет можно изменить у авторской записи');
      let scene = req.body?.scene;
      if (req.body?.compose === true || (typeof scene === 'string' && /[а-яё]/i.test(scene))) {
        if (!makeGenerationClient || !genTextWithRetry) throw new HttpError(503, 'Текстовый провайдер недоступен');
        const user = req.body?.compose === true ? record.md.slice(0, 4000) : scene.slice(0, 500);
        const gen = await makeGenerationClient();
        const result = await genTextWithRetry(gen, {
          system: 'Return only a single short, concrete English visual subject for a library emblem. No markup or style instructions.',
          user, maxTokens: 100,
        });
        scene = result.text?.trim();
      }
      if (typeof scene !== 'string' || scene.length > 500 || /[\r\nа-яё]/i.test(scene))
        throw new HttpError(422, 'Введите короткий сюжет на английском');
      if (!await libraryArt.setScene(section, slug, scene.trim(), record.md)) throw new HttpError(409, 'Запись изменилась');
      res.json({ ok: true, scene: scene.trim() });
    } catch (e) { _send(res, e); }
  });

  router.get('/api/comfyui/library-candidate/:slug/:file', async (req, res) => {
    try {
      const file = _checkFile(req.params.file);
      const ent = await resolveEntity(reqCity(req), 'library', req.params.slug);
      res.sendFile(path.join(candDir(ent), file), error => {
        if (error && !res.headersSent) res.sendStatus(error.status || 500);
      });
    } catch (e) { _send(res, e); }
  });

  router.get('/api/comfyui/candidates', async (req, res) => {
    try {
      const ent = await resolveEntity(reqCity(req), req.query.kind, req.query.slug);
      res.json({ ok: true, candidates: await listCandidates(ent) });
    } catch (e) { _send(res, e); }
  });

  router.post('/api/comfyui/candidates/accept', express.json(), async (req, res) => {
    try {
      const { kind, slug, file } = req.body || {};
      const ent = await resolveEntity(reqCity(req), kind, slug);
      const src = path.join(candDir(ent), _checkFile(file));
      const buf = await fs.readFile(src).catch(() => null);
      if (!buf) throw new HttpError(404, 'Кандидат не найден');
      if (!buf.subarray(0, 8).equals(comfy.PNG_SIGNATURE)) throw new HttpError(400, 'Кандидат повреждён: не PNG');
      const { filename, url } = await ent.save(buf);
      await fs.unlink(src).catch(() => {});
      res.json({ ok: true, filename, url: url || _imgUrl(path.join(ent.dir, 'art', filename)) });
    } catch (e) { _send(res, e); }
  });

  router.delete('/api/comfyui/candidates', async (req, res) => {
    try {
      const ent = await resolveEntity(reqCity(req), req.query.kind, req.query.slug);
      const src = path.join(candDir(ent), _checkFile(req.query.file));
      try { await fs.unlink(src); } catch { throw new HttpError(404, 'Кандидат не найден'); }
      res.json({ ok: true });
    } catch (e) { _send(res, e); }
  });

  return router;
};

module.exports.KINDS = KINDS;
module.exports._resetForTests = () => { jobs.clear(); running = null; };
