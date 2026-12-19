'use strict';
// Слой данных: раскладка cities/<city>/…, атомарная запись, кэши персонажей и
// локаций с TTL, загрузчики getAllCharacters/getAllLocations. Единственный
// владелец кэшей — инвалидация только через invalidateChars/invalidateLocs.
// Вынесено из server.js (E1.1) как база для доменных роутеров (routes/*.js).

const path = require('path');
const fs   = require('fs').promises;
const { parseCharacter, parseLocation, parseEvent, DISTRICT_FILENAME, sanitizeInlineText } = require('./parsers');
const { withFileLock } = require('./mutex');

const ROOT = path.join(__dirname, '..', '..');

// ── City layer (cities/<city>/…) ───────────────────────────────────────────────
const CITIES_DIR = path.join(ROOT, 'cities');
// AUDIO_DIR — общая для всех городов звуковая библиотека (саундборд), см.
// doc/design/archive/2026-07-10-audio-library-design.md. Не город: должна
// быть исключена из _firstCity() ниже, иначе при отсутствии CITY в окружении
// сервер может подобрать "audio" как активный город (та же директория, без
// ведущей точки/подчёркивания, иначе неотличима от настоящих городов).
const AUDIO_DIR = path.join(CITIES_DIR, 'audio');
function _firstCity() { try { return (require('fs').readdirSync(CITIES_DIR, { withFileTypes: true }).find(e => e.isDirectory() && !/^[._]/.test(e.name) && e.name !== 'audio') || {}).name || ''; } catch { return ''; } }
const DEFAULT_CITY = process.env.CITY || _firstCity() || '';   // нейтрально: первый существующий город
const cityDir       = c => path.join(CITIES_DIR, c || DEFAULT_CITY);
const charsDir      = c => path.join(cityDir(c), 'characters');
const locsDir       = c => path.join(cityDir(c), 'locations');
const chroniclesDir = c => path.join(cityDir(c), 'chronicles');
const archiveDir    = c => path.join(cityDir(c), 'archive');
const reqCity = req => {
  const c = (req.query && req.query.city) || DEFAULT_CITY;
  return /^[a-z0-9_]+$/.test(c) ? c : DEFAULT_CITY;
};
async function listCities() {
  try {
    const es = await fs.readdir(CITIES_DIR, { withFileTypes: true });
    // Skip dot-dirs and the _deleted soft-delete bin (and any _-prefixed internal dir),
    // plus "audio" — the shared soundboard library (see AUDIO_DIR above), not a city.
    return es.filter(e => e.isDirectory() && !/^[._]/.test(e.name) && e.name !== 'audio').map(e => e.name);
  } catch { return []; }
}

// ── Atomic file write with per-path mutex (Ф2 Code-review fixes) ───────────────
// Serializes concurrent writes to the same file to prevent lost-update.
// The mutex is in-memory, per-process — sufficient for this single-instance server.
const _rawWriteFile = require('fs').promises.writeFile;
// Windows: rename поверх файла, который в этот момент читают (параллельный GET,
// антивирус, индексатор), падает EPERM/EACCES/EBUSY — без повтора PUT отдавал 500.
// Читатель держит файл миллисекунды, но под нагрузкой (CI) непрерывный поток
// читателей может конфликтовать с каждой попыткой rename — фиксированный растущий
// бэкофф остаётся в локстепе с читателями. Случайный джиттер разбивает локстеп.
// Бюджет ~5.6 с worst-case на запись: хватает на медленного читателя (мс) и AV-скан
// (~100 мс); патологический многосекундный stall всё равно бросит исключение,
// а не зависнет навсегда.
const _RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
// Число попыток rename с бэкоффом. Читатель держит файл миллисекунды, но между
// чтениями есть микро-пауза — чтобы гарантированно её перехватить при параллельном
// чтении (CI, антивирус, индексатор), пробуем часто (короткий растущий бэкофф +
// джиттер, чтобы не входить в локстеп с потоком читателей) и много раз.
// Бюджет ~4–6 с на запись: хватает на медленного читателя и AV-скан; патологический
// затык всё равно бросит исключение, а не зависнет навсегда.
const _RENAME_MAX_ATTEMPTS = 600;
async function _renameWithRetry(from, to) {
  for (let attempt = 0; attempt < _RENAME_MAX_ATTEMPTS; attempt++) {
    try { return await fs.rename(from, to); }
    catch (e) {
      if (!_RENAME_RETRY_CODES.has(e.code)) throw e;
      const backoff = Math.min(1 + Math.floor(attempt / 40), 15) + Math.floor(Math.random() * 10);
      await new Promise(r => setTimeout(r, backoff));
    }
  }
  throw new Error(`rename ${from} -> ${to}: файл удерживается читателем, превышен лимит попыток`);
}
async function replaceFile(filePath, data, enc, verify) {
  const tmp = path.join(path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await _rawWriteFile(tmp, data, enc);
    if (verify) await verify();
    await _renameWithRetry(tmp, filePath);
  } catch (e) {
    await fs.unlink(tmp).catch(() => {});
    throw e;
  }
}
function writeFileAtomic(filePath, data, enc) {
  return withFileLock(filePath, () => replaceFile(filePath, data, enc));
}

function updateTextFile(filePath, transform, { allowMissing = false } = {}) {
  return withFileLock(filePath, async () => {
    const read = () => fs.readFile(filePath, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const before = await read();
    if (before === null && !allowMissing) throw Object.assign(new Error('Файл удалён во время операции.'), { status: 409 });
    const after = transform(before ?? '');
    if (after !== before) await replaceFile(filePath, after, 'utf8', async () => {
      if (await read() !== before) throw Object.assign(new Error('Файл изменён во время сохранения. Повторите операцию.'), { status: 409 });
    });
  });
}

// ── Unified cache (Ф2: 4 кэша → 1) ─────────────────────────────────────────────
// Single cache object per city, keyed by view type. TTLs preserved per view.
// View types: 'chars', 'charsLight', 'locs', 'locsLight'
const _unifiedCache = {}; // city → { chars: {data,ts}, charsLight: {data,ts}, locs: {data,ts}, locsLight: {data,ts} }
const TTL = {
  chars:       15_000,
  charsLight:  30_000,
  locs:        15_000,
  locsLight:   30_000,
};

function _getCacheView(city, view) {
  const cityCache = _unifiedCache[city];
  if (!cityCache) return null;
  const viewCache = cityCache[view];
  if (!viewCache) return null;
  if (Date.now() - viewCache.ts >= TTL[view]) return null;
  return viewCache.data;
}

function _setCacheView(city, view, data) {
  if (!_unifiedCache[city]) _unifiedCache[city] = {};
  _unifiedCache[city][view] = { data, ts: Date.now() };
}

function invalidateChars(city) {
  if (city) {
    const cc = _unifiedCache[city];
    if (cc) { delete cc.chars; delete cc.charsLight; }
    if (cc && !Object.keys(cc).length) delete _unifiedCache[city];
  } else {
    for (const c of Object.keys(_unifiedCache)) {
      const ccc = _unifiedCache[c];
      delete ccc.chars; delete ccc.charsLight;
      if (!Object.keys(ccc).length) delete _unifiedCache[c];
    }
  }
}
function invalidateLocs(city)  {
  if (city) {
    const cc = _unifiedCache[city];
    if (cc) { delete cc.locs; delete cc.locsLight; }
    if (cc && !Object.keys(cc).length) delete _unifiedCache[city];
  } else {
    for (const c of Object.keys(_unifiedCache)) {
      const ccc = _unifiedCache[c];
      delete ccc.locs; delete ccc.locsLight;
      if (!Object.keys(ccc).length) delete _unifiedCache[c];
    }
  }
}

// Broken-link count from the last validate_links run — null = never validated.
// Written by runValidationBackground (server.js) and the /api/tool, /api/run-tool
// routes (routes/tools.js); read by /api/status, /api/integrity (routes/dashboard.js).
// Shared module-level state so both routers agree without DI plumbing.
let _brokenLinks = null;
function getBrokenLinks()      { return _brokenLinks; }
function setBrokenLinks(v)     { _brokenLinks = v; }

const LINEAGE_MAP = {
  vampires: 'vampire', fairies: 'fairy', mortals: 'mortal',
  werewolves: 'werewolf', mages: 'mage', hunters: 'hunter'
};

async function getAllCharacters(city = DEFAULT_CITY) {
  const cached = _getCacheView(city, 'chars');
  if (cached) return cached;

  // Load and enrich one character folder → char object (or null to skip).
  const loadOne = async (folder, lineage, entry) => {
    const charDir = path.join(charsDir(city), folder, entry);
    const mdPath  = path.join(charDir, `${entry}.md`);
    try {
      const [content, hasSheet, artFiles] = await Promise.all([
        fs.readFile(mdPath, 'utf-8'),
        fs.access(path.join(charDir, `${entry}-sheet.md`)).then(() => true).catch(() => false),
        fs.readdir(path.join(charDir, 'art')).catch(() => []),
      ]);
      const char = parseCharacter(content, entry, lineage);
      char.lineageFolder = folder;
      char.slug = entry;
      char.city = city;
      char.hasSheet = hasSheet;
      char.raw = content; // полное содержимое карточки — источник для экспорта/импорта

      // Images live in <slug>/art/. Prefer slug_NN.* (web upload), else first image.
      const imgExts = /\.(jpg|jpeg|png|webp|gif)$/i;
      const allImages = artFiles.filter(f => imgExts.test(f)).sort()
        .map(f => `/city-img/${city}/characters/${folder}/${encodeURIComponent(entry)}/art/${encodeURIComponent(f)}`);
      char.images = allImages;
      const slugRe  = new RegExp(`^${entry}_\\d+\\.[a-z]+$`, 'i');
      const imgFile = artFiles.filter(f => slugRe.test(f)).sort().at(-1)
        || artFiles.find(f => imgExts.test(f));
      if (imgFile) {
        char.imageUrl = `/city-img/${city}/characters/${folder}/${encodeURIComponent(entry)}/art/${encodeURIComponent(imgFile)}`;
      }
      return char;
    } catch { return null; /* missing/invalid card → skip */ }
  };

  // Per lineage: list the folder, then load all its characters in parallel.
  // Order is preserved (lineage order, then readdir order) via map + flat.
  const perLineage = await Promise.all(
    Object.entries(LINEAGE_MAP).map(async ([folder, lineage]) => {
      let entries;
      try { entries = await fs.readdir(path.join(charsDir(city), folder)); } catch { return []; }
      const loaded = await Promise.all(
        entries.filter(e => e !== '.gitkeep').map(e => loadOne(folder, lineage, e))
      );
      return loaded.filter(Boolean);
    })
  );

  const result = perLineage.flat();
  _setCacheView(city, 'chars', result);
  return result;
}

// Облегчённый вариант для графа: без проверки sheet, без listing art/,
// без хранения raw-содержимого. Экономит ~40% I/O на каждом персонаже.
async function getGraphCharacters(city = DEFAULT_CITY) {
  const cached = _getCacheView(city, 'charsLight');
  if (cached) return cached;

  const loadOne = async (folder, lineage, entry) => {
    const charDir = path.join(charsDir(city), folder, entry);
    const mdPath  = path.join(charDir, `${entry}.md`);
    try {
      const content = await fs.readFile(mdPath, 'utf-8');
      const char = parseCharacter(content, entry, lineage);
      char.lineageFolder = folder;
      char.slug = entry;
      char.city = city;
      return char;
    } catch { return null; }
  };

  const perLineage = await Promise.all(
    Object.entries(LINEAGE_MAP).map(async ([folder, lineage]) => {
      let entries;
      try { entries = await fs.readdir(path.join(charsDir(city), folder)); } catch { return []; }
      const loaded = await Promise.all(
        entries.filter(e => e !== '.gitkeep').map(e => loadOne(folder, lineage, e))
      );
      return loaded.filter(Boolean);
    })
  );

  const result = perLineage.flat();
  _setCacheView(city, 'charsLight', result);
  return result;
}

async function findLocMdPath(slug, city = DEFAULT_CITY) {
  const locRoot = locsDir(city);
  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('_') || e.name === DISTRICT_FILENAME) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { const r = await walk(full); if (r) return r; }
      else if (e.name.endsWith('.md')) {
        const parsed = parseLocation(await fs.readFile(full, 'utf-8').catch(() => ''), path.basename(path.dirname(full)));
        if (parsed.slug === slug) return full;
      }
    }
    return null;
  }
  return walk(locRoot);
}

// Write/clear one inline "**Label:** value" metadata field on a location card — used by
// routes/cities.js for the significant-place → zone/control write-back (city → location,
// doc/design/archive/2026-08-02-city-creation-restructure-techspec.md §5.2). Mirrors (but does not
// replace) the generic fieldMap branch inside PUT /api/locations/:slug/fields
// (routes/locations.js) — same reasoning as writeCharacterCardField above: left that
// multi-field batched route alone, this is a standalone single-field read-modify-write.
async function writeLocationCardField(city, slug, mdKey, rawValue) {
  const mdPath = await findLocMdPath(slug, city);
  if (!mdPath) return false;
  let card = await fs.readFile(mdPath, 'utf-8');
  const esc = mdKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  card = card.replace(
    new RegExp(`(\\*\\*${esc}:\\*\\*)\\s*([^|\\n]+?)(?=\\s*\\||\\s*\\n|$)`, 'm'),
    `$1 ${sanitizeInlineText(rawValue).replace(/\|/g, '∣')}`
  );
  await writeFileAtomic(mdPath, card, 'utf-8');
  invalidateLocs(city);
  return true;
}

// Пишет ОДНУ строку VtM-таблицы локации (| **Label** | значение |) — то же место
// хранения, что locStatus/faction/figures/threats/masquerade (парсер — parsers/location.js,
// «VtM table fields»). В отличие от writeLocationCardField (бюллеты **Label:** с
// двоеточием), формат таблицы другой (**Label** без двоеточия, между `|`) — нужна
// отдельная функция, иначе запись в «Статус»/«Фракция» и т.п. тихо не находит
// совпадение и молча ничего не меняет (2026-08-06, техспека «карточка локации» §3.1 —
// выделено из PUT /api/locations/:slug/fields, ветка vtmTable, чтобы не дублировать
// regex между HTTP-путём и sync-путём из «Отмеченных локаций» города).
const VTM_TABLE_FIELD_LABELS = { locStatus: 'Статус', faction: 'Фракция', figures: 'Постоянные фигуры', threats: 'Угрозы', masquerade: 'Маскарад' };
async function writeLocationVtmTableField(city, slug, key, value) {
  const label = VTM_TABLE_FIELD_LABELS[key];
  if (!label) throw new Error(`Неизвестный VtM-ключ таблицы: ${key}`);
  const mdPath = await findLocMdPath(slug, city);
  if (!mdPath) return false;
  let card = await fs.readFile(mdPath, 'utf-8');
  const cellVal = sanitizeInlineText(String(value ?? '').trim()).replace(/\|/g, '∣');
  card = card.replace(
    /(## (?:🩸\s+)?(?:VtM[^\n]*|Контекст[^\n]*)\n+)([\s\S]+?)(\n## |\n---|$)/i,
    (_, hdr, body, tail) => {
      const lines = body.split('\n');
      const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rowRe = new RegExp(`^\\|\\s*\\*\\*${esc}\\*\\*\\s*\\|`);
      const idx = lines.findIndex(l => rowRe.test(l));
      if (!cellVal) { if (idx !== -1) lines.splice(idx, 1); return hdr + lines.join('\n') + tail; }
      const row = `| **${label}** | ${cellVal} |`;
      if (idx !== -1) lines[idx] = row; else lines.push(row);
      return hdr + lines.join('\n') + tail;
    }
  );
  await writeFileAtomic(mdPath, card, 'utf-8');
  invalidateLocs(city);
  return true;
}

async function getAllLocations(city = DEFAULT_CITY) {
  const cached = _getCacheView(city, 'locs');
  if (cached) return cached;

  const locRoot = locsDir(city);
  const result  = [];

  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.startsWith('_') || entry.name === '.gitkeep' || entry.name === DISTRICT_FILENAME) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.name.endsWith('.md')) {
        try {
          const content   = await fs.readFile(fullPath, 'utf-8');
          const locFolder = path.dirname(fullPath);
          const loc       = parseLocation(content, path.basename(locFolder));
          loc.raw        = content; // полное содержимое карточки — источник для экспорта/импорта
          loc.dirRelPath = path.relative(locRoot, locFolder).split(path.sep).join('/');
          const artDir    = path.join(locFolder, 'art');
          const artFiles  = await fs.readdir(artDir).catch(() => []);
          const imgFiles  = artFiles.filter(f => /\.(jpg|jpeg|png|webp|gif)$/i.test(f)).sort();
          if (imgFiles.length) {
            const relParts = path.relative(locRoot, locFolder).split(path.sep);
            const base = `/city-img/${city}/locations/` + relParts.map(p => encodeURIComponent(p)).join('/') + '/art/';
            loc.imageUrl  = base + encodeURIComponent(imgFiles[0]);
            loc.imageUrls = imgFiles.map(f => base + encodeURIComponent(f));
          }
          result.push(loc);
        } catch {}
      }
    }
  }

  await walk(locRoot);
  _setCacheView(city, 'locs', result);
  return result;
}

// Лёгкий вариант getAllLocations для грида: без raw-содержимого (тяжёлая
// markdown-карточка), но со сканированием art/ — без imageUrl грид и модалка
// показывают плейсхолдер 📍 вместо арта (регресс после введения lightweight,
// восстановлено 2026-09-23). Полный список картинок карусели всё равно
// догружает /api/locations/:slug/images при открытии модалки.
async function getLightweightLocations(city = DEFAULT_CITY) {
  const cached = _getCacheView(city, 'locsLight');
  if (cached) return cached;

  const locRoot = locsDir(city);
  const result  = [];

  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.startsWith('_') || entry.name === '.gitkeep' || entry.name === DISTRICT_FILENAME) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.name.endsWith('.md')) {
        try {
          const content   = await fs.readFile(fullPath, 'utf-8');
          const locFolder = path.dirname(fullPath);
          const loc       = parseLocation(content, path.basename(locFolder));
          loc.dirRelPath  = path.relative(locRoot, locFolder).split(path.sep).join('/');
          const artDir    = path.join(locFolder, 'art');
          const artFiles  = await fs.readdir(artDir).catch(() => []);
          const imgFiles  = artFiles.filter(f => /\.(jpg|jpeg|png|webp|gif)$/i.test(f)).sort();
          if (imgFiles.length) {
            const relParts = path.relative(locRoot, locFolder).split(path.sep);
            const base = `/city-img/${city}/locations/` + relParts.map(p => encodeURIComponent(p)).join('/') + '/art/';
            loc.imageUrl  = base + encodeURIComponent(imgFiles[0]);
            loc.imageUrls = imgFiles.map(f => base + encodeURIComponent(f));
          }
          result.push(loc);
        } catch {}
      }
    }
  }

  await walk(locRoot);
  _setCacheView(city, 'locsLight', result);
  return result;
}

// Все модули города: chronicles/<хроника>/modules/<модуль>/ → { name, chronicle, dir }.
async function listModules(city = DEFAULT_CITY) {
  const out = [];
  let chrs;
  try { chrs = await fs.readdir(chroniclesDir(city), { withFileTypes: true }); } catch { return out; }
  for (const ch of chrs) {
    if (!ch.isDirectory() || ch.name.startsWith('_')) continue;   // _deleted/ — корзина
    const mdir = path.join(chroniclesDir(city), ch.name, 'modules');
    let mods; try { mods = await fs.readdir(mdir, { withFileTypes: true }); } catch { continue; }
    for (const m of mods)
      if (m.isDirectory() && !m.name.startsWith('.'))
        out.push({ name: m.name, chronicle: ch.name, dir: path.join(mdir, m.name) });
  }
  return out;
}

// Отображаемое название хроники (кириллица) из H1 её events.md — единый источник
// с /api/chronicles (routes/chronicles.js), чтобы модуль/поиск/т.п. не показывали
// голый слаг там, где нужно название.
async function getChronicleDisplay(city, chr) {
  const evRaw = await fs.readFile(path.join(chroniclesDir(city), chr, 'events.md'), 'utf-8').catch(() => null);
  if (evRaw) {
    const m = evRaw.replace(/^﻿/, '').match(/^#\s+(.+?)\s+—\s+События/m);
    if (m) return m[1].replace(/^[^\p{L}\p{N}]+/u, '').trim();
  }
  return chr;
}

// Open threads are now per-chronicle (chronicles/<chr>/open_threads.md); aggregate them.
async function readOpenThreadsRaw(city = DEFAULT_CITY) {
  let all = '';
  // 1. Archive-level file (primary in older layout)
  const archiveFile = path.join(archiveDir(city), 'open_threads.md');
  const archiveRaw  = await fs.readFile(archiveFile, 'utf-8').catch(() => null);
  if (archiveRaw) all += '\n' + archiveRaw;
  // 2. Per-chronicle files (newer layout)
  let chrs; try { chrs = await fs.readdir(chroniclesDir(city), { withFileTypes: true }); } catch { chrs = []; }
  for (const ch of chrs) {
    if (!ch.isDirectory() || ch.name.startsWith('_')) continue;   // _deleted/ — корзина
    const raw = await fs.readFile(path.join(chroniclesDir(city), ch.name, 'open_threads.md'), 'utf-8').catch(() => null);
    if (raw) all += '\n' + raw;
  }
  return all;
}

// ── Chronicle event aggregation ────────────────────────────────────────────────
// Shared by routes/chronicles.js (chronicle-level views) and server.js
// (/api/status, /api/integrity, /api/run-tool) — moved here (E1.2) so both sides
// use one implementation instead of drifting.
const RU_MONTH_STEMS = [
  ['январ', 1], ['феврал', 2], ['март', 3], ['апрел', 4], ['мая', 5], ['май', 5],
  ['июн', 6], ['июл', 7], ['август', 8], ['сентябр', 9], ['октябр', 10], ['ноябр', 11], ['декабр', 12]
];

// Numeric sort score for event dates: larger = more recent.
// Handles "Декабрь 2010, начало месяца", "Ноябрь 2010, суббота ~22:00",
// ISO "2010-11-15", plain "март 2010", etc.
function eventDateScore(dateStr) {
  const s = (dateStr || '').toLowerCase();

  // Year
  const yearM = s.match(/(\d{4})/);
  const year  = yearM ? parseInt(yearM[1]) : 0;

  // Month
  let month = 0;
  for (const [stem, n] of RU_MONTH_STEMS) { if (s.includes(stem)) { month = n; break; } }
  // ISO fallback: YYYY-MM or YYYY-MM-DD
  if (!month) { const mm = s.match(/\d{4}-(\d{2})/); if (mm) month = parseInt(mm[1]); }

  // Day within month (1-31 → position 1–31; qualifiers below)
  let day = 15; // default: middle of month
  const isoDay = s.match(/\d{4}-\d{2}-(\d{2})/);
  if (isoDay) {
    day = parseInt(isoDay[1]);
  } else {
    const dayM = s.match(/\b(\d{1,2})\s*(?:числ|д\.)/);
    if (dayM) day = parseInt(dayM[1]);
    else if (/начал|начало/.test(s)) day = 3;
    else if (/середин/.test(s))     day = 15;
    else if (/конец|конца|конц/.test(s)) day = 27;
    else if (/конец\s*мес|late/i.test(s)) day = 27;
  }

  // Hour (for intra-day ordering): "~22:00", "04:00" etc.
  let hour = 12;
  const hrM = s.match(/(\d{1,2}):(\d{2})/);
  if (hrM) hour = parseInt(hrM[1]);

  return year * 100000000 + month * 1000000 + day * 10000 + hour * 100;
}

// Fuzzy name resolver (mirrors the /api/graph relationship matcher). Shared by
// routes/dashboard.js (/api/integrity) and routes/tools.js (buildSessionPlan) — moved
// here (E1.2d) so both use one implementation instead of drifting.
function makeNameResolver(names) {
  const idSet = new Set(names);
  return function resolve(tgt) {
    if (!tgt) return null;
    if (idSet.has(tgt)) return tgt;
    const tl = tgt.toLowerCase();
    for (const id of idSet) if (id.toLowerCase() === tl) return id;
    for (const id of idSet) {
      const il = id.toLowerCase();
      if (il.startsWith(tl) || tl.startsWith(il.split(' ')[0])) return id;
    }
    return null;
  };
}

// charName → { has: bool, files: Set } describing the character's Journal_ folder
async function getDiaryIndex(city, chars) {
  const idx = {};
  for (const c of chars) {
    const jdir  = path.join(charsDir(city), c.lineageFolder, c.slug, 'journal');
    const files = await fs.readdir(jdir).catch(() => null);
    idx[c.name] = files ? { has: true, files: new Set(files) } : { has: false, files: new Set() };
  }
  return idx;
}

function eventMonthKey(dateStr) {
  const s = (dateStr || '').toLowerCase();
  const ym = s.match(/(\d{4})/);
  if (!ym) return null;
  const year = parseInt(ym[1]);
  let month = null;
  for (const [stem, n] of RU_MONTH_STEMS) { if (s.includes(stem)) { month = n; break; } }
  if (!month) return null;
  return { year, month, key: `${year}-${String(month).padStart(2, '0')}` };
}

// Aggregate all ### 📅 events from chronicles/<chr>/events.md (the real per-event detail).
async function aggregateEvents(city = DEFAULT_CITY) {
  const out = [];
  let chrs;
  try { chrs = await fs.readdir(chroniclesDir(city), { withFileTypes: true }); } catch { return out; }
  for (const ch of chrs) {
    if (!ch.isDirectory() || ch.name.startsWith('_')) continue;   // _deleted/ — корзина
    const raw = await fs.readFile(path.join(chroniclesDir(city), ch.name, 'events.md'), 'utf-8').catch(() => null);
    if (!raw) continue;
    const content = raw.replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    content.split(/\n(?=###\s*📅)/).filter(c => /^###\s*📅/.test(c.trim()))
      .forEach(c => { const ev = parseEvent(c.trim(), out.length); ev.chronicle = ch.name; out.push(ev); });
  }
  // Sort newest → oldest by event date
  out.sort((a, b) => eventDateScore(b.date) - eventDateScore(a.date));
  // Re-assign sequential IDs after sort
  out.forEach((ev, i) => { ev.id = i; });
  return out;
}

// Skeleton content for a brand-new chronicle's events.md / open_threads.md.
// Shared by routes/chronicles.js (chronicle create) and server.js (/api/run-tool
// session-plan builder, which can recreate these files for an existing chronicle).
function renderChronicleEventsSkeleton(displayName) {
  return `# 📖 ${displayName} — События\n\n> Хроника города · сводка города — [events.md](../../archive/events.md)\n> Протокол записей — [chronicle.md](../../../../system/rules/chronicle.md)\n\n---\n\n`;
}
function renderOpenThreadsSkeleton(displayName) {
  return `# 🧵 Открытые нити — ${displayName}\n\n| # | Нить | Источник | Статус | Приоритет |\n|---|---|---|---|---|\n\n## 🗂️ Архив закрытых\n\n*(пусто)*\n`;
}

// Recursively find/delete — shared by routes/chronicles.js (chronicle delete
// preview + delete) and routes/modules.js (module delete).
async function findMdFiles(dir) {
  const result = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) result.push(...await findMdFiles(full));
    else if (e.name.endsWith('.md')) result.push(full);
  }
  return result;
}
async function rmdir(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await rmdir(p);
    else await fs.unlink(p);
  }
  await fs.rmdir(dir);
}

// ── Fuzzy name matching ────────────────────────────────────────────────────────
// Shared by server.js (/api/characters/:id/dialogue, module-only NPC fallback)
// and routes/modules.js (NPC/location reuse during module fill, npc.md lookups).
// Normalize a name for fuzzy matching (lowercase, ё→е, drop punctuation/emoji)
function _normName(s) {
  return String(s).toLowerCase().replace(/ё/g, 'е')
    .replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
// True if two names plausibly refer to the same entity (token-subset on tokens ≥3 chars)
function _nameMatch(a, b) {
  const na = _normName(a), nb = _normName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ta = na.split(' ').filter(t => t.length >= 3);
  const tb = nb.split(' ').filter(t => t.length >= 3);
  if (!ta.length || !tb.length) return false;
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  return short.every(t => long.includes(t));
}
// Find a modular (non-canon) NPC card inside a module's npc/ folder by character name.
async function _findModularNpcCard(npcRoot, name) {
  const dirs = await fs.readdir(npcRoot, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const card = await fs.readFile(path.join(npcRoot, d.name, `${d.name}.md`), 'utf-8').catch(() => '');
    if (!card) continue;
    // First heading of any level → strip emoji and «Карточка НПС:»-style prefixes, take part before « — »
    const head = (card.match(/^#{1,6}\s+(.+)$/m)?.[1] || '')
      .replace(/^[^\p{L}]+/u, '')
      .replace(/^карточка\s+нпс\s*:?\s*/i, '')
      .replace(/^нпс\s*:?\s*/i, '');
    const cardName = head.split(/\s*[—–]\s*/)[0];      // «Гиль — модульный НПС» → «Гиль»
    if (_nameMatch(cardName, name) || _nameMatch(head, name) || _normName(head).includes(_normName(name))) {
      const clan = (card.match(/\*\*Клан(?:\s*\/\s*Раса)?:\*\*\s*([^\n|]+)/)?.[1]
                 || card.match(/\|\s*\*\*Клан\*\*\s*\|\s*([^\n|]+)/)?.[1] || '').trim();
      return { card, clan, cardPath: path.join(npcRoot, d.name, `${d.name}.md`), slug: d.name };
    }
  }
  return null;
}

// Суммарный размер дерева в байтах — для «Инструменты → Бэкап» (показать вес города
// до архивации). В отличие от countMdFiles считает ВСЕ файлы (арт — основной вклад
// в размер, ради него бэкап и нужен), включая _deleted/, чтобы цифра совпадала с тем,
// что реально попадёт в архив (архивируется вся папка города как есть).
async function dirSize(dir) {
  let n = 0;
  try {
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) n += await dirSize(full);
      else n += (await fs.stat(full).catch(() => ({ size: 0 }))).size;
    }
  } catch {}
  return n;
}

// ── Misc shared helpers ────────────────────────────────────────────────────────
async function countMdFiles(dir) {
  let n = 0;
  try {
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      // `_`-папки — soft-delete корзина (`_deleted/`, по тому же соглашению, что и обход
      // getAllLocations/getAllCharacters ниже) — без этого исключения счётчик локаций на
      // Панели/карточке города считал мягко удалённые карточки как живые (найдено
      // 2026-08-06: «27 локаций» на Панели против реальных 25 на странице «Локации»,
      // разница — ровно 2 файла в locations/_deleted/).
      if (item.name.startsWith('.') || item.name.startsWith('_')) continue;
      if (item.isDirectory()) n += await countMdFiles(path.join(dir, item.name));
      else if (item.name.endsWith('.md') && item.name !== 'characters_index.md' && item.name !== DISTRICT_FILENAME) n++;
    }
  } catch {}
  return n;
}

// Run `fn` over `items` with bounded concurrency; preserves input order.
// Keeps bulk file reads parallel without exhausting file descriptors.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const worker = async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Extract a markdown table cell "| **Label** | value |" by label → trimmed value or null.
// Memoizes the compiled regex per label (these run in tight label loops over many cards).
const _tableCellRe = new Map();
function tableCell(content, label) {
  let re = _tableCellRe.get(label);
  if (!re) { re = new RegExp(`\\|\\s*\\*\\*${label}\\*\\*\\s*\\|\\s*([^|\\n]+)\\|`); _tableCellRe.set(label, re); }
  const m = content.match(re);
  return m ? m[1].trim() : null;
}

// ── Character card: editable field labels ────────────────────────────────────
// Разделяется routes/characters.js (PUT /fields) и lib/biography-profile.js
// (biographyFactLines — подписи карточных фактов в AI-промтах генерации).
const EDITABLE_FIELD_MAP = {
  status:        'Статус',
  statusDetails: 'Детали статуса',
  gender:       'Пол',
  clan:         'Клан',
  sect:         'Секта',
  generation:   'Поколение',
  birthYear:    'Год рождения',
  embraceYear:  'Год обращения',
  sire:         'Сир',
  childe:       'Дитя',
  location:     'Домен / Локация',
  hierarchy:    'Титул в городе',
  derangements: 'Деранжементы / Особенности',
  disciplines:  'Дисциплины',
  profession:   'Профессия',
  role:         'Роль',
  belonging:    'Принадлежность',
  biography:    'Биография',
  biographyNotes: 'Заметки к биографии',
  outfit:       'Одежда',
  appearance:   'Внешность',
  voice:        'Голос',
  personality:  'Характер',
  want:         'Хочет',
  fear:         'Боится',
  leverage:     'Рычаг',
  nature:       'Натура',
  demeanor:     'Маска',
  concept:      'Амплуа',
  // ── Линейко-специфичные поля (феи/смертные/иное) ──
  race:         'Раса',
  kith:         'Род',
  court:        'Двор',
  tribe:        'Племя',            // оборотни (шапка листа оборотня)
  auspice:      'Покровительство',  // оборотни; в старых карточках строка «Каста»
  breed:        'Порода',           // оборотни
  tradition:    'Традиция',         // маги (Принадлежность в шапке листа мага)
  title:        'Титул',
  features:     'Особенности / Способности',
  relatives:    'Родственники',
  attitude:     'Отношение к сверхъестественному',
  sectRole:     'Роль в секте',
  organization: 'Организация',
  position:     'Должность',
};

// Card fields that are mirrored in the V20 sheet's «🧩 Шапка» header table — kept in
// sync both ways: edits to the card push into an existing sheet (see _syncSheetHeader),
// and a freshly (re)generated sheet has these re-stamped from the card so the AI can't
// drift them from what's already known (see _generateV20Sheet's post-process below).
const SHEET_HEADER_FROM_CARD = {
  name: 'Имя', clan: 'Клан', generation: 'Поколение', sire: 'Сир',
  nature: 'Натура', demeanor: 'Маска', concept: 'Амплуа',
};

// Replace the value cell of a «| **Label...** | value |» row in the sheet's header
// table. Matches the label by prefix (handles suffixes like «Клан (Clan)»). No-op if
// the row isn't found — never fabricates table structure that isn't already there.
function _setSheetHeaderCell(md, labelPrefix, value) {
  const escaped = String(labelPrefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^(\\|\\s*\\*\\*${escaped}[^*]*\\*\\*\\s*\\|\\s*)[^|]*(\\|)`, 'm');
  return re.test(md) ? md.replace(re, (_, pre, post) => `${pre}${value} ${post}`) : md;
}

// Write/clear a single "- **Label:** value" bullet line in a character card — used by
// routes/cities.js for the political-role → «Иерархия» write-back (city → character,
// doc/design/archive/2026-08-02-city-creation-restructure-techspec.md §4.2). Mirrors (but does not
// replace) the generic-field branch inside PUT /api/characters/:slug/fields
// (routes/characters.js) — left that batched multi-field route alone rather than risk its
// existing behaviour/tests; this is a standalone single-field read-modify-write instead.
async function writeCharacterCardField(city, char, mdKey, rawValue) {
  const cardPath = path.join(charsDir(city), char.lineageFolder, char.slug, `${char.slug}.md`);
  let card = (await fs.readFile(cardPath, 'utf-8')).replace(/^﻿/, '');
  const value   = String(rawValue == null ? '' : rawValue).replace(/\n+/g, ' ').trim();
  const escaped = mdKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lineRe  = new RegExp(`^(- \\*\\*${escaped}[^*]*:\\*\\*).*$`, 'm');
  const newLine = `- **${mdKey}:** ${value}`;
  if (lineRe.test(card)) {
    card = card.replace(lineRe, newLine);
  } else {
    const lastM = [...card.matchAll(/^- \*\*[^*:\n]+[^*]*:\*\*\s*.+$/gm)].at(-1);
    if (lastM) {
      const pos = lastM.index + lastM[0].length;
      card = card.slice(0, pos) + '\n' + newLine + card.slice(pos);
    }
  }
  await writeFileAtomic(cardPath, card, 'utf-8');
  invalidateChars(city);
}

function cityMutation(handler) {
  return (req, res, next) => withFileLock(charsDir(reqCity(req)), () => handler(req, res)).catch(next);
}

module.exports = {
  cityMutation, updateTextFile,
  ROOT, CITIES_DIR, AUDIO_DIR, DEFAULT_CITY,
  cityDir, charsDir, locsDir, chroniclesDir, archiveDir,
  reqCity, listCities,
  writeFileAtomic,
  // Переносы папок (корзина, восстановление, удаление города) спотыкаются на Windows
  // о тот же удерживаемый дескриптор, что и запись файла, — используют этот же повтор.
  renameWithRetry: _renameWithRetry,
  CHARS_TTL: TTL.chars, LOCS_TTL: TTL.locs,
  invalidateChars, invalidateLocs,
  getBrokenLinks, setBrokenLinks,
  LINEAGE_MAP,
  getAllCharacters, getGraphCharacters, getAllLocations, getLightweightLocations, findLocMdPath, listModules, getChronicleDisplay,
  readOpenThreadsRaw,
  countMdFiles, mapLimit, tableCell,
  EDITABLE_FIELD_MAP, SHEET_HEADER_FROM_CARD, _setSheetHeaderCell,
  writeCharacterCardField, writeLocationCardField, writeLocationVtmTableField,
  RU_MONTH_STEMS, eventDateScore, aggregateEvents,
  makeNameResolver, getDiaryIndex, eventMonthKey,
  renderChronicleEventsSkeleton, renderOpenThreadsSkeleton,
  findMdFiles, rmdir, dirSize,
  _normName, _nameMatch, _findModularNpcCard,
};
