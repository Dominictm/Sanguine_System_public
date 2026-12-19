'use strict';
// Клиент локального ComfyUI (spec doc/design/archive/comfyui): доступность, список моделей,
// автозапуск, профили генерации (портреты / локации), workflow txt2img, генерация → PNG-буфер,
// очистка старых кандидатов.
// Протокол — как у tools/generate_library_art.js, но картинка забирается через /view,
// а не из COMFY_DIR/output: так работает и portable, и не-локальный ComfyUI.

const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { llmRoot } = require('./llamacpp/paths');
const { PORTRAIT_REALISM_STYLE, PORTRAIT_PAINTED_STYLE } = require('./image-prompt-rules');

const DEFAULT_BASE_URL = 'http://127.0.0.1:8188';
// Модель по умолчанию, если не выбрана в профиле (profiles-spec §4.3). Портреты: Juggernaut XL
// понимает описания обычным языком (так пишет генератор промтов), Illustrious — чекпоинт CLI-скриптов.
// Локации и районы: порядок по итогам сравнения чекпоинтов (location-image-quality §7, прогоны 5, 7–10)
// на карточке «Аэропорт Орли Юг» одним seed. NightVision XL дал опознаваемость и настроение
// одновременно, RealArchvis — чуть собраннее по архитектуре, RealVisXL и Juggernaut слабее по
// опознавательным признакам. Стилевая LoRA специализированному чекпоинту не нужна: она высветляет
// и упрощает сцену (прогон 10 против 9), поэтому рекомендуемый профиль — без LoRA вовсе.
const PREFERRED_CKPTS = {
  library: [/illustriousRealism/i, /zavychroma/i],
  character: [/juggernaut/i, /illustriousRealism/i],
  location: [/nightvision/i, /realarchvis/i, /realvis/i, /juggernaut/i],
  district: [/nightvision/i, /realarchvis/i, /realvis/i, /juggernaut/i],
};
const workflows = require('./comfyui-workflows');
const FAMILIES = ['sdxl', 'flux2', 'sd35'];
const FAMILY_FIELDS = {
  unet: ['UNETLoader', 'unet_name', 'diffusion_models'],
  clip: ['CLIPLoader', 'clip_name', 'text_encoders'],
  vae: ['VAELoader', 'vae_name', 'vae'],
  clipL: ['TripleCLIPLoader', 'clip_name1', 'text_encoders'],
  clipG: ['TripleCLIPLoader', 'clip_name2', 'text_encoders'],
  t5: ['TripleCLIPLoader', 'clip_name3', 'text_encoders'],
};
const KIND_LIST = ['character', 'location', 'district'];
// Виды, у которых профиль имеет флаг «Детализация» и финальный апскейл (район его уже использовал).
const PLACE_KINDS = ['location', 'district'];
// Рекомендуемый набор профиля локаций и районов (location-image-quality FR1): чекпоинт «по умолчанию»
// (его подбирает PREFERRED_CKPTS) и ни одной LoRA. «Детализацию» рекомендация не трогает — это
// отдельное решение пользователя о времени генерации.
const RECOMMENDED_PROFILE = { ckpt: '', loras: [] };
// Порог суммарной силы LoRA, после которого промт перестаёт управлять содержанием кадра
// (замер §7: стек силой 2.15 перебивал даже подробный промт). Предупреждение в интерфейсе — FR9.
const LORA_SUM_MAX = 1.2;
const MAX_LORAS = 4;
const NAME_MAX = 260;
// Параметры сэмплера и добавка в негатив по виду сущности (profiles-spec §4.3).
const LIBRARY_PROFILE = { ckpt: '', loras: [], detail: false };
const KIND_PARAMS = {
  library: { steps: 32, cfg: 6.5, sampler: 'dpmpp_2m', scheduler: 'karras', negative: [] },
  character: { steps: 32, cfg: 6.5, sampler: 'dpmpp_2m', scheduler: 'karras', negative: [] },
  // Негатив локаций усилен словами (location-upscale FR8): SD 1.5-эмбеддинги вроде easynegative
  // ([8, 768]) под SDXL не работают — у него два энкодера, 768 и 1280.
  // CFG 5.5 → 6.5 (location-image-quality FR6): при 5.5 модель вольнее обходилась с предметом кадра.
  location: { steps: 30, cfg: 6.5, sampler: 'dpmpp_2m', scheduler: 'karras',
    negative: ['text', 'watermark', 'signature', 'close-up portrait',
      'blurry', 'low resolution', 'jpeg artifacts', 'oversaturated', 'deformed architecture'] },
  // Район — те же параметры, но свой ключ: раньше он молча брал локационные через libKind (FR8).
  district: { steps: 30, cfg: 6.5, sampler: 'dpmpp_2m', scheduler: 'karras',
    negative: ['text', 'watermark', 'signature', 'close-up portrait',
      'blurry', 'low resolution', 'jpeg artifacts', 'oversaturated', 'deformed architecture'] },
};
// «Детализация» локаций: второй проход — латент ×1.5 и досэмплирование (profiles-spec FR7).
const DETAIL = { scale: 1.5, steps: 14, denoise: 0.5 };
// Финальный апскейл локаций и районов (spec doc/design/archive/location-upscale-2026-11-17 FR1): картинка
// после VAE идёт через апскейл-модель (ESRGAN — не досочиняет содержимое и держит прямые линии) и
// уменьшается lanczos'ом до ×2 кадра первого прохода, одинаково с «Детализацией» и без неё.
const IMG_UPSCALE = { targetScale: 2, method: 'lanczos' };
// Модели, обученные на тегах Danbooru: пол понимают по 1boy/1girl, а не по словам в описании.
const TAG_MODEL_RE = /illustrious|pony|noob/i;
const DEFAULT_LORA_STRENGTH = 0.4;
const CANDIDATES_DIR = '_candidates';
const CANDIDATE_RE = /^candidate_\d+\.png$/;
const READY_WAIT_MS = 90_000;
const GENERATE_WAIT_MS = 10 * 60_000;   // первая генерация грузит SDXL в VRAM — минуты
const POLL_MS = Number(process.env.COMFYUI_POLL_MS) || 1500;
// Таймаут одного запроса к ComfyUI внутри generate (Б25). Сам ComfyUI отвечает на /prompt и /history
// сразу — считает он в отдельном потоке; молчание дольше таймаута значит, что он завис или упал.
const REQUEST_TIMEOUT_MS = Number(process.env.COMFYUI_REQUEST_TIMEOUT_MS) || 15_000;
const MAX_SILENT_POLLS = 4;                        // опросов /history подряд без ответа → ошибка задания
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const noop = () => {};

// Процесс ComfyUI, поднятый автозапуском этого приложения. Только его закрываем после генерации
// (spec FR9): ComfyUI, запущенный пользователем, не трогаем.
let launched = null;   // { pid, baseUrl }

// Связь с ComfyUI — из .env; чем рисовать (модель, LoRA) — профили в LLM/comfyui.json.
function config() {
  return {
    baseUrl: String(process.env.COMFYUI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    dir: String(process.env.COMFYUI_DIR || '').trim(),
  };
}

function loraStrengthOf(v) {
  const n = Number(String(v ?? '').trim().replace(',', '.'));
  return String(v ?? '').trim() !== '' && Number.isFinite(n) && n >= 0 && n <= 2 ? n : DEFAULT_LORA_STRENGTH;
}

class ComfyError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ── Профили генерации (profiles-spec §4.1): { character: {ckpt, loras[]}, location: {ckpt, loras[], detail} } ──
// Файл рядом с настройками llama.cpp — вне git, релиза и бэкапа. Читается при каждом обращении:
// сохранённое применяется без перезапуска.
const profilesPath = () => process.env.COMFYUI_CONFIG || path.join(llmRoot(), 'comfyui.json');
// Keep the stored preset ID so existing profiles still select the painterly style.
const PAINTED_PORTRAIT = Object.freeze({
  id: 'painted-reference', checkpoint: 'zavychromaxl_v100.safetensors',
  lora: 'Oil_painting.safetensors', strength: 0.45, trigger: 'oilpaintingbrushstrokes',
});
const REALISTIC_PORTRAIT = Object.freeze({ ...PAINTED_PORTRAIT, id: 'gothic-realism', strength: 0.35 });
const PORTRAIT_PRESETS = [REALISTIC_PORTRAIT, PAINTED_PORTRAIT];
const PORTRAIT_ASSETS = [
  { name: PAINTED_PORTRAIT.checkpoint, type: 'Checkpoint', link: 'https://civitai.com/models/119229?modelVersionId=916744' },
  { name: PAINTED_PORTRAIT.lora, type: 'LORA', link: 'https://civitai.com/models/734755?modelVersionId=821665' },
];
const isPortraitPreset = id => PORTRAIT_PRESETS.some(preset => preset.id === id);
const findPortraitAsset = (names, file) => names.find(name => name.split(/[\\/]/).at(-1).toLowerCase() === file.toLowerCase());

function portraitPreset(profile, checkpoints, loras) {
  const preset = PORTRAIT_PRESETS.find(item => item.id === profile.preset);
  if (!preset) return null;
  const ckpt = findPortraitAsset(checkpoints, preset.checkpoint);
  const name = findPortraitAsset(loras, preset.lora);
  return ckpt && name ? { ckpt, loras: [{ name, strength: preset.strength, trigger: preset.trigger }] } : null;
}

const emptyProfile = kind => PLACE_KINDS.includes(kind) ? { ckpt: '', loras: [], detail: false } : { ckpt: '', loras: [] };
const _isName = v => typeof v === 'string' && v.length <= NAME_MAX && !/[\r\n]/.test(v);

// Мягкое чтение: негодное значение в файле заменяется дефолтом, а не роняет генерацию.
function _readProfile(raw, kind, nested = false) {
  const p = emptyProfile(kind);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return p;
  if (_isName(raw.ckpt)) p.ckpt = raw.ckpt.trim();
  const seen = new Set();
  for (const l of Array.isArray(raw.loras) ? raw.loras : []) {
    if (!l || !_isName(l.name) || !l.name.trim() || seen.has(l.name.trim()) || p.loras.length >= MAX_LORAS) continue;
    seen.add(l.name.trim());
    p.loras.push({ name: l.name.trim(), strength: loraStrengthOf(l.strength), trigger: _isName(l.trigger) ? l.trigger.trim() : '' });
  }
  if (PLACE_KINDS.includes(kind)) p.detail = raw.detail === true;
  // Пресет портрета берётся только из файла. Пустой профиль — это «По умолчанию», а не
  // живописный пресет: иначе портреты молча меняются у всех, кто ничего не выбирал, а
  // принятая спека location-image-quality (решение Q5) требует обратного — чужой профиль
  // не трогаем, картинки меняются лишь после правки настроек пользователем.
  if (kind === 'character' && (isPortraitPreset(raw.preset) || raw.preset === 'custom')) p.preset = raw.preset;
  if (!nested) {
    const variants = {};
    for (const family of FAMILIES.slice(1)) if (raw.variants?.[family]) {
      const variant = raw.variants[family];
      variants[family] = _readProfile(variant, kind, true);
      for (const field of [...workflows.REQUIRED_FILES[family], ...(workflows.OPTIONAL_FILES[family] || [])]) {
        if (_isName(variant[field])) variants[family][field] = variant[field].trim();
      }
    }
    if (Object.keys(variants).length) p.variants = variants;
    if (FAMILIES.includes(raw.family) && raw.family !== 'sdxl') p.family = raw.family;
  }

  return p;
}

// Профили до появления файла — из старых настроек .env (profiles-spec FR8): модель — в оба профиля,
// LoRA — только портретам (она подбиралась под персонажей).
function _legacyProfiles() {
  const ckpt = String(process.env.COMFYUI_CKPT || '').trim();
  const lora = String(process.env.COMFYUI_LORA || '').trim();
  return {
    character: _readProfile({ ckpt, loras: lora ? [{ name: lora, strength: loraStrengthOf(process.env.COMFYUI_LORA_STRENGTH),
      trigger: String(process.env.COMFYUI_LORA_TRIGGER || '').trim() }] : [] }, 'character'),
    location: { ckpt, loras: [], detail: false },
    district: { ckpt, loras: [], detail: false },
  };
}

async function loadProfiles() {
  let raw;
  try { raw = await fs.readFile(profilesPath(), 'utf8'); }
  catch { return _legacyProfiles(); }
  try {
    const j = JSON.parse(raw);
    const src = j && typeof j.profiles === 'object' && j.profiles ? j.profiles : {};
    const location = _readProfile(src.location ?? src.district, 'location');
    return { character: _readProfile(src.character, 'character'), location, district: structuredClone(location) };
  } catch (e) {
    console.warn(`[comfyui] ${profilesPath()} повреждён (${e.message}) — используются настройки по умолчанию`);
    return { character: _readProfile(null, 'character'), location: emptyProfile('location'), district: emptyProfile('district') };
  }
}

// Строгая проверка профиля из запроса: ошибка — ComfyError 400 с текстом для человека.
// Модель и LoRA, которых сейчас нет в списках, допустимы: ComfyUI может быть выключен.
function validateProfile(raw, kind, nested = false) {
  const label = PLACE_KINDS.includes(kind) ? 'Изображения локаций и районов' : 'Портреты персонажей';
  const bad = msg => new ComfyError(400, `${label}: ${msg}`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('ожидается объект профиля.');
  const ckpt = raw.ckpt == null ? '' : raw.ckpt;
  if (!_isName(ckpt)) throw bad(`модель — строка до ${NAME_MAX} символов без переводов строки.`);
  const loras = raw.loras == null ? [] : raw.loras;
  if (!Array.isArray(loras)) throw bad('loras — ожидается список.');
  if (loras.length > MAX_LORAS) throw bad(`не больше ${MAX_LORAS} LoRA.`);
  const out = { ckpt: ckpt.trim(), loras: [] };
  if (raw.preset != null) {
    if (kind !== 'character' || (raw.preset !== 'custom' && !isPortraitPreset(raw.preset))) throw bad('Недопустимый пресет.');
    out.preset = raw.preset;
  }
  const seen = new Set();
  loras.forEach((l, i) => {
    const n = i + 1;
    if (!l || typeof l !== 'object' || !_isName(l.name) || !l.name.trim()) throw bad(`LoRA ${n}: выбери файл.`);
    const name = l.name.trim();
    if (seen.has(name)) throw bad(`LoRA «${name}» добавлена дважды.`);
    seen.add(name);
    const blank = typeof l.strength === 'string' && !l.strength.trim();
    const strength = typeof l.strength === 'string' ? Number(l.strength.trim().replace(',', '.')) : l.strength;
    if (blank || typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0 || strength > 2)
      throw bad(`LoRA ${n}: сила — число от 0 до 2 (например 0.4).`);
    const trigger = l.trigger == null ? '' : l.trigger;
    if (!_isName(trigger)) throw bad(`LoRA ${n}: слова-триггеры — строка до ${NAME_MAX} символов без переводов строки.`);
    out.loras.push({ name, strength, trigger: trigger.trim() });
  });
  if (PLACE_KINDS.includes(kind)) {
    if (raw.detail != null && typeof raw.detail !== 'boolean') throw bad('«Детализация» — true или false.');
    out.detail = raw.detail === true;
  } else if (raw.detail != null) throw bad('«Детализация» есть только у локаций и районов.');
  if (!nested) {
    const family = raw.family || 'sdxl';
    if (!FAMILIES.includes(family)) throw bad('Неизвестное семейство моделей.');
    const variants = {};
    for (const key of FAMILIES.slice(1)) {
      const input = raw.variants?.[key] ?? (key === family ? {} : null);
      if (input === null) continue;
      const entry = validateProfile(input, kind, true);
      for (const field of [...workflows.REQUIRED_FILES[key], ...(workflows.OPTIONAL_FILES[key] || [])]) {
        if (input[field] != null && !_isName(input[field])) throw bad('Недопустимое имя файла: ' + field);
        if (input[field]?.trim()) entry[field] = input[field].trim();
      }
      if (workflows.REQUIRED_FILES[key].some(field => !entry[field]))
        throw bad('Выбери файлы ' + workflows.REQUIRED_FILES[key].join(', ') + ' для ' + key + '.');
      if (key === 'sd35' && ['clipL', 'clipG', 't5'].filter(field => entry[field]).length % 3)
        throw bad('Для SD 3.5 выбери все три внешних энкодера или оставь все поля пустыми.');
      if (key === 'flux2' && PLACE_KINDS.includes(kind)) entry.detail = false;
      variants[key] = entry;
    }
    if (Object.keys(variants).length) out.variants = variants;
    if (family !== 'sdxl') out.family = family;
  }
  return out;
}

// location — общий профиль. Старые клиенты могут передавать district как его псевдоним.
let _saveChain = Promise.resolve();
function saveProfiles(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new ComfyError(400, 'Ожидается { character?, location?, district? }.');
  const extra = Object.keys(patch).find(k => !KIND_LIST.includes(k));
  if (extra) throw new ComfyError(400, `Неизвестный профиль «${extra}».`);
  const updates = { character: patch.character, location: Object.hasOwn(patch, 'location') ? patch.location : patch.district };
  const next = {};
  for (const [kind, raw] of Object.entries(updates)) if (raw !== undefined) next[kind] = validateProfile(raw, kind);
  const run = _saveChain.then(async () => {
    const previous = await loadProfiles();
    const profiles = { character: previous.character, location: previous.location, ...next };
    for (const kind of Object.keys(next)) if (previous[kind]?.variants) {
      profiles[kind].variants = { ...previous[kind].variants, ...next[kind].variants };
      if (updates[kind].family === undefined && previous[kind].family) profiles[kind].family = previous[kind].family;
    }
    const { dir } = config();
    for (const kind of Object.keys(next)) {
      const profile = activeProfile(profiles[kind]);
      if (profile.family === 'flux2' && !await flux2VaeFits(dir, profile.vae))
        throw new ComfyError(400, flux2VaeError(profile.vae));
    }
    const file = profilesPath();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file + '.tmp', JSON.stringify({ profiles }, null, 2), 'utf8');
    await fs.rename(file + '.tmp', file);
    return { ...profiles, district: structuredClone(profiles.location) };
  });
  _saveChain = run.catch(noop);
  return run;
}

async function isUp(baseUrl = config().baseUrl) {
  try {
    const r = await fetch(baseUrl + '/system_stats', { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch { return false; }
}

// Список файлов из /object_info: прежний формат [имена] или COMBO с массивом options.
async function _nodeOptions(baseUrl, node, field, what) {
  const r = await fetch(baseUrl + '/object_info/' + node, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new ComfyError(502, `ComfyUI не отдал список ${what} (HTTP ${r.status})`);
  const d = await r.json();
  const input = d?.[node]?.input?.required?.[field];
  const names = input?.[0] === 'COMBO' ? input[1]?.options : input?.[0];
  return Array.isArray(names) ? names.filter(n => typeof n === 'string') : [];
}
const listCheckpoints = (baseUrl = config().baseUrl) => _nodeOptions(baseUrl, 'CheckpointLoaderSimple', 'ckpt_name', 'моделей');
// Старый/урезанный ComfyUI без LoraLoader — просто пустой список, не ошибка.
const listLoras = (baseUrl = config().baseUrl) => _nodeOptions(baseUrl, 'LoraLoader', 'lora_name', 'LoRA').catch(() => []);
// Апскейл-модели (models/upscale_models). Нет узла или список пуст — генерация идёт без финального
// апскейла (location-upscale FR3), а не падает.
const listUpscalers = (baseUrl = config().baseUrl) =>
  _nodeOptions(baseUrl, 'UpscaleModelLoader', 'model_name', 'апскейл-моделей').catch(() => []);

// Список моделей с диска, когда ComfyUI не запущен (он закрывается после генерации — spec FR9):
// <dir>/models/<sub> (git) или <dir>/ComfyUI/models/<sub> (portable). Пути — как у ComfyUI:
// относительно папки, разделитель ОС. extra_model_paths.yaml не учитывается.
const MODEL_EXT_RE = /\.(safetensors|ckpt|pt|pth|bin|gguf)$/i;
function modelRoots(dir, sub) {
  return dir ? [path.join(dir, 'models', sub), path.join(dir, 'ComfyUI', 'models', sub)].filter(r => fsSync.existsSync(r)) : [];
}

async function listLocalModels(dir, sub) {
  const [root] = modelRoots(dir, sub);
  if (!root) return [];
  const out = [];
  async function walk(d, depth) {
    if (depth > 6) return;
    for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (MODEL_EXT_RE.test(e.name)) out.push(path.relative(root, p));
    }
  }
  await walk(root, 0);
  return out.sort((a, b) => a.localeCompare(b));
}

async function familyFiles(cfg, live) {
  const rows = await Promise.all(Object.entries(FAMILY_FIELDS).map(async ([field, [node, input, folder]]) => {
    const names = live ? await _nodeOptions(cfg.baseUrl, node, input, folder).catch(() => []) : await listLocalModels(cfg.dir, folder);
    if (field !== 'vae') return [field, names];
    const fits = await Promise.all(names.map(name => flux2VaeFits(cfg.dir, name)));
    return [field, names.filter((_, index) => fits[index])];
  }));
  return Object.fromEntries(rows);
}

async function flux2VaeFits(dir, name) {
  if (!name || path.isAbsolute(name) || name.split(/[\\/]/).includes('..')) return false;
  for (const root of modelRoots(dir, 'vae')) {
    const file = path.join(root, name);
    if (!await fs.stat(file).then(stat => stat.isFile(), () => false)) continue;
    const header = await _readSafetensorsHeader(file);
    const decoder = header?.['decoder.conv_in.weight']?.shape;
    // FLUX.2 packs 32 decoder channels into a 128-channel latent with batch normalization.
    return decoder?.length === 4 && decoder[1] === 32 && header['bn.running_mean']?.shape?.[0] === 128;
  }
  // ComfyUI may expose models from remote or extra directories outside the configured root.
  return /^flux2-vae\.safetensors$/i.test(name.split(/[\\/]/).pop());
}

function flux2VaeError(name) {
  return `VAE «${name || 'не выбран'}»: для FLUX.2 выбери flux2-vae.safetensors в настройках генерации.`;
}

function activeProfile(profile) {
  const family = profile.family || 'sdxl';
  return family === 'sdxl' ? profile : { ...(profile.variants?.[family] || {}), family, loras: profile.variants?.[family]?.loras || [] };
}

function pickSdxlCheckpoint(list, configured, kind) {
  return pickCheckpoint(list.filter(name => !['sd3', 'flux'].includes(ckptArch(name))), configured, kind);
}

function pickCheckpoint(list, configured, kind = 'character') {
  if (configured && list.includes(configured)) return configured;
  for (const re of PREFERRED_CKPTS[kind] || PREFERRED_CKPTS.character) { const hit = list.find(n => re.test(n)); if (hit) return hit; }
  // Локациям тег-модель (Illustrious/Pony) — в последнюю очередь: описания мест она понимает плохо.
  if (PLACE_KINDS.includes(kind)) { const plain = list.find(n => !TAG_MODEL_RE.test(n)); if (plain) return plain; }
  return list[0] || '';
}

// Апскейл-модель для финального прохода (location-upscale FR2): UltraSharp → любая 4x → первая.
// Имя файла жёстко не прошито — у другого пользователя набор моделей свой.
function pickUpscaler(list) {
  for (const re of [/ultrasharp/i, /^4x/i]) { const hit = list.find(n => re.test(n)); if (hit) return hit; }
  // Фолбэк «первая попавшаяся» мог взять модель с огромным НАТИВНЫМ множителем (8x/16x):
  // апскейл идёт до уменьшения до цели, и промежуточный кадр раздувается в разы (8x поверх
  // «Детализации» — около 149 МП, гарантированная нехватка VRAM). Сначала — та, что такого
  // множителя не заявляет; имя папки не считаем (ESRGAN\8x_foo — смотрим только имя файла).
  const modest = list.find(n => !/(^|[^\d])(8|16|32)x/i.test(String(n).split(/[\\/]/).pop()));
  return modest || list[0] || '';
}

// ── Архитектура чекпоинта и LoRA (spec FR12): LoRA другой архитектуры ComfyUI молча игнорирует ──
// Чекпоинты нашего workflow — SDXL-семейство (SDXL, Illustrious, Pony); SD 1.5 — по имени/папке.
// SD 3.5 и FLUX распознаются отдельно, чтобы исключить их из списка чекпоинтов для SDXL.
const ckptArch = name => {
  const s = String(name || '');
  if (/sd[ _-]?1\.?5|sd15|\bsd1\b/i.test(s)) return 'sd15';
  if (/sd[ _-]?3(?:[._-]?\d)?|stable[ _-]?diffusion[ _-]?3/i.test(s)) return 'sd3';
  if (/flux/i.test(s)) return 'flux';
  return 'sdxl';
};

// Текстовый энкодер внутри чекпоинта: SDXL — conditioner.embedders, SD 1.5 — cond_stage_model,
// сборки «incl_clips» — text_encoders. SD 3.5 и FLUX штатно идут без энкодеров (clip_g/clip_l/t5 —
// отдельные файлы для TripleCLIPLoader), и наш воркфлоу берёт CLIP из CheckpointLoaderSimple:
// ComfyUI отдаёт clip = None и падает на CLIPTextEncode. null — ключей нет, вывод не делаем.
const TEXT_ENCODER_RE = /^conditioner\.embedders\.|^cond_stage_model\.|^text_encoders?\.|text_model\.|text_encoder/i;
function ckptHasTextEncoder(header) {
  const keys = Object.keys(header || {}).filter(k => k !== '__metadata__');
  if (!keys.length) return null;
  return keys.some(k => TEXT_ENCODER_RE.test(k));
}

// По заголовку safetensors: метаданные kohya/modelspec, затем имена весов. null — не определить.
function loraArchFromHeader(header) {
  const meta = header.__metadata__ || {};
  const tags = [meta['modelspec.architecture'], meta.ss_base_model_version].filter(Boolean).map(value => String(value).toLowerCase());
  for (const tag of tags) {
    if (tag.includes('sdxl') || tag.includes('stable-diffusion-xl')) return 'sdxl';
    if (tag.startsWith('sd_v1') || tag.startsWith('sd_v2') || tag.includes('stable-diffusion-v1')) return 'sd15';
    if (/flux[._ -]?2/.test(tag)) return 'flux2';
    if (/^(?:sd[ _.-]?3|stable[ _.-]diffusion[ _.-]3)/.test(tag)) return 'sd3';
    if (tag.includes('flux')) return 'flux';
  }
  if (tags.length) return 'other';
  const keys = Object.keys(header).filter(k => k !== '__metadata__');
  const any = re => keys.some(k => re.test(k));
  if (any(/double_blocks|single_blocks|single_transformer_blocks/)) return 'flux';
  if (any(/^diffusion_model\.blocks\.|^transformer\.(text_fusion|layers)\./)) return 'other';
  if (any(/lora_te2_|text_encoder_2|input_blocks_\d+_1_transformer_blocks_[1-9]/)) return 'sdxl';
  if (any(/lora_te_text_model|down_blocks_\d+_attentions/)) return 'sd15';
  if (any(/lora_unet_input_blocks_[4578]_1/)) return 'sdxl';
  return null;
}

// Заголовок читается один раз на файл: кэш по пути, размеру и времени изменения (настройки
// спрашивают архитектуру всех LoRA при каждом открытии).
const _loraArchCache = new Map();   // file → { key: 'size:mtimeMs', arch }
async function loraArch(dir, name) {
  const [root] = modelRoots(dir, 'loras');
  if (!root || !name) return null;
  const file = path.resolve(root, name);
  if (!file.startsWith(path.resolve(root) + path.sep)) return null;
  const st = await fs.stat(file).catch(() => null);
  if (!st) { _loraArchCache.delete(file); return null; }
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = _loraArchCache.get(file);
  if (hit && hit.key === key) return hit.arch;
  const arch = await _readLoraArch(file);
  _loraArchCache.set(file, { key, arch });
  return arch;
}
async function _readLoraArch(file) {
  const header = await _readSafetensorsHeader(file);
  return header ? loraArchFromHeader(header) : null;
}

// Заголовок safetensors: 8 байт длины JSON (LE) + сам JSON. Весов не читаем — файлы многогигабайтные.
async function _readSafetensorsHeader(file) {
  let fh;
  try {
    fh = await fs.open(file, 'r');
    const lenBuf = Buffer.alloc(8);
    await fh.read(lenBuf, 0, 8, 0);
    const len = Number(lenBuf.readBigUInt64LE(0));
    if (!(len > 0 && len < 64 * 1024 * 1024)) return null;
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, 8);
    return JSON.parse(buf.toString('utf8'));
  } catch { return null; } finally { await fh?.close().catch(noop); }
}

// Есть ли в чекпоинте текстовый энкодер: true / false / null (файла нет, папка ComfyUI не задана,
// заголовок не прочитать). Кэш — как у LoRA: по размеру и времени изменения файла.
const _ckptEncoderCache = new Map();   // file → { key: 'size:mtimeMs', has }
async function ckptTextEncoder(dir, name) {
  const [root] = modelRoots(dir, 'checkpoints');
  if (!root || !name) return null;
  const file = path.resolve(root, name);
  if (!file.startsWith(path.resolve(root) + path.sep)) return null;
  const st = await fs.stat(file).catch(() => null);
  if (!st) { _ckptEncoderCache.delete(file); return null; }
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = _ckptEncoderCache.get(file);
  if (hit && hit.key === key) return hit.has;
  const header = await _readSafetensorsHeader(file);
  const has = header ? ckptHasTextEncoder(header) : null;
  _ckptEncoderCache.set(file, { key, has });
  return has;
}
const loraCompatible = (arch, ckpt) => arch == null || arch === ckptArch(ckpt);
// Сведения о чекпоинте для интерфейса — чтобы клиент не дублировал правила по имени файла.
const ckptInfo = name => ({ arch: ckptArch(name), tags: TAG_MODEL_RE.test(name || '') });
const ARCH_LABEL = { sdxl: 'SDXL', sd15: 'SD 1.5', sd3: 'SD 3.5', flux2: 'FLUX.2', flux: 'Flux', other: 'другой архитектуры (видео / Krea / Z-Image)' };

// ── Размер кадра (spec FR14): SDXL рисует без дублей около 1 Мп — набор проверенных размеров ──
const SIZE_PRESETS = [
  { id: 'portrait23', width: 1024, height: 1536 },
  { id: 'portrait', width: 832, height: 1216 },
  { id: 'tall', width: 768, height: 1344 },
  { id: 'portrait45', width: 896, height: 1152 },
  { id: 'square', width: 1024, height: 1024 },
  { id: 'landscape54', width: 1152, height: 896 },
  { id: 'landscape', width: 1216, height: 832 },
  { id: 'wide', width: 1344, height: 768 },
];
const SIZE_IN_PROMPT_RE = /(?:,\s*)?\b(\d{3,4})\s*[x×х]\s*(\d{3,4})\b(?:\s*px)?/gi;

// «1023x1537» из промта (генератор промтов пишет размер текстом) → { width, height } или null.
function promptSize(text) {
  const m = [...String(text || '').matchAll(SIZE_IN_PROMPT_RE)].pop();
  if (!m) return null;
  const width = Number(m[1]), height = Number(m[2]);
  return width >= 256 && height >= 256 && width <= 4096 && height <= 4096 ? { width, height } : null;
}
// Ближайший пресет по пропорции.
function fitPreset({ width, height }) {
  if (width === 1024 && height === 1536) return SIZE_PRESETS.find(p => p.id === 'portrait23');
  const r = Math.log(width / height);
  return SIZE_PRESETS.filter(p => p.id !== 'portrait23').reduce((best, p) =>
    Math.abs(Math.log(p.width / p.height) - r) < Math.abs(Math.log(best.width / best.height) - r) ? p : best);
}
const stripSizeText = text => String(text || '').replace(SIZE_IN_PROMPT_RE, '').replace(/[ \t]+\n/g, '\n').trim();

// ── Пол персонажа (spec FR13): тег-моделям (Illustrious/Pony) — теги Danbooru, остальным — словами ──
function genderHints(ckpt, gender) {
  const g = String(gender || '').toLowerCase();
  const sex = g.startsWith('мужск') || g.startsWith('male') ? 'm'
    : g.startsWith('женск') || g.startsWith('female') ? 'f'
    : g.startsWith('неизвест') || g.startsWith('unknown') ? 'x' : null;
  if (!sex) return null;
  const style = TAG_MODEL_RE.test(ckpt || '') ? 'tags' : 'words';
  return { style, ...GENDER_HINTS[style][sex] };
}
const GENDER_HINTS = {
  tags: {
    m: { positive: '1boy, solo, male focus', negative: '1girl, woman, female' },
    f: { positive: '1girl, solo', negative: '1boy, man, male, beard' },
    x: { positive: 'solo, androgynous', negative: 'lipstick, makeup, cleavage, breasts, beard' },
  },
  words: {
    m: { positive: 'a man, masculine face', negative: 'woman, female, feminine, makeup, lipstick' },
    f: { positive: 'a woman', negative: 'man, male, beard, mustache' },
    x: { positive: 'androgynous person, gender-neutral face, ambiguous features', negative: 'lipstick, makeup, cleavage, breasts, beard, mustache' },
  },
};

// Итоговые промты для ComfyUI: триггеры применённых LoRA (в порядке списка) и подсказки пола —
// в начало, размер-текст убран; локациям в негатив — добавка вида (то, чего ещё нет в негативе карточки).
// Текст карточки не меняется.
function composePrompts({ positive, negative, gender, kind }, ckpt, loras = []) {
  const hints = kind === 'character' ? genderHints(ckpt, gender) : null;
  const join = (...parts) => parts.map(s => String(s || '').trim()).filter(Boolean).join(', ');
  // Целым словом: «texture» или «context» в негативе карточки — ещё не «text».
  const has = String(negative || '').toLowerCase();
  const extra = (KIND_PARAMS[kind] || KIND_PARAMS.character).negative.filter(w => !new RegExp(`\\b${w}\\b`).test(has));
  return {
    positive: join(...loras.map(l => l.trigger), hints && hints.positive, stripSizeText(positive)),
    negative: join(hints && hints.negative, negative, extra.join(', ')),
    gender: hints ? hints.style : null,
  };
}

// Команда запуска по раскладке папки: git-установка (venv) или portable-сборка.
function launchCommand(dir) {
  const git = { py: path.join(dir, 'venv', 'Scripts', 'python.exe'), main: path.join(dir, 'main.py'), cwd: dir };
  const portable = { py: path.join(dir, 'python_embeded', 'python.exe'), main: path.join(dir, 'ComfyUI', 'main.py'), cwd: path.join(dir, 'ComfyUI') };
  for (const c of [git, portable]) if (fsSync.existsSync(c.py) && fsSync.existsSync(c.main)) return c;
  return null;
}

function isLocalUrl(baseUrl) {
  try { return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(baseUrl).hostname); }
  catch { return false; }
}

// Почему недоступный ComfyUI нельзя поднять автозапуском ('' — можно). Проверяется до создания
// задания, чтобы заведомый отказ пришёл сразу ответом 503, а не ошибкой задания.
function autostartProblem(cfg = config()) {
  if (!cfg.dir) return `ComfyUI недоступен на ${cfg.baseUrl}. Запусти его или укажи папку ComfyUI для автозапуска во вкладке «Подключение AI».`;
  if (!isLocalUrl(cfg.baseUrl)) return `ComfyUI недоступен на ${cfg.baseUrl}. Автозапуск работает только для локального адреса (127.0.0.1 / localhost).`;
  if (!launchCommand(cfg.dir)) return `Не найден запуск ComfyUI в папке «${cfg.dir}»: нужен venv\\Scripts\\python.exe с main.py или portable python_embeded\\python.exe с ComfyUI\\main.py.`;
  return '';
}

// true — ComfyUI поднят сейчас автозапуском, false — уже работал.
async function ensureRunning(cfg = config(), { waitMs = READY_WAIT_MS, isCancelled = () => false } = {}) {
  if (await isUp(cfg.baseUrl)) return false;
  const problem = autostartProblem(cfg);
  if (problem) throw new ComfyError(503, problem);
  const cmd = launchCommand(cfg.dir);
  const port = new URL(cfg.baseUrl).port || '8188';
  const proc = spawn(cmd.py, [cmd.main, '--listen', '127.0.0.1', '--port', port],
    { cwd: cmd.cwd, detached: true, stdio: 'ignore', windowsHide: true });
  proc.on('error', noop);
  proc.unref();
  if (proc.pid) launched = { pid: proc.pid, baseUrl: cfg.baseUrl };
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(2000);
    if (isCancelled()) { await stopLaunched(); throw new ComfyError(499, 'Генерация отменена'); }
    if (await isUp(cfg.baseUrl)) return true;
  }
  await stopLaunched();
  throw new ComfyError(503, `ComfyUI запущен из «${cfg.dir}», но не ответил за ${Math.round(waitMs / 1000)} с. Проверь его окно или журнал.`);
}

// Закрыть ComfyUI, поднятый автозапуском, вместе с дочерними процессами — освобождает VRAM (spec FR9).
// false — закрывать нечего: не запускали или ComfyUI запущен пользователем.
const KILL_WAIT_MS = 10_000;
const onLogKillTimeout = pid => console.warn(`[comfyui] taskkill не ответил за ${KILL_WAIT_MS / 1000} с (PID ${pid}) — слот генерации освобождён принудительно`);

async function stopLaunched() {
  if (!launched) return false;
  const { pid } = launched;
  launched = null;
  await new Promise(resolve => {
    if (process.platform === 'win32') {
      // Ждём taskkill не дольше KILL_WAIT_MS: если он почему-то не вернётся, промис остался бы
      // неразрешённым, и слот генерации (`running` в routes/comfyui.js) занят до перезапуска
      // сервера — интерфейс говорил бы «генерация уже идёт» (отчёт о стабильности 2026-11-23).
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { onLogKillTimeout(pid); resolve(); }, KILL_WAIT_MS);
      timer.unref?.();
      const p = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      p.on('exit', done); p.on('error', done);
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* уже вышел */ } }
      resolve();
    }
  });
  return true;
}
// То же синхронно — для process.on('exit') и перезапуска сервера: там асинхронный taskkill не успеет (Б25).
// Точка подмены для тестов — _hooks.spawnSync.
const _hooks = { spawnSync, setLaunched: v => { launched = v; } };
function stopLaunchedSync() {
  if (!launched) return false;
  const { pid } = launched;
  launched = null;
  if (process.platform === 'win32') _hooks.spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else { try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* уже вышел */ } } }
  return true;
}
const launchedByApp = () => !!launched;

// Узлы: 4 чекпоинт → 10…13 цепочка LoraLoader (loras — [{ name, strength }], до MAX_LORAS) → 3 сэмплер
// и оба CLIPTextEncode. detail ({ scale, steps, denoise }) — второй проход: 20 LatentUpscaleBy → 21 KSampler,
// декодируется его латент. Только штатные узлы ComfyUI (profiles-spec §4.2).
const LORA_NODE_BASE = 10, UPSCALE_NODE = '20', REFINE_NODE = '21';
// Финальный апскейл изображения (location-upscale §7.1): загрузчик модели, апскейл, уменьшение до цели.
const UPSCALER_NODE = '30', IMG_UPSCALE_NODE = '31', IMG_SCALE_NODE = '32', IMG_PRE_SCALE_NODE = '33';
// upscale — { model, width, height, method } либо null: узлы 30–32 добавляются только при нём (FR3/FR6).
function buildWorkflow({ positive, negative, width, height, ckpt, loras = [], params = KIND_PARAMS.character, detail = null, upscale = null, prefix = 'sanguine_card' }) {
  const wf = { '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } } };
  let model = ['4', 0], clip = ['4', 1];
  loras.slice(0, MAX_LORAS).forEach((l, i) => {
    const id = String(LORA_NODE_BASE + i);
    wf[id] = { class_type: 'LoraLoader', inputs: { model, clip, lora_name: l.name, strength_model: l.strength, strength_clip: l.strength } };
    model = [id, 0]; clip = [id, 1];
  });
  const sampler = { seed: Math.floor(Math.random() * 1e9), cfg: params.cfg, sampler_name: params.sampler, scheduler: params.scheduler,
    model, positive: ['6', 0], negative: ['7', 0] };
  Object.assign(wf, {
    '3': { class_type: 'KSampler', inputs: { ...sampler, steps: params.steps, denoise: 1.0, latent_image: ['5', 0] } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: positive, clip } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: negative || '', clip } },
    '8': { class_type: 'VAEDecode', inputs: { samples: [detail ? REFINE_NODE : '3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: prefix, images: [upscale ? IMG_SCALE_NODE : '8', 0] } },
  });
  if (detail) {
    wf[UPSCALE_NODE] = { class_type: 'LatentUpscaleBy', inputs: { samples: ['3', 0], upscale_method: 'bislerp', scale_by: detail.scale } };
    wf[REFINE_NODE] = { class_type: 'KSampler', inputs: { ...sampler, steps: detail.steps, denoise: detail.denoise, latent_image: [UPSCALE_NODE, 0] } };
  }
  // Вход апскейла — картинка из VAEDecode, но при «Детализации» её сначала возвращают к размеру
  // первого прохода (upscale.pre). Апскейл-модель работает в СВОЁМ нативном множителе, а не до цели:
  // без этого промежуточный кадр раздувался бы ещё и в detail.scale² по площади (4x поверх ×1.5 —
  // около 37 МП вместо 16 МП). Детали второго прохода при уменьшении не теряются — это суперсэмплинг,
  // а итоговый размер и так считается от кадра первого прохода.
  if (upscale) {
    wf[UPSCALER_NODE] = { class_type: 'UpscaleModelLoader', inputs: { model_name: upscale.model } };
    let upscaleSrc = ['8', 0];
    if (upscale.pre) {
      wf[IMG_PRE_SCALE_NODE] = { class_type: 'ImageScale',
        inputs: { image: ['8', 0], upscale_method: upscale.method, width: upscale.pre.width, height: upscale.pre.height, crop: 'disabled' } };
      upscaleSrc = [IMG_PRE_SCALE_NODE, 0];
    }
    wf[IMG_UPSCALE_NODE] = { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: [UPSCALER_NODE, 0], image: upscaleSrc } };
    wf[IMG_SCALE_NODE] = { class_type: 'ImageScale',
      inputs: { image: [IMG_UPSCALE_NODE, 0], upscale_method: upscale.method, width: upscale.width, height: upscale.height, crop: 'disabled' } };
  }
  return wf;
}

// Прогресс по шагам ComfyUI отдаёт только через WebSocket; нет его (старый ComfyUI, фейк в тестах) —
// генерация всё равно завершится по опросу /history, просто без шагов.
function _openProgressSocket(baseUrl, clientId, onMessage) {
  if (typeof WebSocket !== 'function') return null;
  try {
    const ws = new WebSocket(baseUrl.replace(/^http/i, 'ws') + '/ws?clientId=' + encodeURIComponent(clientId));
    ws.onmessage = ev => {
      if (typeof ev.data !== 'string') return;   // бинарные кадры — превью, не нужны
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      try { onMessage(m); } catch { /* хук не должен ронять генерацию */ }
    };
    ws.onerror = noop;
    return ws;
  } catch { return null; }
}

// Узел workflow (buildWorkflow) → фаза для модалки.
const NODE_PHASE = { '4': 'loading', '5': 'loading', '6': 'loading', '7': 'loading', '10': 'loading', '11': 'loading', '12': 'loading', '13': 'loading',
  '3': 'generating', [UPSCALE_NODE]: 'refining', [REFINE_NODE]: 'refining', '8': 'decoding',
  [UPSCALER_NODE]: 'upscaling', [IMG_UPSCALE_NODE]: 'upscaling', [IMG_SCALE_NODE]: 'upscaling', [IMG_PRE_SCALE_NODE]: 'upscaling' };
// Узел 9 (SaveImage) фазу не меняет: при апскейле он идёт после узлов 30–32, и прежнее
// отображение '9' → decoding откатывало этап модалки назад. Фазу «Сохранение» ставит роутер.
const PHASE_LOG = { loading: 'Загрузка модели и промта', generating: 'Генерация (KSampler)', refining: 'Детализация: второй проход (KSampler)',
  decoding: 'Декодирование изображения (VAE)', upscaling: 'Финальный апскейл изображения' };
const OOM_RE = /out of memory|allocation on device|\boom\b/i;

// Текст ошибки из history ComfyUI. messages — массив пар [тип, данные]; нужен текст исключения и
// узел, на котором оно случилось. Раньше в сообщение шёл дамп JSON, обрезанный до 300 символов:
// пользователь видел «[["execution_start",{"prompt_id":…» и ни слова о причине.
function _comfyErrorText(status) {
  const msgs = Array.isArray(status?.messages) ? status.messages : [];
  for (const m of msgs) {
    const d = Array.isArray(m) ? m[1] : null;
    if (!d || typeof d !== 'object') continue;
    const text = String(d.exception_message || d.error?.message || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    return text.slice(0, 300) + (d.node_type ? ` (${d.node_type}, узел ${d.node_id})` : '');
  }
  // Ни одного исключения в разборе — отдаём то, что есть: строки сообщений, иначе весь статус.
  const plain = msgs.map(m => typeof m === 'string' ? m : Array.isArray(m) && typeof m[1] === 'string' ? m[1] : '')
    .filter(Boolean).join('; ');
  return (plain || JSON.stringify(status?.messages || status || '')).slice(0, 300);
}

async function _cancelPrompt(baseUrl, promptId) {
  const post = (url, body) => fetch(baseUrl + url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000) }).catch(noop);
  await post('/queue', { delete: [promptId] });
  await post('/interrupt', { prompt_id: promptId });
}

// hooks: onPhase(phase), onLog(text), onProgress({ step, steps }), onInfo({ ckpt, autostarted, loras, detail, … }), isCancelled().
// Фазы: starting (автозапуск) → queued → loading → generating → refining (детализация) → decoding.
// kind выбирает профиль (модель, LoRA, детализация) и параметры сэмплера; gender — подсказки пола персонажу.
// cfg.profile — профиль вида; не передан — читается из настроек.
async function generate({ positive, negative, width, height, gender = '', kind = '', seed }, cfg = config(), hooks = {}) {
  const onPhase = hooks.onPhase || noop, onLog = hooks.onLog || noop, onProgress = hooks.onProgress || noop;
  // onWarn(code, text) — предупреждение уровня ЗАДАНИЯ, а не строка журнала: модалка
  // прогресса показывает его постоянным блоком (bagreport-fixes FR16). Строку в журнал
  // по-прежнему пишем — в ней детали для разбора.
  const onWarn = hooks.onWarn || noop;
  const isCancelled = hooks.isCancelled || (() => false);
  const cancelled = () => new ComfyError(499, 'Генерация отменена');
  // cfg.requestTimeoutMs / cfg.pollMs — только для тестов зависшего ComfyUI.
  const reqTimeout = cfg.requestTimeoutMs || REQUEST_TIMEOUT_MS, pollMs = cfg.pollMs || POLL_MS;

  const profKind = Object.hasOwn(KIND_PARAMS, kind) ? kind : 'character';
  let profile = activeProfile(kind === 'library' ? LIBRARY_PROFILE : cfg.profile || (await loadProfiles())[profKind]);
  const family = profile.family || 'sdxl';
  if (family === 'flux2' && !await flux2VaeFits(cfg.dir, profile.vae))
    throw new ComfyError(502, flux2VaeError(profile.vae));

  let autostarted = false;
  if (!await isUp(cfg.baseUrl)) {
    onPhase('starting');
    onLog(`ComfyUI не запущен — автозапуск из «${cfg.dir}»`);
    const t0 = Date.now();
    autostarted = await ensureRunning(cfg, { isCancelled });
    onLog(`ComfyUI запущен за ${Math.round((Date.now() - t0) / 1000)} с`);
  } else onLog(`ComfyUI доступен: ${cfg.baseUrl}`);
  if (isCancelled()) throw cancelled();

  const params = { ...KIND_PARAMS[profKind], ...workflows.FAMILY_PARAMS[family] };
  let detail = family !== 'flux2' && PLACE_KINDS.includes(profKind) && profile.detail ? DETAIL : null;

  const checkpoints = family === 'flux2' ? [] : await listCheckpoints(cfg.baseUrl);
  let knownLoras;
  if (family === 'sdxl' && profKind === 'character' && isPortraitPreset(profile.preset)) {
    knownLoras = await listLoras(cfg.baseUrl);
    const painted = portraitPreset(profile, checkpoints, knownLoras);
    // Нет файлов пресета — остаёмся на сохранённом профиле. Обнулять его нельзя: пользователь
    // мог выбрать свою модель и LoRA до переключения на пресет, и они лежат в том же профиле.
    if (painted) {
      if (profile.preset === REALISTIC_PORTRAIT.id) {
        Object.assign(params, { steps: 34, cfg: 5.5, sampler: 'dpmpp_2m_sde', scheduler: 'karras' });
        detail = { scale: 1.5, steps: 14, denoise: 0.25 };
      }
      const style = profile.preset === REALISTIC_PORTRAIT.id ? PORTRAIT_REALISM_STYLE : PORTRAIT_PAINTED_STYLE;
      positive = positive.replace(/(^|\n)\[Блок 3\][\s\S]*$/u, (_, start) => `${start}[Блок 3] ${style}`);
      profile = painted;
    }
    else if (profile.preset === REALISTIC_PORTRAIT.id)
      throw new ComfyError(409, 'Для готического реализма установи ZavyChromaXL v10 и Oil_painting в настройках ComfyUI.');
    else onLog('Для живописного пресета нужны ZavyChromaXL v10 и Oil_painting — взяты сохранённые модель и LoRA профиля.');
  }
  if (family === 'sdxl' && profile.ckpt && ['sd3', 'flux'].includes(ckptArch(profile.ckpt)))
    throw new ComfyError(502, `Модель «${profile.ckpt}» несовместима с профилем SDXL. Выбери её семейство в настройках.`);
  if (family === 'sd35' && profile.ckpt && ckptArch(profile.ckpt) !== 'sd3')
    throw new ComfyError(502, `Модель «${profile.ckpt}» не распознана как SD 3.5.`);
  const architecture = family === 'flux2' ? 'flux2' : family === 'sd35' ? 'sd3' : null;
  const ckpt = family === 'flux2' ? profile.unet : family === 'sd35' ? profile.ckpt
    : pickSdxlCheckpoint(checkpoints, profile.ckpt, profKind);
  const modelFiles = {};
  if (family !== 'sdxl') {
    const external = (workflows.OPTIONAL_FILES[family] || []).filter(field => profile[field]);
    if (external.length && external.length !== workflows.OPTIONAL_FILES[family].length)
      throw new ComfyError(502, 'Для SD 3.5 нужны все три внешних энкодера.');
    const lists = await familyFiles(cfg, true);
    const fields = [...workflows.REQUIRED_FILES[family], ...external];
    for (const field of fields) {
      const known = field === 'ckpt' ? checkpoints : lists[field];
      if (!profile[field] || !known.includes(profile[field]))
        throw new ComfyError(502, 'ComfyUI не отдаёт выбранный файл ' + field + ' для ' + family + '. Проверь профиль.');
      modelFiles[field] = profile[field];
    }
    if (family === 'flux2') onWarn('fluxNoNegative', 'FLUX.2 не использует негативный промпт и детализацию.');
  }
  if (!ckpt) throw new ComfyError(502, 'В ComfyUI нет ни одной модели (checkpoints) — положи модель в models/checkpoints и обнови список.');
  if (family === 'sdxl' && profile.ckpt && profile.ckpt !== ckpt) onLog(`Модель «${profile.ckpt}» не найдена в ComfyUI — взята «${ckpt}»`);
  const sampler = family === 'flux2' ? `Flux2Scheduler, ${params.steps} шагов, guidance ${params.guidance}`
    : `${params.scheduler}, ${params.steps} шагов, CFG ${params.cfg}`;
  onLog(`Модель: ${ckpt} · ${width}×${height} · ${params.sampler} ${sampler}`);
  // Модель без текстового энкодера наш воркфлоу не нарисует: CLIP берётся из CheckpointLoaderSimple,
  // и ComfyUI падает на CLIPTextEncode негатива. Причину называем до отправки задания — иначе
  // пользователь видит только обрезанный execution_error по узлу 7.
  if (family !== 'flux2' && !modelFiles.clipL && await ckptTextEncoder(cfg.dir, ckpt) === false)
    throw new ComfyError(502, `Модель «${ckpt}» без текстового энкодера: ${ARCH_LABEL[ckptArch(ckpt)] || 'эта архитектура'}`
      + (family === 'sd35' ? '. Укажи CLIP-L, CLIP-G и T5 в профиле SD 3.5.'
        : '. Выбери модель SDXL в «Назначении генераций → Генерация изображений».'));
  // При детализации латент увеличивается, картинка после VAE выходит больше кадра первого прохода.
  const refinedW = detail ? Math.round(width * detail.scale) : width, refinedH = detail ? Math.round(height * detail.scale) : height;
  if (detail) onLog(`Детализация: второй проход ×${detail.scale} → ${refinedW}×${refinedH}, ${detail.steps} шагов`);

  // Финальный апскейл — только локации и районы (location-upscale FR1, FR6). Цель считается от кадра
  // первого прохода, а не от размера после детализации: итог одинаков с «Детализацией» и без неё.
  let upscale = null;
  if (PLACE_KINDS.includes(profKind)) {
    const model = pickUpscaler(await listUpscalers(cfg.baseUrl));
    if (!model) {
      // Пустой список бывает двух видов, и лечатся они по-разному: файлов действительно нет —
      // или они лежат на диске, а ComfyUI их не отдаёт (запущен до того, как файл появился;
      // путь переопределён в extra_model_paths.yaml; узел UpscaleModelLoader отключён сборкой).
      // Без этой развилки пользователь видел одну и ту же строку и не знал, что проверять.
      const onDisk = await listLocalModels(cfg.dir, 'upscale_models').catch(() => []);
      const text = onDisk.length
        ? `ComfyUI не отдаёт апскейл-модели, хотя на диске их ${onDisk.length} (например ${onDisk[0]}) — изображение без финального апскейла.`
          + ' Перезапусти ComfyUI, проверь extra_model_paths.yaml и узел UpscaleModelLoader в этой сборке.'
        : 'Апскейл-модели нет (models/upscale_models) — изображение без финального апскейла';
      onLog(text);
      onWarn(onDisk.length ? 'upscalerNotServed' : 'noUpscaler', text);
    } else {
      upscale = { model, method: IMG_UPSCALE.method,
        width: Math.round(width * IMG_UPSCALE.targetScale), height: Math.round(height * IMG_UPSCALE.targetScale),
        // «Детализация» отдаёт кадр больше первого прохода — апскейл-модели он не нужен (см. buildWorkflow).
        ...(detail ? { pre: { width, height } } : {}) };
      onLog(`Финальный апскейл: ${model} → ${upscale.width}×${upscale.height}`
        + (upscale.pre ? ` (вход — кадр первого прохода ${width}×${height})` : ''));
    }
  }
  // Итоговый размер файла: после уменьшения апскейла, иначе — после детализации.
  const outWidth = upscale ? upscale.width : refinedW, outHeight = upscale ? upscale.height : refinedH;

  // LoRA профиля: нет такой у ComfyUI или другая архитектура — пропускается с записью, остальные применяются.
  const loras = [];
  if (profile.loras && profile.loras.length) {
    const known = knownLoras || await listLoras(cfg.baseUrl);
    for (const l of profile.loras.slice(0, MAX_LORAS)) {
      const arch = await loraArch(cfg.dir, l.name);
      if (!known.includes(l.name)) onLog(`LoRA «${l.name}» не найдена в ComfyUI — генерация без неё`);
      else if (architecture ? arch !== architecture : !loraCompatible(arch, ckpt)) {
        const loraFamily = ARCH_LABEL[arch] ? `для ${ARCH_LABEL[arch]}` : 'неизвестная архитектура';
        onLog(`LoRA «${l.name}» — ${loraFamily}, а модель ${ARCH_LABEL[architecture || ckptArch(ckpt)]}: не подходит, генерация без неё`);
      }
      else {
        loras.push({ name: l.name, strength: l.strength, trigger: l.trigger || '' });
        onLog(`LoRA: ${l.name} · сила ${l.strength}${l.trigger ? ` · триггер «${l.trigger}»` : ''}`);
      }
    }
  }
  const prompts = composePrompts({ positive, negative, gender, kind: profKind }, ckpt, loras);
  if (prompts.gender === 'tags') onLog('Пол из карточки — тегами (модель на тегах Illustrious/Pony)');
  else if (prompts.gender === 'words') onLog('Пол из карточки — подсказкой в начале промта');
  positive = prompts.positive; negative = family === 'flux2' ? '' : prompts.negative;
  if (hooks.onInfo) hooks.onInfo({ ckpt, autostarted, loras, detail: !!detail, upscale: upscale ? upscale.model : null,
    positive, negative, width: outWidth, height: outHeight });

  const clientId = 'sanguine-' + crypto.randomUUID();
  let promptId = null, started = false, lastPhase = '', curNode = '';
  const phase = p => {
    if (p === lastPhase) return;
    lastPhase = p;
    if (PHASE_LOG[p]) onLog(PHASE_LOG[p]);
    onPhase(p);
  };
  const ws = _openProgressSocket(cfg.baseUrl, clientId, m => {
    const d = m.data || {};
    if (d.prompt_id && promptId && d.prompt_id !== promptId) return;   // чужое задание в очереди
    if (m.type === 'status') {
      const left = d.status && d.status.exec_info ? d.status.exec_info.queue_remaining : 0;
      if (promptId && !started && left > 1) phase('queued');
    } else if (m.type === 'execution_start') { started = true; phase('loading'); }
    else if (m.type === 'execution_cached' && d.nodes && d.nodes.length) onLog(`Из кэша ComfyUI: узлы ${d.nodes.join(', ')}`);
    else if (m.type === 'executing' && d.node != null) {
      started = true;
      curNode = String(d.node);
      const p = NODE_PHASE[curNode];
      if (p) phase(p);
    } else if (m.type === 'progress' && Number(d.max) > 0) {
      started = true;
      // Апскейлер шлёт свой прогресс по плиткам (tiled_scale) — это не шаги сэмплера:
      // счётчик не трогаем, иначе «шаг 44 из 44» сменился бы на «шаг 3 из 6» (location-upscale FR4).
      if (NODE_PHASE[String(d.node ?? curNode)] === 'upscaling') { phase('upscaling'); return; }
      // Шаги двух проходов — одним счётчиком: «шаг 37 из 44».
      const refining = !!detail && String(d.node ?? curNode) === REFINE_NODE;
      phase(refining ? 'refining' : 'generating');
      const value = Number(d.value) || 0, max = Number(d.max);
      onProgress(refining ? { step: params.steps + value, steps: params.steps + max }
        : { step: value, steps: max + (detail ? detail.steps : 0) });
    }
  });

  try {
    phase('loading');
    if (isCancelled()) throw cancelled();
    const res = await fetch(cfg.baseUrl + '/prompt', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: family === 'sdxl'
        ? buildWorkflow({ positive, negative, width, height, ckpt, loras, params, detail, upscale })
        : workflows.build(family, { positive, negative, width, height, models: modelFiles, loras, params, detail, upscale,
          seed: Number.isSafeInteger(seed) && seed >= 0 ? seed : Math.floor(Math.random() * 1e9) }), client_id: clientId }),
      signal: AbortSignal.timeout(reqTimeout),
    }).catch(e => { throw new ComfyError(504, 'ComfyUI не принял задание: ' + _fetchReason(e)); });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error || !data.prompt_id)
      throw new ComfyError(502, 'ComfyUI отклонил задание: ' + JSON.stringify(data.error || data.node_errors || res.status).slice(0, 300));
    promptId = data.prompt_id;
    onLog(`Задание принято ComfyUI (${promptId})`);
    const deadline = Date.now() + GENERATE_WAIT_MS;
    let silent = 0;
    while (Date.now() < deadline) {
      await sleep(pollMs);
      if (isCancelled()) { await _cancelPrompt(cfg.baseUrl, promptId); throw cancelled(); }
      const h = await fetch(cfg.baseUrl + '/history/' + encodeURIComponent(promptId), { signal: AbortSignal.timeout(reqTimeout) })
        .then(r => r.json()).catch(() => null);
      if (!h) {
        if (++silent < MAX_SILENT_POLLS) continue;
        await _cancelPrompt(cfg.baseUrl, promptId);
        throw new ComfyError(504, 'ComfyUI перестал отвечать во время генерации. Проверь его окно или журнал.');
      }
      silent = 0;
      const entry = h[promptId];
      if (entry && entry.status && entry.status.status_str === 'error') {
        const text = JSON.stringify(entry.status.messages || entry.status);
        throw new ComfyError(502, 'Ошибка генерации в ComfyUI: ' + _comfyErrorText(entry.status)
          + (detail && OOM_RE.test(text) ? ' Не хватило видеопамяти — выключи «Детализацию» в «Назначении генераций».' : ''));
      }
      if (entry && entry.status && entry.status.completed) {
        const img = entry.outputs && entry.outputs['9'] && entry.outputs['9'].images && entry.outputs['9'].images[0];
        if (!img) throw new ComfyError(502, 'ComfyUI завершил задание без изображения');
        const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
        // Картинке — вчетверо больше времени (локация с детализацией — мегабайты); сигнал прерывает и чтение тела.
        const got = await fetch(cfg.baseUrl + '/view?' + q, { signal: AbortSignal.timeout(reqTimeout * 4) })
          .then(async v => ({ ok: v.ok, buf: Buffer.from(await v.arrayBuffer()) }))
          .catch(e => { throw new ComfyError(504, 'ComfyUI не отдал изображение: ' + _fetchReason(e)); });
        const v = got, buf = got.buf;
        if (!v.ok || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) throw new ComfyError(502, 'ComfyUI вернул не PNG-изображение');
        onLog(`Изображение получено (${Math.round(buf.length / 1024)} КБ)`);
        return buf;
      }
    }
    await _cancelPrompt(cfg.baseUrl, promptId);
    throw new ComfyError(504, `ComfyUI не закончил генерацию за ${GENERATE_WAIT_MS / 60000} мин`);
  } finally {
    try { if (ws) ws.close(); } catch { /* уже закрыт */ }
  }
}

const _fetchReason = e => (e && (e.name === 'TimeoutError' || e.name === 'AbortError'))
  ? 'не ответил за отведённое время' : 'соединение разорвано';

// Кандидаты старше maxAgeMs удаляются (spec Р4). Обход: cities/<город>/{characters,locations}/**/art/_candidates.
async function purgeOldCandidates(citiesDir, maxAgeMs = 7 * 24 * 3600_000, now = Date.now(), libraryJobsDir) {
  let removed = 0;
  async function walk(dir, depth) {
    if (depth > 6) return;
    let entries; try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === '_deleted') continue;
      const p = path.join(dir, e.name);
      if (e.name === CANDIDATES_DIR && path.basename(dir) === 'art') {
        for (const f of await fs.readdir(p).catch(() => [])) {
          if (!CANDIDATE_RE.test(f)) continue;
          const st = await fs.stat(path.join(p, f)).catch(() => null);
          if (st && now - st.mtimeMs > maxAgeMs) { await fs.unlink(path.join(p, f)).catch(() => {}); removed++; }
        }
        continue;
      }
      await walk(p, depth + 1);
    }
  }
  if (libraryJobsDir) await walk(libraryJobsDir, 0);
  let cities; try { cities = await fs.readdir(citiesDir, { withFileTypes: true }); } catch { return 0; }
  for (const c of cities) {
    if (!c.isDirectory() || c.name.startsWith('_') || c.name.startsWith('.')) continue;
    for (const sub of ['characters', 'locations']) await walk(path.join(citiesDir, c.name, sub), 0);
  }
  return removed;
}

module.exports = {
  DEFAULT_BASE_URL, CANDIDATES_DIR, CANDIDATE_RE, PNG_SIGNATURE, ComfyError,
  LIBRARY_PROFILE, DEFAULT_LORA_STRENGTH, MAX_LORAS, KIND_LIST, PLACE_KINDS, KIND_PARAMS, RECOMMENDED_PROFILE, LORA_SUM_MAX,
  PAINTED_PORTRAIT, PORTRAIT_ASSETS, isPortraitPreset, findPortraitAsset, portraitPreset,
  DETAIL, IMG_UPSCALE, config, profilesPath, loadProfiles, saveProfiles, validateProfile,
  isUp, activeProfile, familyFiles, listCheckpoints, listLoras, listUpscalers, listLocalModels, modelRoots, pickCheckpoint, pickSdxlCheckpoint, pickUpscaler, genderHints, composePrompts,
  ckptArch, ckptInfo, ckptHasTextEncoder, ckptTextEncoder, loraArch, loraArchFromHeader, loraCompatible, SIZE_PRESETS, promptSize, fitPreset, stripSizeText, launchCommand, autostartProblem, ensureRunning, stopLaunched, stopLaunchedSync, launchedByApp, _hooks,
  buildWorkflow, generate, purgeOldCandidates,
};
