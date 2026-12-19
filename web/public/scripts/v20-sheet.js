'use strict';
// V20 character sheet: structured editor, library picker (disciplines/psychics/
// merits/flaws), AI-markdown parsing, sheet overlay.
// Split out of scripts.js (10408 lines) 2026-07-09 — see
// doc/audit/2026-07-09-project-improvement-plan.md, P0.3. Shares scripts.js's
// global scope (no bundler here — same pattern as graph.js/locations.js), so
// this only needs to load before scripts.js itself, same as those two.

// C4 — V20 sheet panel for canonical characters: toolbar (generate/regenerate/edit) + rendered sheet.
// The sheet .md opens with a redundant title + nav blockquote
// ("# … — Лист персонажа V20"  /  "> 🔗 Карточка персонажа | Все персонажи").
// The modal already shows the name, links and tabs, so strip that leading block
// for DISPLAY only — the file (and edit/save) keeps the header for standalone use.
function _stripSheetHeader(md) {
  const lines = String(md).split(/\r?\n/);
  let first = 0;
  while (first < lines.length && /^\s*$/.test(lines[first])) first++;
  if (!/^#{1,3}\s+.*Лист персонажа/i.test(lines[first] || '')) return md;
  let i = first + 1;
  const skip = s => /^\s*$/.test(s)
    || /^>\s*🔗?.*(Карточк|Все персонаж)/i.test(s)
    || /^\s*-{3,}\s*$/.test(s);
  while (i < lines.length && skip(lines[i])) i++;
  return lines.slice(i).join('\n');
}

// ═══════════════════ Structured V20 sheet (STV2099 blank reproduction) ═══════════════════
// Source of truth = <slug>-sheet.json (sidecar). Falls back to parsing the AI
// markdown sheet. Dots = radio-style (fill 1..k); boxes = solid checkboxes.

const V20_ATTRS = {
  physical: [['strength', 'Сила'], ['dexterity', 'Ловкость'], ['stamina', 'Выносливость']],
  social:   [['charisma', 'Обаяние'], ['manipulation', 'Манипуляция'], ['appearance', 'Привлекательность'], ['composure', 'Самообладание']],
  mental:   [['perception', 'Восприятие'], ['intelligence', 'Интеллект'], ['wits', 'Смекалка'], ['resolve', 'Решительность']],
};
const V20_ATTR_GROUP_LABELS = { physical: t('v20.groupAttr.physical'), social: t('v20.groupAttr.social'), mental: t('v20.groupAttr.mental') };
const V20_ABILITIES = {
  talents:    ['Атлетика', 'Бдительность', 'Драка', 'Запугивание', 'Красноречие', 'Лидерство', 'Уличное чутьё', 'Хитрость', 'Шестое чувство', 'Эмпатия'],
  skills:     ['Вождение', 'Воровство', 'Выживание', 'Исполнение', 'Обращение с животными', 'Ремесло', 'Скрытность', 'Стрельба', 'Фехтование', 'Этикет'],
  knowledges: ['Гуманитарные науки', 'Естественные науки', 'Законы', 'Информатика', 'Медицина', 'Оккультизм', 'Политика', 'Расследование', 'Финансы', 'Электроника'],
};
const V20_ABILITY_GROUP_LABELS = { talents: t('v20.groupAbility.talents'), skills: t('v20.groupAbility.skills'), knowledges: t('v20.groupAbility.knowledges') };
const V20_HEALTH = [
  ['bruised', 'Помят', ''], ['hurt', 'Легко ранен', '−1'], ['injured', 'Ранен', '−1'],
  ['wounded', 'Серьёзно ранен', '−2'], ['mauled', 'Тяжело ранен', '−2'],
  ['crippled', 'Едва жив', '−5'], ['incapacitated', 'При смерти', ''],
];

const _clamp = (v, a, b) => { const n = Number(v); return Number.isFinite(n) ? Math.max(a, Math.min(b, Math.round(n))) : a; };
const _clamp05 = v => _clamp(v, 0, 5);
const _num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const _boolArr = (a, n) => Array.from({ length: n }, (_, i) => !!(a && a[i]));
const _fillBoxes = (n, k) => Array.from({ length: n }, (_, i) => i < k);
const _v20Norm = s => String(s || '').replace(/\*\*/g, '').toLowerCase().split('(')[0].trim();

function _v20Empty(lineage = 'vampires') {
  const ab = g => V20_ABILITIES[g].map(n => ({ name: n, val: 0, fixed: true }));
  return {
    lineage,
    header: { name: '', player: '', chronicle: '', nature: '', demeanor: '', concept: '', clan: '', generation: '', sire: '' },
    attributes: {
      physical: { strength: 1, dexterity: 1, stamina: 1 },
      social:   { charisma: 1, manipulation: 1, appearance: 1, composure: 1 },
      mental:   { perception: 1, intelligence: 1, wits: 1, resolve: 1 },
    },
    abilities: { talents: ab('talents'), skills: ab('skills'), knowledges: ab('knowledges') },
    // disciplines/psychicPowers/backgrounds/otherTraits/rituals — без строк по умолчанию (не
    // фиксированные 6 заготовок): у дисциплин/фона нет «канонического» списка, в отличие от
    // способностей (30 фиксированных талантов/навыков/знаний одни и те же у всех) — строки
    // появляются только вручную («+ Добавить»/«+ Из справочника») или из данных ИИ-листа
    // (см. _v20ParseMd). См. также _v20AddLibraryItem (заполняет первую пустую строку вместо
    // добавления новой) и обрезку хвостовых пустых строк в _v20Normalize.
    disciplines: [],
    // psychicPowers — мортал-аналог disciplines (см. _v20RenderSheet/discCol): «Нумина / Грани»
    // листа смертного (character_sheet_mortal.md, Шаг 8) — только для экстрасенсов/практиков,
    // у обычного смертного остаётся пустым/нулевым. Источник справочника — system/library/psychics/
    // (web/lib/psychics.js → GET /api/library/psychics, кэш ensurePsychics()/_psychicsCache).
    psychicPowers: [],
    backgrounds: [],
    virtues: { conscience: 1, selfcontrol: 1, courage: 1 },
    // meritsFlaws — массив [{name,points,kind:'merit'|'flaw'}], без строк по умолчанию (тот же
    // паттерн, что у disciplines/backgrounds/otherTraits/rituals — см. комментарий выше).
    meritsFlaws: [],
    humanity: 7, path: 'Человечность',
    willpower: { permanent: 1, temp: Array(10).fill(false) },
    // bloodPool — boolean grid (sized per generation's bloodMax at render time); bloodPoolCount —
    // plain number used instead of the grid for generation 3 (no fixed cap, free-form «счётчик»).
    // Mode is derived from m.header.generation at render/normalize time, not stored on the model.
    bloodPool: Array(20).fill(false), bloodPoolCount: 0, bloodPerTurn: 1,
    health: { bruised: false, hurt: false, injured: false, wounded: false, mauled: false, crippled: false, incapacitated: false },
    flaw: '', experience: { total: 0, spent: 0, log: [] },
    // ── Page 2 ──
    // specializations стартуют пустыми: строки появляются через «+», из ИИ-листа
    // (_v20ParseMd) или авто-добавлением при 4+ (_v20SyncSpecializations).
    specializations: [],
    otherTraits: [],
    rituals: [],
    history: '', goals: '',
    description: { birthDate: '', apparentAge: '', deathDate: '', gender: '', race: '', hair: '', eyes: '', heightWeight: '', build: '', nationality: '' },
    allies: '', possessions: '',
    combat: Array.from({ length: 4 }, () => ({ weapon: '', diff: '', damage: '', range: '', rate: '', clip: '', size: '' })),
  };
}

// Pad to a baseline of n rows, but never truncate a saved array that's longer than n —
// rows added via the «+ Добавить» UI (see _v20AddRow) must survive normalize/reload, not
// just the in-memory session. Length only ever grows here; trimming is the user's «×».
const _v20PadPairs = (arr, n, keys) => {
  const blank = () => Object.fromEntries(keys.map(k => [k, '']));
  const len = Math.max(n, Array.isArray(arr) ? arr.length : 0);
  const out = Array.from({ length: len }, blank);
  if (Array.isArray(arr)) arr.forEach((x, i) => { const o = blank(); for (const k of keys) o[k] = String(x?.[k] || ''); out[i] = o; });
  return out;
};

function _v20PickClamped(o, max = 5) {
  const r = {};
  if (o && typeof o === 'object') for (const k in o) r[k] = _clamp(o[k], 0, max);
  return r;
}
function _v20PadSlots(arr, n, max = 5) {
  const len = Math.max(n, Array.isArray(arr) ? arr.length : 0);
  const out = Array.from({ length: len }, () => ({ name: '', val: 0 }));
  if (Array.isArray(arr)) arr.forEach((x, i) => { out[i] = { name: String(x?.name || ''), val: _clamp(x?.val, 0, max) }; });
  return out;
}

// Та же логика, что у _v20PadSlots, но с полями {name,points,kind} вместо {name,val} — Очки
// достоинств/недостатков не ограничены 0–5 (в библиотеке встречаются costs до 7), kind по
// умолчанию 'merit'.
function _v20PadMeritsFlaws(arr, n) {
  const len = Math.max(n, Array.isArray(arr) ? arr.length : 0);
  const out = Array.from({ length: len }, () => ({ name: '', points: 0, kind: 'merit' }));
  if (Array.isArray(arr)) arr.forEach((x, i) => {
    out[i] = { name: String(x?.name || ''), points: Math.max(0, _num(x?.points, 0)), kind: x?.kind === 'flaw' ? 'flaw' : 'merit' };
  });
  return out;
}

// «Мордоворот (1 очко)» / «- Мордоворот» / «Мордоворот — 1» → имя для поиска
// в библиотеке.
function _v20ExtractMeritFlawName(line) {
  return String(line || '')
    .replace(/^[-•*]\s*/, '')
    .replace(/\(.*?\)/g, '')
    .replace(/[—-]\s*\d+\s*(очк\w*)?\s*$/i, '')
    .trim();
}

// Старый формат meritsFlaws — строка (по строке на пункт). Разбирает её в массив
// [{name,points,kind}]: имя ищет в объединённом справочнике (см. _v20LoadLibrary('meritflaw')) —
// если нашли, points/kind берутся оттуда; если нет (кастомная строка) — points из «(N)» в конце
// строки (0, если нет числа), kind по умолчанию 'merit' (старый формат тип вообще не хранил —
// это не регресс, а более полная информация, чем было; GM видит переключатель на каждой строке
// и может поправить руками).
async function _v20MigrateMeritsFlawsString(text) {
  const lib = await _v20LoadLibrary('meritflaw');
  const index = new Map();
  for (const item of lib) index.set(String(item.name || '').toLowerCase().trim(), item);

  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const name = _v20ExtractMeritFlawName(line);
    const hit = index.get(name.toLowerCase().trim());
    if (hit) {
      out.push({ name: hit.name, points: Number(hit.points) || 0, kind: hit._kind === 'flaw' ? 'flaw' : 'merit' });
    } else {
      const pm = line.match(/\((\d+)/);
      out.push({ name, points: pm ? parseInt(pm[1], 10) : 0, kind: 'merit' });
    }
  }
  return out;
}

// Убирает хвостовые пустые строки (без name) из секций без фиксированной базовой длины
// (disciplines/psychicPowers/backgrounds/otherTraits/rituals — см. _V20_BASELINE_LEN). Пустая
// строка не хранит информации, так что обрезка безопасна — старые сохранённые листы (записанные
// ещё при жёстком минимуме в 6 строк) «самоисправляются» до актуального формата при следующем
// открытии, без миграции.
function _v20TrimTrailingEmpty(arr) {
  const out = arr.slice();
  while (out.length && !String(out[out.length - 1]?.name || '').trim()) out.pop();
  return out;
}

// Baseline row counts for the fixed-length sections that now support «+ Добавить» (see
// _v20AddRow/_v20RemoveRow below). Mirrors the literal counts already baked into _v20Empty()/
// _v20Normalize() — kept here as named constants so add/remove logic and the «cannot delete a
// baseline row» guard read from one place instead of repeating magic numbers.
// Нет защищённой базовой длины — все строки этих секций удаляемы (нет «канонических» дисциплин/
// фона/etc., в отличие от способностей, у которых есть фиксированный список).
const _V20_BASELINE_LEN = { disciplines: 0, psychicPowers: 0, backgrounds: 0, otherTraits: 0, rituals: 0, meritsFlaws: 0, specializations: 0 };
function _v20AbilityBaselineLen(g) { return V20_ABILITIES[g].length; }

// Авто-добавление специализаций при 4+ точках (канон V20: персонаж с 4+ точками
// в параметре должен иметь специализацию). Сканирует attributes.* (русские метки из
// V20_ATTRS) и все именованные abilities.*.*; имени, которого ещё нет в
// specializations[].ability (точное совпадение после trim), добавляет пустую строку
// {ability, spec:''}. Возвращает массив добавленных имён. Повторно не дублирует.
// Авто-удаления нет: при падении ниже 4 строка остаётся, пользователь удаляет её сам.
function _v20SyncSpecializations(m) {
  if (!m) return [];
  if (!Array.isArray(m.specializations)) m.specializations = [];
  const have = new Set(m.specializations.map(s => String(s?.ability || '').trim()));
  const added = [];
  const consider = name => {
    const nm = String(name || '').trim();
    if (!nm || have.has(nm)) return;
    have.add(nm);
    m.specializations.push({ ability: nm, spec: '' });
    added.push(nm);
  };
  for (const g of ['physical', 'social', 'mental'])
    for (const [k, ru] of V20_ATTRS[g])
      if (_num(m.attributes?.[g]?.[k], 0) >= 4) consider(ru);
  for (const g of ['talents', 'skills', 'knowledges'])
    for (const s of (m.abilities?.[g] || []))
      if (String(s?.name || '').trim() && _num(s?.val, 0) >= 4) consider(s.name);
  return added;
}

// Append one blank row to a fixed-length array section and re-render. `group` is set only for
// abilities (talents/skills/knowledges); other sections pass it as null. New rows are plain
// {name,val} (or {name,level} for rituals) — identical shape to the existing blank slots, so they
// flow through _v20Set/_v20DotCapFor/_v20ClampToGen without any special-casing.
function _v20AddRow(section, group) {
  const m = _v20Model;
  if (section === 'abilities') {
    m.abilities[group].push({ name: '', val: 0 });
  } else if (section === 'rituals') {
    m.rituals.push({ name: '', level: '' });
  } else if (section === 'specializations') {
    m.specializations.push({ ability: '', spec: '' });
  } else if (section === 'meritsFlaws') {
    m.meritsFlaws.push({ name: '', points: 0, kind: 'merit' });
  } else {
    m[section].push({ name: '', val: 0 });
  }
  _v20MarkDirty();
  _v20RenderSheet(document.getElementById('cdet-sheet-panel'), _v20Ctx.name);
}

// Remove one row added beyond the baseline count. Baseline/canonical rows (the first
// _V20_BASELINE_LEN[section] slots, or the fixed canonical ability rows) can never be
// removed this way — only rows the «+ Добавить» button itself created.
function _v20RemoveRow(section, group, idx) {
  const m = _v20Model;
  const arr = group ? m.abilities[group] : m[section];
  const baseline = group ? _v20AbilityBaselineLen(group) : _V20_BASELINE_LEN[section];
  if (idx < baseline || idx >= arr.length) return;
  arr.splice(idx, 1);
  _v20MarkDirty();
  _v20RenderSheet(document.getElementById('cdet-sheet-panel'), _v20Ctx.name);
}

// Generation → max dot value for Attributes/Abilities/Disciplines/Backgrounds/«other traits»
// (RULES_V20.generations[gen].maxDots — «Единая таблица максимума точек», см. character_sheet_v20.md).
// Falls back to 5 (classic cap) when the generation is unset/unrecognised.
function _v20MaxDotsForGen(gen) {
  const info = v20GenerationInfo(gen);
  return info?.maxDots || 5;
}

// Dotted model paths whose ceiling is the generation-aware «Единая таблица максимума точек»
// (Attributes/Abilities/Disciplines/Backgrounds + «other traits» = факты биографии под другим
// именем). Virtues/Willpower/Humanity keep their own fixed caps (5/10/10) — checked separately,
// not through this table — so a future «add row» feature can reuse this single check point
// without re-deriving which categories are generation-capped.
const _V20_GEN_CAPPED_PREFIXES = ['attributes.', 'abilities.', 'disciplines.', 'backgrounds.', 'otherTraits.'];

// Cap for a given dotted path on the current model: generation-aware max for the four capped
// categories (vampires only), else the classic fixed cap (10 for humanity/willpower, 5 otherwise).
function _v20DotCapFor(dpath, m) {
  const isVamp = (m.lineage || '') === 'vampires';
  if (isVamp && _V20_GEN_CAPPED_PREFIXES.some(p => dpath.startsWith(p))) return _v20MaxDotsForGen(m.header.generation);
  if (dpath === 'humanity' || dpath === 'willpower.permanent') return 10;
  return 5;
}

// Re-cap Attributes/Abilities/Disciplines/Backgrounds/«other traits» in-place after the user
// changes the generation field by hand (e.g. 5e → 13e), so a trait raised under a looser cap
// doesn't render with more filled dots than the new, smaller dot grid has slots for. Also
// resizes the blood pool grid (or switches to/from the 3e counter) to match the new generation.
function _v20ClampToGen(m) {
  if ((m.lineage || '') !== 'vampires') return;
  const cap = _v20MaxDotsForGen(m.header.generation);
  for (const g of ['physical', 'social', 'mental']) for (const k in m.attributes[g]) m.attributes[g][k] = _clamp(m.attributes[g][k], 0, cap);
  for (const g of ['talents', 'skills', 'knowledges']) for (const s of m.abilities[g]) s.val = _clamp(s.val, 0, cap);
  for (const d of m.disciplines) d.val = _clamp(d.val, 0, cap);
  for (const b of m.backgrounds) b.val = _clamp(b.val, 0, cap);
  for (const t of m.otherTraits) t.val = _clamp(t.val, 0, cap);
  const genInfo = v20GenerationInfo(m.header.generation);
  const bloodMax = genInfo?.bloodMax;
  if (bloodMax != null) {
    const filled = m.bloodPool.filter(Boolean).length;
    m.bloodPool = _fillBoxes(bloodMax, Math.min(bloodMax, filled));
  }
}

// Fill a fresh default with whatever a (possibly partial / legacy) model provides.
function _v20Normalize(m) {
  const e = _v20Empty(m?.lineage || 'vampires');
  if (!m || typeof m !== 'object') return e;
  if (m.lineage) e.lineage = m.lineage;
  Object.assign(e.header, m.header || {});
  const isVamp = e.lineage === 'vampires';
  const maxDots = isVamp ? _v20MaxDotsForGen(e.header.generation) : 5;
  for (const g of ['physical', 'social', 'mental']) Object.assign(e.attributes[g], _v20PickClamped(m.attributes?.[g], maxDots));
  for (const g of ['talents', 'skills', 'knowledges']) {
    const src = Array.isArray(m.abilities?.[g]) ? m.abilities[g] : [];
    // Первые 10 слотов — канон (имя из шаблона, val из сейва); всё выше baseline —
    // кастомные строки (добавлены через «+ Добавить»), полностью пустые
    // (без имени и без точек) выбрасываются — старые сейвы с 2 template-пустышками
    // «самоисправляются» при загрузке. Именованные кастомные не трогаем.
    const base = e.abilities[g];
    const customs = src.slice(base.length)
      .filter(s => String(s?.name || '').trim() || _num(s?.val, 0))
      .map(s => ({ name: String(s?.name || ''), val: _clamp(s?.val, 0, maxDots), fixed: false }));
    e.abilities[g] = base.map((slot, i) => ({
      name: slot.name, val: _clamp(src[i]?.val ?? slot.val, 0, maxDots), fixed: true,
    }));
    e.abilities[g].push(...customs);
  }
  e.disciplines = _v20TrimTrailingEmpty(_v20PadSlots(m.disciplines, 0, maxDots));
  // Психические способности не зависят от поколения (мортал его не имеет) — фиксированный max 5,
  // как и остальные мортал-черты; maxDots здесь уже =5 для немортал-веток не используется.
  e.psychicPowers = _v20TrimTrailingEmpty(_v20PadSlots(m.psychicPowers, 0, 5));
  e.backgrounds = _v20TrimTrailingEmpty(_v20PadSlots(m.backgrounds, 0, maxDots));
  Object.assign(e.virtues, _v20PickClamped(m.virtues, 5));
  // meritsFlaws: string → array (старый формат листа, ещё не открытый в браузере после этого
  // обновления). _v20Normalize не может быть async (вызывается синхронно из рендера) — сначала
  // синхронный разбор БЕЗ сверки с библиотекой (имя + очки из «(N)» суффикса, kind:'merit' по
  // умолчанию), чтобы модель никогда не была видимо пустой: случайное сохранение до того, как
  // придёт ответ библиотеки, не потеряет данные (просто останется неточным до обогащения).
  // Обогащение points/kind из справочника — в фоне, и трогает только строки, которые всё ещё
  // совпадают с исходным синхронным разбором (пользователь их не редактировал/не удалял), чтобы
  // не затереть правки, сделанные, пока промис ещё не разрешился.
  if (typeof m.meritsFlaws === 'string') {
    const rawString = m.meritsFlaws;
    const basic = String(rawString || '').split('\n').map(s => s.trim()).filter(Boolean).map(line => {
      const nm = _v20ExtractMeritFlawName(line);
      const pm = line.match(/\((\d+)/);
      return { name: nm, points: pm ? parseInt(pm[1], 10) : 0, kind: 'merit' };
    });
    e.meritsFlaws = _v20TrimTrailingEmpty(_v20PadMeritsFlaws(basic, 0));
    _v20MigrateMeritsFlawsString(rawString).then(enriched => {
      if (_v20Model !== e) return;
      const current = _v20Model.meritsFlaws;
      enriched.forEach((en, i) => {
        const cur = current[i];
        const orig = basic[i];
        if (cur && orig && cur.name === orig.name && cur.points === orig.points && cur.kind === orig.kind) {
          cur.name = en.name; cur.points = en.points; cur.kind = en.kind;
        }
      });
      _v20RenderSheet(document.getElementById('cdet-sheet-panel'), _v20Ctx?.name);
    });
  } else {
    e.meritsFlaws = _v20TrimTrailingEmpty(_v20PadMeritsFlaws(m.meritsFlaws, 0));
  }
  if (m.humanity != null) e.humanity = _clamp(m.humanity, 0, 10);
  if (m.path) e.path = m.path;
  if (m.willpower) { e.willpower.permanent = _clamp(m.willpower.permanent, 0, 10); e.willpower.temp = _boolArr(m.willpower.temp, 10); }
  const genInfo = isVamp ? v20GenerationInfo(e.header.generation) : null;
  const bloodMax = genInfo?.bloodMax || 20;
  if (m.bloodPool) e.bloodPool = _boolArr(m.bloodPool, bloodMax);
  e.bloodPoolCount = _num(m.bloodPoolCount, 0);
  if (m.bloodPerTurn != null) e.bloodPerTurn = _num(m.bloodPerTurn, 1);
  Object.assign(e.health, m.health || {});
  if (typeof m.flaw === 'string') e.flaw = m.flaw;
  if (m.experience) {
    e.experience.total = _num(m.experience.total, 0); e.experience.spent = _num(m.experience.spent, 0);
    e.experience.log = Array.isArray(m.experience.log)
      ? m.experience.log.slice(0, 50).map(x => ({ date: String(x?.date || ''), text: String(x?.text || ''), cost: _num(x?.cost, 0) }))
      : [];
  }
  // ── Page 2 ──
  // Специализации без паддинга: только фактически сохранённые строки, хвостовые
  // полностью пустые обрезаются (старые сейвы с паддинговыми пустыми открываются
  // пустым блоком). _v20TrimTrailingEmpty не подходит — он смотрит поле `name`,
  // здесь пара `ability`/`spec`, поэтому inline-цикл по обоим полям.
  e.specializations = Array.isArray(m.specializations)
    ? m.specializations.map(s => ({ ability: String(s?.ability || ''), spec: String(s?.spec || '') }))
    : [];
  while (e.specializations.length && !e.specializations[e.specializations.length - 1].ability.trim() && !e.specializations[e.specializations.length - 1].spec.trim()) e.specializations.pop();
  e.otherTraits = _v20TrimTrailingEmpty(_v20PadSlots(m.otherTraits, 0, maxDots));
  e.rituals = _v20TrimTrailingEmpty(_v20PadPairs(m.rituals, 0, ['name', 'level']));
  if (typeof m.history === 'string') e.history = m.history;
  if (typeof m.goals === 'string') e.goals = m.goals;
  Object.assign(e.description, m.description || {});
  if (typeof m.allies === 'string') e.allies = m.allies;
  if (typeof m.possessions === 'string') e.possessions = m.possessions;
  e.combat = _v20PadPairs(m.combat, 4, ['weapon', 'diff', 'damage', 'range', 'rate', 'clip', 'size']);
  // Старые персонажи с 4+ без строк специализаций получают недостающие один раз
  // (дедупликация внутри); без тоста — тихая миграция при загрузке.
  _v20SyncSpecializations(e);
  return e;
}

// Best-effort parse of the AI markdown sheet into the structured model.
function _v20ParseMd(md, lineage) {
  const m = _v20Empty(lineage || 'vampires');
  if (!md) return m;
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let sec = '', sub = '', mm;
  const rows = [];
  const secText = {};   // section title → raw prose lines (non-table, non-heading)
  for (const ln of lines) {
    if ((mm = ln.match(/^##\s+(.+)$/)))  { sec = mm[1].replace(/[#*]/g, '').trim().toLowerCase(); sub = ''; continue; }
    if ((mm = ln.match(/^###\s+(.+)$/))) { sub = mm[1].replace(/[#*]/g, '').trim().toLowerCase(); continue; }
    const isTable = /^\s*\|/.test(ln);
    if (!isTable) {
      const t = ln.trim();
      if (t && !/^-{3,}$/.test(t) && !/^>/.test(t)) (secText[sec] ??= []).push(t);
      continue;
    }
    if (/\|\s*:?-{3,}/.test(ln)) continue;
    const cells = ln.split('|').slice(1, -1).map(c => c.trim());
    if (cells.length < 2) continue;
    const name = cells[0].replace(/\*\*/g, '').trim();
    if (!name) continue;
    // Skip table header rows — their «●» header cell would parse as a rating of 1.
    if (/^(способност|характеристик|атрибут|дисциплин|факт биографии|backgrounds|предыстор|добродетел|параметр|ритуал|оружие|уровень|значение|название|поле)/i.test(name)) continue;
    const rating = _parseRatingCells(cells);
    rows.push({ sec, sub, name, nameNorm: _v20Norm(name), nameLow: name.toLowerCase(), val: rating ? rating.value : null, cells });
  }
  const findRow = ru => { const t = ru.toLowerCase(); return rows.find(r => r.nameNorm === t || r.nameNorm.startsWith(t)); };

  // Header
  const hmap = { 'имя': 'name', 'игрок': 'player', 'хроника': 'chronicle', 'натура': 'nature', 'маска': 'demeanor', 'амплуа': 'concept', 'клан': 'clan', 'поколение': 'generation', 'сир': 'sire' };
  for (const r of rows) {
    const key = hmap[r.nameNorm];
    if (key) { const v = (r.cells[1] || '').replace(/\*\*/g, '').trim(); if (v && v !== '—') m.header[key] = v; }
  }
  // Attributes
  for (const g of ['physical', 'social', 'mental']) for (const [k, ru] of V20_ATTRS[g]) { const r = findRow(ru); if (r && r.val != null) m.attributes[g][k] = r.val; }
  // Abilities (fixed + up to 2 custom extras per group)
  const groupRe = { talents: /талант/, skills: /навык/, knowledges: /знани/ };
  for (const g of ['talents', 'skills', 'knowledges']) {
    const used = new Set();
    V20_ABILITIES[g].forEach((ru, i) => { const r = findRow(ru); if (r) { used.add(r); if (r.val != null) m.abilities[g][i].val = r.val; } });
    const extras = rows.filter(r => groupRe[g].test(r.sub) && r.val != null && !used.has(r)
      && !V20_ABILITIES[g].some(ru => _v20Norm(ru) === r.nameNorm));
    let ei = 10;
    for (const r of extras) { if (ei > 11) break; m.abilities[g][ei] = { name: r.name.replace(/\*\*/g, '').trim(), val: r.val }; ei++; }
  }
  // Disciplines / Backgrounds (ordered, name + dots) — только строки, реально найденные в
  // ИИ-листе (push в изначально пустой массив, см. _v20Empty), без заготовок под пустые слоты.
  // Все строки, без усечения (FR9, doc/design/archive/2026-09-24-library-rituals-spec.md): списки растущие.
  const disc = rows.filter(r => /дисциплин/.test(r.sub) && r.val != null);
  disc.forEach(r => { m.disciplines.push({ name: r.name.replace(/\*\*/g, '').trim(), val: r.val }); });
  const bg = rows.filter(r => /(факт биографии|backgrounds|предыстор)/.test(r.sub) && r.val != null);
  bg.forEach(r => { m.backgrounds.push({ name: r.name.replace(/\*\*/g, '').trim(), val: r.val }); });
  // Психические способности — мортал-секция «## 🔆 Нумина / Грани» (своя «##», не подсекция
  // «Преимуществ», в отличие от дисциплин/фактов биографии выше — см. character_sheet_mortal.md).
  const psy = rows.filter(r => /нумина|грани/.test(r.sec) && r.val != null);
  psy.forEach(r => { m.psychicPowers.push({ name: r.name.replace(/\*\*/g, '').trim(), val: r.val }); });
  // Virtues
  for (const r of rows) {
    if (!/добродетел/.test(r.sub) || r.val == null) continue;
    if (/совесть|решимост/.test(r.nameNorm)) m.virtues.conscience = r.val;
    else if (/самоконтрол|инстинкт/.test(r.nameNorm)) m.virtues.selfcontrol = r.val;
    else if (/смелост|courage/.test(r.nameNorm)) m.virtues.courage = r.val;
  }
  // Достоинства и недостатки (Название | Тип | Очки, 3 колонки) — единственная markdown-таблица
  // в секции «⚠️ Слабости, изъяны, деранжементы» (остальное там — проза: «Клановая слабость:»,
  // «Изъян (Flaw):», список деранжементов — не таблицы, в rows не попадают). kind — по слову
  // «недостат» в колонке «Тип» (регистронезависимо), иначе 'merit'.
  const mf = rows.filter(r => /слабост/.test(r.sec) && r.cells.length === 3 && r.cells[0].trim() && r.cells[2].trim());
  mf.forEach(r => {
    const kind = /недостат/i.test(r.cells[1] || '') ? 'flaw' : 'merit';
    const points = parseInt((r.cells[2] || '').replace(/\D/g, ''), 10);
    m.meritsFlaws.push({ name: r.name.replace(/\*\*/g, '').trim(), points: Number.isFinite(points) ? points : 0, kind });
  });
  // Derived (numbers may exceed 5 → read the numeric cell directly)
  const genInfoForParse = (m.lineage === 'vampires') ? v20GenerationInfo(m.header.generation) : null;
  const bloodMaxForParse = genInfoForParse?.bloodMax || 20;
  for (const r of rows) {
    if (!/производные/.test(r.sec)) continue;
    const numC = r.cells.find((c, idx) => idx > 0 && /^\d+$/.test(c));
    const n = numC != null ? parseInt(numC, 10) : null;
    if (/столп/.test(r.nameLow) && !/bearing/.test(r.nameLow)) { const v = (r.cells[1] || '').trim(); if (v && v !== '—') m.path = v; }
    else if (/человечност|путь/.test(r.nameLow) && n != null) m.humanity = Math.min(10, n);
    else if (/постоянн/.test(r.nameLow) && n != null) m.willpower.permanent = Math.min(10, n);
    else if (/временн/.test(r.nameLow) && n != null) m.willpower.temp = _fillBoxes(10, Math.min(10, n));
    else if (/(запас крови|blood pool)/.test(r.nameLow) && n != null) {
      if (genInfoForParse && genInfoForParse.bloodMax == null) m.bloodPoolCount = n;       // 3-е поколение — счётчик без потолка
      else m.bloodPool = _fillBoxes(bloodMaxForParse, Math.min(bloodMaxForParse, n));
    }
    else if (/(предел траты|blood\/turn)/.test(r.nameLow) && n != null) m.bloodPerTurn = n;
  }

  // ── Page 2 ──
  const clean = s => String(s || '').replace(/\*\*/g, '').trim();
  const notDash = s => { const v = clean(s); return v && v !== '—' && !/^⚠️?/.test(v) ? v : ''; };
  const secProse = re => { const k = Object.keys(secText).find(key => re.test(key)); return k ? secText[k].join('\n') : ''; };
  const afterLabel = (text, re) => { const ln = text.split('\n').find(l => re.test(l)); return ln ? notDash(ln.replace(/^[^:]*:\s*/, '')) : ''; };

  // Specializations (Способность | Специализация) — все найденные строки, без усечения
  // (растущий список, как дисциплины/факты биографии выше).
  const specs = rows.filter(r => /специализаци/.test(r.sec) && notDash(r.cells[0]) && notDash(r.cells[1]));
  specs.forEach((r) => { m.specializations.push({ ability: clean(r.cells[0]), spec: clean(r.cells[1]) }); });

  // Other traits (Параметр | ● | Значение, 3 cols) and Rituals (Ритуал | Уровень, 2 cols)
  // share one «Другие параметры и ритуалы» section → tell them apart by column count.
  const ot = rows.filter(r => /(другие параметры|ритуал)/.test(r.sec) && r.cells.length >= 3 && r.val != null && notDash(r.name));
  ot.forEach(r => { m.otherTraits.push({ name: clean(r.name), val: r.val }); });
  const rit = rows.filter(r => /(другие параметры|ритуал)/.test(r.sec) && r.cells.length === 2 && notDash(r.name) && notDash(r.cells[1]));
  rit.forEach(r => { m.rituals.push({ name: clean(r.name), level: clean(r.cells[1]) }); });

  // Description (Поле | Значение)
  const dmap = { 'дата рождения': 'birthDate', 'видимый возраст': 'apparentAge', 'дата смерти': 'deathDate', 'пол': 'gender', 'раса': 'race', 'волосы': 'hair', 'глаза': 'eyes', 'рост/вес': 'heightWeight', 'телосложение': 'build', 'национальность': 'nationality' };
  for (const r of rows) { if (!/описание/.test(r.sec)) continue; const key = dmap[r.nameNorm]; if (key) m.description[key] = notDash(r.cells[1]); }

  // Combat (weapon | diff | damage | range | rate | clip | size)
  const ckeys = ['weapon', 'diff', 'damage', 'range', 'rate', 'clip', 'size'];
  const cmb = rows.filter(r => /боевые столкновения/.test(r.sec) && r.cells.some(c => notDash(c)));
  cmb.slice(0, 4).forEach((r, i) => { const o = {}; ckeys.forEach((k, j) => o[k] = clean(r.cells[j] || '')); m.combat[i] = o; });

  // Prose sections
  const histText = secProse(/история/);
  m.history = afterLabel(histText, /истори/i) || (notDash(histText) && !/цел/i.test(histText) ? histText : '');
  m.goals = afterLabel(histText, /цел/i);
  m.allies = secProse(/союзники/).split('\n').map(l => l.replace(/^[-*]\s*/, '')).filter(s => notDash(s)).join('\n');
  m.possessions = secProse(/имущество/).split('\n').map(l => l.replace(/^[-*]\s*/, '')).filter(s => notDash(s)).join('\n');

  return m;
}

// Пустые поля шапки V20-листа — из карточки (R1, R21): «Имя» у вампиров и смертных, Натура и
// Маска у обоих (запрос пользователя 2026-11-19: заполненные в «Информации» видны и в листе),
// у вампира ещё «Клан» и «Поколение». Заполненное пользователем не трогаем, ⚠️ пропускаем.
// Обратное направление (лист → карточка) пишет сервер в PUT /sheet-data; у листа подменыша
// своя такая же добивка (_chgSeedHeader), у оборотня и мага этих полей в шапке нет.
// Поля секты в шапке листа нет (схема vampire-1) — секту лист берёт из карточки сам (_vampSect).
// Поколение карточки («5-е») приводится к числу, как его пишет лист и читает v20GenerationInfo.
function _v20SeedHeader(card, header, lineage) {
  const h = header || {};
  if (!card) return h;
  const lin = lineage || card.lineage || '';
  const keys = lin === 'vampires' ? ['name', 'clan', 'generation', 'nature', 'demeanor']
    : lin === 'mortals' ? ['name', 'nature', 'demeanor'] : [];
  for (const k of keys) {
    let v = String(card[k] ?? '').trim();
    if (!v || v.includes('⚠️') || String(h[k] ?? '').trim()) continue;
    if (k === 'generation') { const n = v.match(/\d+/); if (n) v = n[0]; }
    h[k] = v;
  }
  return h;
}

function _v20ModelFrom(d, card) {
  let m;
  if (d && d.source === 'json' && d.data) { m = _v20Normalize(d.data); m.lineage = d.lineage || m.lineage; }
  else if (d && d.source === 'md') m = _v20ParseMd(d.md, d.lineage);
  else m = _v20Empty(d?.lineage || 'vampires');
  // Вампир — собственный лист (vampire-sheet.js, схема vampire-1): та же V20-модель без
  // Самообладания/Решительности, плюс Столп и тип урона в здоровье. Механика V20 (точки,
  // опыт, пикеры, проверка, бросок) работает с ней через те же глобалы _v20Model/_v20Ctx.
  if ((m.lineage || '') === 'vampires' && typeof _vampNormalize === 'function')
    m = _vampNormalize(m, d && d.source === 'json' ? d.data : null, d && d.source === 'md' ? d.md : null);
  if (card) {
    const genBefore = m.header.generation;
    _v20SeedHeader(card, m.header, m.lineage);
    // Поколение пришло из карточки — пул крови и потолки точек пересчитать под него.
    if (m.header.generation !== genBefore) _v20ClampToGen(m);
  }
  return m;
}

// Атрибуты, которые есть в этой модели: у vampire-1 нет Самообладания/Решительности.
function _v20AttrPairs(m, g) {
  return V20_ATTRS[g].filter(([k]) => m?.attributes?.[g]?.[k] !== undefined);
}

// ── Path get/set helpers (dotted, array-index aware) ──────────────────────────
function _v20Get(obj, path) { return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj); }
function _v20Set(obj, path, val) {
  const keys = path.split('.'); const last = keys.pop();
  const tgt = keys.reduce((o, k) => (o[k] ??= {}), obj);
  tgt[last] = val;
}

// ── Render fragments ──────────────────────────────────────────────────────────
function _v20DotsHtml(dpath, val, max = 5) {
  let s = `<span class="v20-dots" data-dpath="${dpath}" data-max="${max}">`;
  for (let dd = 1; dd <= max; dd++) s += `<span class="v20-dot${dd <= val ? ' on' : ''}" data-d="${dd}" role="radio" aria-checked="${dd === val}" tabindex="0"></span>`;
  return s + `<span class="v20-dot-num">${val}</span></span>`;
}
function _v20DotRow(label, dpath, val, max = 5) {
  return `<div class="v20-row"><span class="v20-row-name">${escHtml(label)}</span>${_v20DotsHtml(dpath, val, max)}</div>`;
}
// `removeKey` ('section' or 'section:group', e.g. 'disciplines' / 'abilities:talents') renders a
// «×» button wired to data-v20-remove/data-v20-remove-idx when present — only passed for rows past
// the section's baseline count (see _v20AddRow/_v20RemoveRow), so canonical rows never get a «×».
function _v20NamedDotRow(namePath, nameVal, dpath, val, max = 5, removeKey = '') {
  const rm = removeKey ? `<button type="button" class="v20-row-remove-btn" data-v20-remove="${escAttr(removeKey)}" data-v20-remove-idx="${dpath.match(/(\d+)/)?.[1] ?? ''}" title="${t('v20.removeRowTip')}">×</button>` : '';
  return `<div class="v20-row v20-named">${rm}<input class="v20-line-input" data-tpath="${namePath}" value="${escAttr(nameVal)}" placeholder="…">${_v20DotsHtml(dpath, val, max)}</div>`;
}
// Кумулятивные боксы (временная Воля, Запас крови кроме 3-го поколения): рендерятся как
// <span role="checkbox"> (НЕ <input type=checkbox>) — клик/Enter/Space обрабатывается делегированно
// в _v20BindPanel (onBox), заполняя 1..N разом, а не тогля один бокс независимо. Health-боксы
// (.v20-health-row) — отдельная разметка (см. healthRows в _v20RenderSheet), настоящие <input>,
// с независимым нативным change-тогглом; их эта функция не рендерит.
// `permanentCount` — значение постоянного трейта; заполненные боксы с индексом ≥ permanentCount
// получают класс .over (жёлтый) — визуальное исключение «временное > постоянного» (спека
// doc/design/archive/temp-trait-exception-color). По умолчанию Infinity — без .over (запас крови и пр.).
function _v20BoxesHtml(bpath, arr, permanentCount = Infinity) {
  return `<span class="v20-boxes">${arr.map((on, i) => `<span class="v20-box${on ? ' on' : ''}${on && i >= permanentCount ? ' over' : ''}" data-bpath="${bpath}" data-i="${i}" role="checkbox" aria-checked="${on}" tabindex="0"${on && i >= permanentCount ? ` title="${escAttr(t('v20.boxOverTip'))}"` : ''}></span>`).join('')}</span>`;
}
function _v20Field(label, tpath, val, extra = '') {
  return `<label class="v20-field"><span class="v20-field-lbl">${escHtml(label)}</span><input class="v20-field-input" data-tpath="${tpath}" value="${escAttr(val || '')}"${extra}></label>`;
}
// «+ Добавить» affordance appended at the end of a fixed-length section's row list. removeKey
// matches the one passed to _v20NamedDotRow/used by discRow/ritRow — 'section' or 'section:group'.
// tipKey — опциональный ключ тултипа (по умолчанию 'v20.addRowTip').
function _v20AddRowBtn(removeKey, tipKey) {
  return `<button type="button" class="v20-mini-action v20-add-row-btn" data-v20-add="${escAttr(removeKey)}" title="${t(tipKey || 'v20.addRowTip')}">+</button>`;
}

// Видимый возраст = Год обращения − Год рождения (карточка персонажа). Возвращает целое число
// при двух валидных числовых годах, иначе null (поле остаётся обычным редактируемым текстом —
// «⚠️ Не указан» и пр. card placeholders деградируют без NaN/краша, см. web/lib/parsers.js).
function _v20ComputeApparentAge(card) {
  if (!card) return null;
  const by = parseInt(String(card.birthYear ?? '').replace(/[^\d-]/g, ''), 10);
  const ey = parseInt(String(card.embraceYear ?? '').replace(/[^\d-]/g, ''), 10);
  if (!Number.isFinite(by) || !Number.isFinite(ey)) return null;
  const age = ey - by;
  return age >= 0 ? age : null;
}

// ── Rules engine: derived stats, auto badges, clan/generation actions, validation ──
function _v20Derive(m) {
  const isVamp = (m.lineage || '') === 'vampires';
  const out = { willpower: m.virtues.courage, humanity: null, gen: null };
  if (!m.path || /^человечност/i.test(m.path)) out.humanity = _clamp(m.virtues.conscience + m.virtues.selfcontrol, 0, 10);
  if (isVamp) out.gen = v20GenerationInfo(m.header.generation);
  return out;
}

function _v20AutoBadge(actual, computed, path, kind) {
  if (computed == null || !Number.isFinite(Number(computed))) return '';
  const match = Number(actual) === Number(computed);
  const title = match ? t('v20.autoMatch') : t('v20.autoComputed', { n: computed });
  return `<button type="button" class="v20-auto-badge${match ? ' is-match' : ''}" data-auto-path="${path}" data-auto-kind="${kind}" data-auto-val="${computed}" title="${escAttr(title)}">${match ? t('v20.autoLabel') : `↺ ${computed}`}</button>`;
}

function _v20ApplyAutoBadge(badge) {
  const path = badge.dataset.autoPath, kind = badge.dataset.autoKind, val = badge.dataset.autoVal;
  _v20Set(_v20Model, path, kind === 'dot' ? _clamp(val, 0, 10) : val);
  _v20MarkDirty();
  _v20RenderSheet(document.getElementById('cdet-sheet-panel'), _v20Ctx.name);
}

// ── Dice roller V20 (Фаза 4, GM-ориентированный) ────────────────────────────
let _v20RollLog = [];

function _v20RollPool(poolSize, difficulty, specialized) {
  const n = Math.max(0, poolSize);
  const dice = [];
  let successes = 0, ones = 0;
  for (let i = 0; i < n; i++) {
    const d = 1 + Math.floor(Math.random() * 10);
    dice.push(d);
    if (d === 1) ones++;
    else if (d >= difficulty) successes += (d === 10 && specialized) ? 2 : 1;
  }
  return { dice, successes, botch: n > 0 && successes === 0 && ones > 0 };
}

// Most severe checked wound level → numeric dice penalty (V20_HEALTH penalty text, e.g. '−2').
function _v20HealthPenalty(m) {
  let pen = 0;
  for (const [k, , penText] of V20_HEALTH) {
    if (!m.health[k]) continue;
    const n = parseInt(String(penText).replace(/[^\d]/g, ''), 10);
    if (Number.isFinite(n) && n > pen) pen = n;
  }
  return pen;
}

function _v20RollOptionsHtml() {
  const m = _v20Model;
  const attrOpts = ['<option value="">—</option>'];
  for (const g of ['physical', 'social', 'mental']) for (const [k, ru] of _v20AttrPairs(m, g)) attrOpts.push(`<option value="attributes.${g}.${k}">${escHtml(ru)} (${m.attributes[g][k]})</option>`);
  const abilOpts = ['<option value="">—</option>'];
  for (const g of ['talents', 'skills', 'knowledges']) m.abilities[g].forEach((s, i) => { if (s.name) abilOpts.push(`<option value="abilities.${g}.${i}">${escHtml(s.name)} (${s.val})</option>`); });
  return { attrOpts: attrOpts.join(''), abilOpts: abilOpts.join('') };
}

function _v20UpdateRollPoolInfo() {
  const attrSel = document.getElementById('v20-roll-attr'), abilSel = document.getElementById('v20-roll-abil');
  const bonus = _num(document.getElementById('v20-roll-bonus')?.value, 0);
  const attrVal = attrSel.value ? _num(_v20Get(_v20Model, attrSel.value), 0) : 0;
  const abilVal = abilSel.value ? _num(_v20Get(_v20Model, abilSel.value + '.val'), 0) : 0;
  const penalty = _v20HealthPenalty(_v20Model);
  const pool = Math.max(0, attrVal + abilVal + bonus - penalty);
  const info = document.getElementById('v20-roll-pool-info');
  if (info) info.textContent = t('v20.rollPoolInfo', { a: attrVal, b: abilVal, c: bonus, penalty: penalty ? t('v20.rollPenalty', { n: penalty }) : '', total: pool });
  return pool;
}

function _v20RenderRollLog() {
  const box = document.getElementById('v20-roll-log');
  if (!box) return;
  box.innerHTML = _v20RollLog.map(r =>
    `<div class="v20-roll-log-row"><span>${escHtml(r.label)}</span><span class="v20-roll-log-result ${r.botch ? 'is-botch' : r.successes > 0 ? 'is-success' : 'is-fail'}">${escHtml(r.text)}</span></div>`).join('');
}

function _v20DoRoll() {
  const attrSel = document.getElementById('v20-roll-attr'), abilSel = document.getElementById('v20-roll-abil');
  const diff = _num(document.getElementById('v20-roll-diff')?.value, 6);
  const spec = !!document.getElementById('v20-roll-spec')?.checked;
  const pool = _v20UpdateRollPoolInfo();
  const r = _v20RollPool(pool, diff, spec);
  const optLabel = sel => sel.value ? sel.options[sel.selectedIndex].textContent.replace(/\s*\(\d+\)$/, '') : '';
  const label = [optLabel(attrSel), optLabel(abilSel)].filter(Boolean).join(' + ') || `${t('v20.rollPoolLabel')} ${pool}`;
  const resultText = r.botch ? t('v20.rollBotch') : r.successes > 0 ? t('v20.rollSucceed', { n: r.successes }) : t('v20.rollFail');
  const verdictClass = r.botch ? 'is-botch' : r.successes > 0 ? 'is-success' : 'is-fail';
  const diceHtml = r.dice.length
    ? r.dice.map(d => `<span class="v20-roll-die${d === 1 ? ' is-one' : d >= diff ? ' is-success' : ''}${d === 10 ? ' is-ten' : ''}">${d}</span>`).join('')
    : '<span class="v20-roll-die-empty">' + t('v20.rollPoolZero') + '</span>';
  document.getElementById('v20-roll-result').innerHTML = `<div class="v20-roll-dice">${diceHtml}</div><div class="v20-roll-verdict ${verdictClass}">${escHtml(resultText)}</div>`;
  _v20RollLog.unshift({ label, text: t('v20.rollLogText', { result: resultText, diff, pool }), successes: r.successes, botch: r.botch });
  _v20RollLog = _v20RollLog.slice(0, 6);
  _v20RenderRollLog();
}

function _v20CloseRollModal() { document.getElementById('v20-roll-modal-backdrop')?.classList.remove('open'); }

function _v20OpenRollModal(seed) {
  let modal = document.getElementById('v20-roll-modal-backdrop');
  const { attrOpts, abilOpts } = _v20RollOptionsHtml();
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'v20-roll-modal-backdrop';
    modal.className = 'v20-disc-modal-backdrop';
    modal.innerHTML = `<div class="v20-disc-modal v20-roll-modal">
      <button type="button" class="v20-disc-modal-close" id="v20-roll-modal-close" aria-label="${t('v20.rollCloseAria')}">✕</button>
      <h3>${t('v20.rollTitle')}</h3>
      <div class="v20-roll-row">
        <label class="v20-roll-field">${t('v20.rollAttr')}<select id="v20-roll-attr">${attrOpts}</select></label>
        <label class="v20-roll-field">${t('v20.rollAbil')}<select id="v20-roll-abil">${abilOpts}</select></label>
      </div>
      <div class="v20-roll-row">
        <label class="v20-roll-field v20-roll-field-sm">${t('v20.rollBonus')}<input type="number" id="v20-roll-bonus" value="0" class="v20-mini-input"></label>
        <label class="v20-roll-field v20-roll-field-sm">${t('v20.rollDiff')}<input type="number" id="v20-roll-diff" value="6" class="v20-mini-input"></label>
        <label class="v20-roll-spec"><input type="checkbox" id="v20-roll-spec"> ${t('v20.rollSpec')}</label>
      </div>
      <div class="v20-roll-pool-info" id="v20-roll-pool-info"></div>
      <button type="button" class="cdet-sheet-btn primary v20-roll-go" id="v20-roll-go">${t('v20.rollGo')}</button>
      <div class="v20-roll-result" id="v20-roll-result"></div>
      <div class="v20-roll-log" id="v20-roll-log"></div>
    </div>`;
    document.body.appendChild(modal);
    bindBackdropDblClickClose(modal, _v20CloseRollModal);
    modal.querySelector('#v20-roll-modal-close').addEventListener('click', _v20CloseRollModal);
    modal.querySelector('#v20-roll-go').addEventListener('click', _v20DoRoll);
    modal.querySelectorAll('#v20-roll-attr, #v20-roll-abil, #v20-roll-bonus').forEach(el => el.addEventListener('input', _v20UpdateRollPoolInfo));
    document.addEventListener('keydown', e => { if (e.key === 'Escape') _v20CloseRollModal(); });
  } else {
    modal.querySelector('#v20-roll-attr').innerHTML = attrOpts;
    modal.querySelector('#v20-roll-abil').innerHTML = abilOpts;
  }
  modal.querySelector('#v20-roll-attr').value = seed?.attr || '';
  modal.querySelector('#v20-roll-abil').value = seed?.abil || '';
  document.getElementById('v20-roll-result').innerHTML = '';
  modal.classList.add('open');
  _v20UpdateRollPoolInfo();
  _v20RenderRollLog();
}

// Shared "list ⇄ detail" click delegation for the 4 near-identical library
// pickers below (disciplines modal + lib tab, psychics modal + lib tab,
// merits/flaws lib tabs) — see doc/audit/2026-07-09-project-improvement-plan.md,
// P1.6. Only the event-wiring is unified here; each library keeps its own
// cache shape and HTML builders (disciplines/psychics = flat array keyed by
// slug, merits/flaws = keyed by category) since those are genuinely
// different data models, not copy-paste duplication worth forcing together.
function _bindLibraryClicks(container, { itemAttr, backAttr, onItem, onBack }) {
  if (!container) return;
  container.addEventListener('click', e => {
    const back = e.target.closest(`[${backAttr}]`); if (back) { onBack(); return; }
    const item = e.target.closest(`[${itemAttr}]`); if (item) { onItem(item.dataset); return; }
  });
}

// ── Discipline reference library (Фаза 3) ──────────────────────────────────
// Источник истины — system/library/disciplines/*.md (сервер парсит → /api/library/disciplines).
let _disciplinesCache = null;
async function ensureDisciplines() {
  if (_disciplinesCache) return _disciplinesCache;
  try {
    const data = await fetch('/api/library/disciplines').then(r => r.json());
    _disciplinesCache = Array.isArray(data) ? data : [];
  } catch { _disciplinesCache = []; }
  return _disciplinesCache;
}
function _discBySlug(slug) { return (_disciplinesCache || []).find(d => d.slug === slug) || null; }

let _combosCache = null;
async function ensureCombos() {
  if (_combosCache) return _combosCache;
  try {
    const data = await fetch('/api/library/combo-disciplines').then(r => r.json());
    _combosCache = Array.isArray(data) ? data : [];
  } catch { _combosCache = []; }
  return _combosCache;
}
function _comboBySlug(slug) { return (_combosCache || []).find(c => c.slug === slug) || null; }

// Уровень способности → N красно-золотых точек (1…10).
function _libLevelDots(n) {
  const v = Math.max(1, Math.min(10, parseInt(n, 10) || 1));
  return `<span class="lib-dots" title="${t('v20.level', { n: v })}" aria-label="${t('v20.level', { n: v })}">${'<span class="lib-dot"></span>'.repeat(v)}</span>`;
}

function _libPowerHtml(p) {
  return `<div class="lib-power">
    <div class="lib-power-head">${_libLevelDots(p.level)}<span class="lib-power-name">${escHtml(p.name)}</span></div>
    ${p.literary ? `<div class="lib-power-sec"><div class="lib-power-label">${t('v20.literaryDesc')}</div><p class="lib-power-text">${escHtml(p.literary)}</p></div>` : ''}
    ${p.system ? `<div class="lib-power-sec"><div class="lib-power-label">${t('v20.system')}</div><p class="lib-power-text lib-power-sys">${escHtml(p.system)}</p></div>` : ''}
  </div>`;
}

// «Алхимия (Alchemy)» → «Алхимия»: на карточках английское имя в скобках не
// показываем (в заголовках модалок-деталей остаётся полное имя из данных).
function _libStripEn(name) {
  const s = String(name || '');
  const stripped = s.replace(/\s*\([^)]*\)\s*$/, '').trim();
  return stripped || s;
}

// «общая (Малкавиан, Тореадор, Тремер)» → «Малкавиан, Тореадор, Тремер»:
// служебную пометку «общая» со скобками в подписи не показываем. Осмысленные
// скобки без этого префикса («Ассамиты (визири)») остаются как есть.
function _libCleanClans(clans) {
  const s = String(clans || '').trim();
  const m = s.match(/^общая\s*\(([^)]*)\)\s*$/i);
  return m ? m[1].trim() : s;
}
// Карточка дисциплины и подсказка пикера: полный список кланов (у Стойкости их 18) раздувал
// строку без ограничения высоты — первые n имён + «и ещё N»; полный список — в модалке записи.
function _libClansShort(clans, n = 3) {
  const parts = _libCleanClans(clans).split(',').map(s => s.trim()).filter(Boolean);
  return parts.length <= n ? parts.join(', ') : `${parts.slice(0, n).join(', ')} ${t('lib.clansMore', { n: parts.length - n })}`;
}

function _libDisciplineDetailHtml(d) {
  if (!d) return '<div class="v20-disc-empty">' + t('v20.discEmpty') + '</div>';
  let body;
  if (d.noLevels && d.paths?.length) {
    // Path-based школы (Тауматургия/Некромантия/колдовские): в общем справочнике
    // Пути не перечисляем — только общее описание; полный разбор Путей живёт
    // на отдельной подвкладке библиотеки.
    body = `${d.note ? `<div class="v20-disc-note">${escHtml(d.note)}</div>` : ''}` +
      `<p class="lib-power-text">${t('v20.pathsCount', { n: d.paths.length })}</p>`;
  } else {
    body = `${d.note ? `<div class="v20-disc-note">${escHtml(d.note)}</div>` : ''}${(d.levels || []).map(_libPowerHtml).join('')}`;
  }
  return `<div class="v20-disc-detail-head"><h3>${escHtml(d.name)}</h3><span class="v20-disc-clans">${escHtml(_libCleanClans(d.clans))}</span></div>${body}`;
}
function _libDisciplineListHtml() {
  return `<div class="v20-disc-list">${(_disciplinesCache || []).map(d =>
    `<button type="button" class="v20-disc-list-item" data-disc-slug="${escAttr(d.slug)}"><span>${escHtml(d.name)}</span><span class="v20-disc-list-clans">${escHtml(_libCleanClans(d.clans))}</span></button>`).join('')}</div>`;
}

// Библиотека → вкладка «Дисциплины»: карточки (как у персонажей), а не список —
// клик открывает ту же модалку, что и ссылка на дисциплину в листе персонажа
// (см. _v20OpenDisciplineModal), а не подменяет содержимое страницы.
// Правка/удаление авторских записей — из шапки открытой детейл-модалки (K1,
// 2026-08-04), не отдельными иконками на карточке — карточка снова просто
// одна кнопка, без .lib-card-wrap/.lib-card-actions (были нужны только чтобы
// вложить вторую кнопку рядом с кликабельной карточкой).
function _libDisciplineCardsHtml() {
  return `<div class="lib-cards">${(_disciplinesCache || []).map(d => {
    const art = d.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/disciplines/${escAttr(d.slug)}.png" alt="">`
      : '';
    const badge = d.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
    const inner = `<div class="lib-card-name">${escHtml(_libStripEn(d.name))}</div><div class="lib-card-meta">${escHtml(_libClansShort(d.clans))}</div>${badge}`;
    return `<button type="button" class="lib-card${d.hasArt ? ' has-art' : ''}" data-search-name="${escAttr(d.name)}" data-disc-slug="${escAttr(d.slug)}">
      ${art}${d.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

// Колдовская вкладка (group != all/combo): карточки-Пути всех дисциплин этой
// группы. Клик по Пути открывает path-detail в общей модалке.
function _libSorceryPathsHtml(group) {
  const discs = (_disciplinesCache || []).filter(d => d.group === group);
  const cards = discs.flatMap(d => (d.paths || []).map(p => {
    const art = p.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/paths/${escAttr(p.artSlug)}.png" alt="">`
      : '';
    const inner = `<div class="lib-card-name">${escHtml(_libStripEn(p.name))}</div>`;
    return `<div class="lib-card-wrap">
      <button type="button" class="lib-card${p.hasArt ? ' has-art' : ''}" data-search-name="${escAttr(p.name)}" data-disc-path="${escAttr(d.slug)}" data-path-name="${escAttr(p.name)}">
        ${art}${p.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
      </button>
    </div>`;
  }));
  if (!cards.length) return '<div class="v20-disc-empty">' + t('v20.pathsEmpty') + '</div>';
  return `<div class="lib-cards">${cards.join('')}</div>`;
}

// Вкладка «Комбо Дисциплины»: карточки комбо (имя + предпосылки). Клик → detail.
function _libComboCardsHtml() {
  const list = _combosCache || [];
  if (!list.length) return '<div class="v20-disc-empty">' + t('v20.comboEmpty') + '</div>';
  return `<div class="lib-cards">${list.map(c => {
    const art = c.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/combo/${escAttr(c.slug)}.png" alt="">`
      : '';
    const inner = `<div class="lib-card-name">${escHtml(_libStripEn(c.name))}</div><div class="lib-card-meta">${escHtml(c.prereq || '')}</div>`;
    return `<div class="lib-card-wrap">
      <button type="button" class="lib-card${c.hasArt ? ' has-art' : ''}" data-search-name="${escAttr(c.name)}" data-combo-slug="${escAttr(c.slug)}">
        ${art}${c.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
      </button>
    </div>`;
  }).join('')}</div>`;
}

// Имя дисциплины из листа («Прорицание», «Auspex», «Прорицание (Auspex)») → slug.
function v20DisciplineKey(name) {
  const norm = String(name || '').toLowerCase().replace(/\(.*?\)/g, '').trim();
  if (!norm) return null;
  for (const d of (_disciplinesCache || [])) {
    const ru = d.name.toLowerCase().replace(/\(.*?\)/g, '').trim();
    if (ru === norm || norm.startsWith(ru) || ru.startsWith(norm)) return d.slug;
  }
  return null;
}
function v20DisciplineInfo(name) { const slug = v20DisciplineKey(name); return slug ? _discBySlug(slug) : null; }

function _v20RenderDisciplineLibrary() {
  const body = document.getElementById('v20-disc-modal-body');
  if (!body) return;
  body.innerHTML = `<h3>${t('v20.discLibTitle')}</h3>${_libDisciplineListHtml()}`;
}
function _v20RenderDisciplineDetail(slug) {
  const d = _discBySlug(slug);
  const html = `<button type="button" class="v20-disc-back" data-disc-back>${t('v20.libBack')}</button>${_libDisciplineDetailHtml(d)}`;
  _v20SetLibDetailBody(html, d ? { kind: 'disciplines', slug, category: null, custom: !!d.custom } : null);
}

// Path-detail: одна колонка Пути (Некромантия/Тауматургия/колдовские) в общей модалке.
// У Путей нет собственного CRUD (это часть дисциплины, не отдельная запись) — view=null.
function _v20RenderDisciplinePathDetail(discSlug, pathName) {
  const body = document.getElementById('v20-disc-modal-body');
  if (!body) return;
  const d = _discBySlug(discSlug);
  const p = d && (d.paths || []).find(x => x.name === pathName);
  if (!p) { _v20SetLibDetailBody('<div class="v20-disc-empty">' + t('v20.pathEmpty') + '</div>', null); return; }
  const html = `<div class="v20-disc-detail-head"><h3>${escHtml(p.name)}</h3>` +
    `<span class="v20-disc-clans">${escHtml(d.name)}</span></div>` +
    `${p.note ? `<div class="v20-disc-note">${escHtml(p.note)}</div>` : ''}` +
    `${(p.levels || []).map(_libPowerHtml).join('')}`;
  _v20SetLibDetailBody(html, null);
}
async function _v20OpenDisciplinePathModal(discSlug, pathName) {
  _v20OpenLibModalShell();
  await ensureDisciplines();
  _v20RenderDisciplinePathDetail(discSlug, pathName);
}

// Combo-detail: имя, предпосылки, описание, механика.
// Комбо-дисциплины не имеют своего CRUD (JSON без custom-механики) — view=null.
function _v20RenderComboDetail(slug) {
  const c = _comboBySlug(slug);
  if (!c) { _v20SetLibDetailBody('<div class="v20-disc-empty">' + t('v20.comboEmptyDetail') + '</div>', null); return; }
  const html = `<div class="v20-disc-detail-head"><h3>${escHtml(c.name)}</h3>` +
    `<span class="v20-disc-clans">${escHtml(c.clans || '')}</span></div>` +
    `<div class="v20-disc-note">${t('v20.requires', { value: escHtml(c.prereq || '—') })}</div>` +
    `${c.literary ? `<div class="lib-power-sec"><div class="lib-power-label">${t('v20.literaryDesc')}</div><p class="lib-power-text">${escHtml(c.literary)}</p></div>` : ''}` +
    `${c.system ? `<div class="lib-power-sec"><div class="lib-power-label">${t('v20.system')}</div><p class="lib-power-text lib-power-sys">${escHtml(c.system)}</p></div>` : ''}`;
  _v20SetLibDetailBody(html, null);
}
async function _v20OpenComboModal(slug) {
  _v20OpenLibModalShell();
  await ensureCombos();
  _v20RenderComboDetail(slug);
}
// ── K1 (2026-08-04): просмотр/правка/удаление одной записи в общей модалке ──
// _v20CurrentLibView — что сейчас показано (top-level запись, не Path/Combo-
// детейл — у тех своего CRUD нет, view остаётся null). Устанавливается
// централизованно через _v20SetLibDetailBody, не в каждом рендерере отдельно.
let _v20CurrentLibView = null; // { kind, slug, category, custom } | null
let _v20LibEditMode = false;
let _v20LibEditDirty = false;

// custom — какой набор кнопок рисовать (2026-08-08: у канона теперь тоже есть шапка — форк +
// загрузка арта, не пустая, как раньше). «Изображение» — второстепенное действие относительно
// Правки/Форка (дизайн-ревью п.5), визуально приглушена классом cdet-secondary-btn, идёт
// последней в обеих ветках.
function _v20DetailActionsHtml(custom) {
  // 🧬 — не 📋 (дизайн-ревью п.1): 📋 читается как «скопировать в буфер», конфликтует с
  // реальным действием (открывает форму с предзаполненными полями, не копирует текст).
  const artBtn = `<button type="button" class="cdet-edit-btn cdet-secondary-btn" id="v20-disc-art-btn" aria-expanded="false" aria-controls="v20-library-art-panel">${t('v20.artBtn')}</button>`;
  if (!custom) {
    return `<div class="v20-disc-detail-actions">
      <button type="button" class="cdet-edit-btn" id="v20-disc-fork-btn">${t('v20.forkCopy')}</button>
      ${artBtn}
    </div>`;
  }
  return `<div class="v20-disc-detail-actions">
    <button type="button" class="cdet-edit-btn" id="v20-disc-edit-btn">${t('v20.editBtn')}</button>
    <button type="button" class="cdet-delete-btn" id="v20-disc-delete-btn" title="${t('v20.deleteBtn')}">🗑</button>
    ${artBtn}
  </div>`;
}

// Общая точка входа для всех «просмотр записи» рендереров (дисциплина/
// психика/merit/flaw/background/клан/секта/«Смертные») — устанавливает body.innerHTML,
// запоминает текущий view и дорисовывает действия в шапку (.v20-disc-detail-head, если она
// есть в разметке детейла) — набор кнопок зависит от custom (см. _v20DetailActionsHtml).
// view = null — для Path/Combo-детейлов (нет CRUD, кнопки не нужны).
function _v20SetLibDetailBody(html, view) {
  const body = document.getElementById('v20-disc-modal-body');
  if (!body) return;
  body.innerHTML = html;
  _v20CurrentLibView = view;
  _v20LibEditMode = false;
  _v20LibEditDirty = false;
  if (view) {
    const head = body.querySelector('.v20-disc-detail-head');
    if (head) head.insertAdjacentHTML('beforeend', _v20DetailActionsHtml(!!view.custom));
    const key = escAttr(view.kind + ':' + view.slug);
    const artUrl = '/library-img/' + encodeURIComponent(view.kind) + '/' + encodeURIComponent(view.slug) + '.png';
    head?.insertAdjacentHTML('afterend', `
      <section class="v20-library-art" id="v20-library-art-panel" hidden>
      <img class="v20-library-art-image" data-library-detail-art data-src="${artUrl}" alt="" hidden>
      <p data-library-art-empty>${escHtml(t('v20.artEmpty'))}</p>
      <button type="button" class="cdet-edit-btn cdet-secondary-btn" data-comfy-gen="library" data-comfy-slug="${key}">${t('comfy.start')}</button>
      <button type="button" class="cdet-edit-btn cdet-secondary-btn" data-library-art-upload>${escHtml(t('v20.artUpload'))}</button>
      <div class="comfy-box" data-comfy-kind="library" data-comfy-slug="${key}"></div>
      <div data-library-scene></div>
      </section>`);
    const art = body.querySelector('[data-library-detail-art]');
    if (art) {
      const showArt = () => {
        art.hidden = false;
        const empty = body.querySelector('[data-library-art-empty]');
        if (empty) empty.hidden = true;
      };
      art.addEventListener('load', showArt, { once: true });
    }
  }
}

async function _v20LoadLibArtControls(body, view) {
  const access = await fetch('/api/access').then(r => r.json()).catch(() => null);
  if (_v20CurrentLibView !== view) return;
  if (access?.readOnly) return;
  const panel = body.querySelector('[data-library-scene]');
  const entry = encodeURIComponent(view.kind) + '/' + encodeURIComponent(view.slug);
  const endpoint = '/api/comfyui/library-scene/' + entry;
  const data = await fetch(endpoint).then(r => r.json()).catch(() => null);
  if (!panel?.isConnected || _v20CurrentLibView !== view || !data?.ok) return;
  if (data.custom) {
    panel.innerHTML = `
      <label>${escHtml(t('v20.artScene'))}
        <input type="text" maxlength="500" value="${escAttr(data.scene)}">
      </label>
      <button type="button" data-art-save>${escHtml(t('v20.saveBtn'))}</button>
      <button type="button" data-art-compose>${escHtml(t('v20.artCompose'))}</button>`;
    const input = panel.querySelector('input');
    for (const button of panel.querySelectorAll('button')) {
      button.addEventListener('click', async () => {
        const buttons = panel.querySelectorAll('button');
        buttons.forEach(control => { control.disabled = true; });
        try {
          const result = await fetch(endpoint, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scene: input.value, compose: button.hasAttribute('data-art-compose') }),
          }).then(response => response.json());
          if (!result.ok) throw new Error(result.error || t('comfy.genError'));
          input.value = result.scene;
        } catch (error) {
          showToast(error.message, 'error');
        } finally {
          buttons.forEach(control => { control.disabled = false; });
        }
      });
    }
  }
  if (data.hasUserArt) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = t('v20.artRemove');
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        const result = await fetch('/api/library/' + entry + '/image', { method: 'DELETE' });
        if (!result.ok) throw new Error(t('comfy.genError'));
        await _LIB_KIND_CONFIG[view.kind]?.reload(view.category);
        if (_v20CurrentLibView === view) _v20ReopenLibDetail(view.kind, view.slug, view.category);
      } catch (error) {
        showToast(error.message, 'error');
        remove.disabled = false;
      }
    });
    panel.append(remove);
  }
}

async function _v20EnterLibEdit() {
  const v = _v20CurrentLibView;
  if (!v || !v.custom) return;
  const rec = _libFindRecord(v.kind, v.slug, v.category);
  if (!rec) return;
  const body = document.getElementById('v20-disc-modal-body');
  if (!body) return;
  _v20LibEditMode = true;
  _v20LibEditDirty = false;
  // custom всегда true здесь — функция уже вышла выше, если !v.custom (см. guard в начале).
  body.innerHTML = `
    <div class="v20-disc-edit-topbar">${_v20DetailActionsHtml(true)}</div>
    <div id="v20-disc-edit-fields"></div>
    <div id="v20-disc-edit-error" class="chr-form-error" style="display:none"></div>`;
  body.querySelector('#v20-disc-edit-btn').textContent = t('v20.saveBtn');
  body.querySelector('#v20-disc-edit-btn').classList.add('active');
  const artBtn = body.querySelector('#v20-disc-art-btn');
  artBtn.textContent = t('v20.artUpload');
  artBtn.removeAttribute('aria-expanded');
  artBtn.removeAttribute('aria-controls');
  const fieldsBox = document.getElementById('v20-disc-edit-fields');
  await _libRenderForm(fieldsBox, v.kind, rec);
  fieldsBox.addEventListener('input', () => { _v20LibEditDirty = true; });
  fieldsBox.addEventListener('change', () => { _v20LibEditDirty = true; });
}

// Возвращает true при успехе (модалка возвращается в просмотр со свежими
// данными), false при ошибке (форма остаётся в режиме правки, ввод не теряется).
async function _v20SaveLibEdit() {
  const v = _v20CurrentLibView;
  if (!v) return false;
  const cfg = _LIB_KIND_CONFIG[v.kind];
  const fieldsBox = document.getElementById('v20-disc-edit-fields');
  const errEl = document.getElementById('v20-disc-edit-error');
  if (!fieldsBox || !cfg) return false;
  const body = _libCollectForm(fieldsBox, v.kind);
  if (!body.name) { errEl.textContent = t('v20.nameRequired'); errEl.style.display = ''; return false; }

  const isJsonTrack = !!cfg.categories && v.kind !== 'rituals';
  // Ритуалы — исключение: categories у конфига есть (варианты традиции для
  // селекта формы), но API плоский (/api/library/rituals/:slug, без категории
  // в пути — см. routes/library.js), как у disciplines/psychics.
  const url = isJsonTrack
    ? `/api/library/${v.kind}/${encodeURIComponent(v.category)}/${encodeURIComponent(v.slug)}`
    : `/api/library/${v.kind}/${encodeURIComponent(v.slug)}`;

  const btn = document.getElementById('v20-disc-edit-btn');
  if (btn) btn.disabled = true;
  try {
    const r = await fetch(url, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then(x => x.json());
    if (!r.ok) { errEl.textContent = r.error || t('v20.saveError'); errEl.style.display = ''; return false; }
    await cfg.reload(v.category);
    _v20ReopenLibDetail(v.kind, v.slug, v.category);
    return true;
  } catch (e) {
    errEl.textContent = e.message; errEl.style.display = '';
    return false;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Перерисовывает detail в режиме просмотра со свежими данными — общая точка
// после сохранения, не 7 разных if-веток в вызывающем коде.
function _v20ReopenLibDetail(kind, slug, category) {
  if (kind === 'disciplines') _v20RenderDisciplineDetail(slug);
  else if (kind === 'psychics') _v20RenderPsychicDetail(slug);
  else if (kind === 'merits') _v20RenderMeritDetail(slug, category);
  else if (kind === 'archetypes') _v20RenderArchetypeDetail(slug);
  else if (kind === 'specializations') _v20RenderSpecializationDetail(slug);
  else if (kind === 'flaws') _v20RenderFlawDetail(slug, category);
  else if (kind === 'backgrounds') _v20RenderBackgroundDetail(slug, category);
  else if (kind === 'clans') _v20RenderClanDetail(slug);
  else if (kind === 'sects') _v20RenderSectDetail(slug);
  else if (kind === 'titles') _v20RenderTitleDetail(slug);
  else if (kind === 'rituals') _v20RenderRitualDetail(slug);
  else if (kind === 'ghouls') _v20RenderGhoulDetail('ghouls', slug);
  else if (kind === 'revenant-families') _v20RenderGhoulDetail('revenants', slug);
  else if (kind === 'sabbat-rites') _v20RenderSabRiteDetail(slug);
  else if (kind === 'vampire-paths') _v20RenderPathDetail(slug);
  else if (kind.startsWith('mortal-')) _v20RenderMortDetail(kind.slice('mortal-'.length), slug);
  else if (typeof _linIsKind === 'function' && _linIsKind(kind)) _linRenderDetail(kind, slug);
}

async function _v20DeleteCurrentLibRecord() {
  const v = _v20CurrentLibView;
  if (!v || !v.custom) return;
  const cfg = _LIB_KIND_CONFIG[v.kind];
  const rec = _libFindRecord(v.kind, v.slug, v.category);
  const ok = await showConfirm(t('v20.deleteRecordConfirm', { name: rec?.name || v.slug }), { danger: true, confirmText: t('v20.deleteBtn') });
  if (!ok) return;
  const isJsonTrack = !!cfg.categories && v.kind !== 'rituals';
  // Ритуалы — исключение: categories у конфига есть (варианты традиции для
  // селекта формы), но API плоский (/api/library/rituals/:slug, без категории
  // в пути — см. routes/library.js), как у disciplines/psychics.
  const url = isJsonTrack
    ? `/api/library/${v.kind}/${encodeURIComponent(v.category)}/${encodeURIComponent(v.slug)}`
    : `/api/library/${v.kind}/${encodeURIComponent(v.slug)}`;
  const r = await fetch(url, { method: 'DELETE' }).then(x => x.json()).catch(e => ({ error: e.message }));
  if (!r.ok) { showToast(r.error || t('v20.deleteFailed'), 'error'); return; }
  _v20LibEditMode = false; _v20LibEditDirty = false;
  await cfg.reload(v.category);
  _v20CloseDisciplineModal();
}

// Форк канона (2026-08-08) — открывает уже существующую форму создания
// (library-authoring.js), предзаполненную текущей канонической записью. Сохранение идёт по
// уже существующему POST — независимая новая авторская запись, канон не трогается (Вариант C,
// 2026-08-08-library-canonical-edit-analysis.md §3).
function _v20ForkCurrentLibRecord() {
  const v = _v20CurrentLibView;
  if (!v || v.custom) return; // форк — только у канона; у авторских уже есть «Редактировать»
  const rec = _libFindRecord(v.kind, v.slug, v.category);
  if (!rec) return;
  _libOpenCreateModal(v.kind, v.category, rec);
}

// Загрузка/замена изображения записи (2026-08-08) — доступна и канону, и авторским записям
// (Часть I §3.4 анализа: тот же риск отката на update.bat, что и у правки текста, но мягче
// по цене — арт не авторский текст).
function _v20UploadCurrentLibArt() {
  const v = _v20CurrentLibView;
  if (!v) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  // Приаттачен скрытым в DOM (а не detached): иначе Selenium не может
  // передать файл в input (нативный диалог), и заливка арта нетестируема в UI.
  input.style.display = 'none';
  input.id = 'v20-lib-art-input';
  document.body.appendChild(input);
  input.addEventListener('change', async () => {
    try {
      const file = input.files[0];
      if (!file) return;
      const png64 = await _libImageToPngBase64(file);
      const r = await fetch(`/api/library/${v.kind}/${encodeURIComponent(v.slug)}/image`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base64: png64 }),
      }).then(x => x.json());
      if (!r.ok) { showToast(r.error || t('v20.errUploadImage'), 'error'); return; }
      const cfg = _LIB_KIND_CONFIG[v.kind];
      await cfg.reload(v.category);
      _v20ReopenLibDetail(v.kind, v.slug, v.category);
      showToast(t('v20.imageUpdated'), 'success');
    } catch (e) { showToast(e.message, 'error'); }
    finally { input.remove(); }
  });
  input.click();
}

// Конвертация в PNG через <canvas> — стандартный API, без новых зависимостей (вся читающая
// сторона библиотеки жёстко предполагает .png). Возвращает чистый base64 (без
// "data:image/png;base64," префикса — сервер ждёт голый base64, тот же контракт, что
// upload-image персонажа).
function _libImageToPngBase64(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      canvas.getContext('2d').drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      const dataUrl = canvas.toDataURL('image/png');
      resolve(dataUrl.slice(dataUrl.indexOf(',') + 1));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(t('v20.errReadingImage'))); };
    img.src = url;
  });
}

async function _v20CloseDisciplineModal() {
  const m = document.getElementById('v20-disc-modal-backdrop');
  if (!m || !m.classList.contains('open')) return;
  if (_v20LibEditMode && _v20LibEditDirty) {
    const save = await showConfirm(t('v20.unsavedChanges'),
      { confirmText: t('v20.save'), cancelText: t('v20.dontSave') });
    if (save) {
      const ok = await _v20SaveLibEdit();
      if (!ok) return; // ошибка сохранения — не закрывать, дать поправить
    }
  }
  _v20LibEditMode = false; _v20LibEditDirty = false; _v20CurrentLibView = null;
  m.classList.remove('open');
  // Возврат фокуса инициатору открытия (см. _v20OpenLibModalShell).
  if (_v20LibModalOpener && document.contains(_v20LibModalOpener)) _v20LibModalOpener.focus();
  _v20LibModalOpener = null;
}

// Открытие оболочки модалки: запоминаем инициатора и переносим фокус на ✕,
// чтобы клавиатура/скринридер сразу оказались внутри диалога; при закрытии
// фокус возвращается туда, откуда модалку открыли.
let _v20LibModalOpener = null;
function _v20OpenLibModalShell() {
  const modal = _v20EnsureLibModal();
  if (!modal.classList.contains('open')) _v20LibModalOpener = document.activeElement;
  modal.classList.add('open');
  requestAnimationFrame(() => modal.querySelector('#v20-disc-modal-close')?.focus());
  return modal;
}

// Single shared modal shell for all 4 library sections (disciplines/psychics/
// merits/flaws) — created once, on whichever section is opened first. All
// four click-delegate types are wired here (not per-section) so opening one
// section before another never leaves a type's clicks unhandled inside the
// modal (a real bug this fixed: the discipline-only and psychic-only openers
// used to each attach their own partial delegate on first creation only).
function _v20EnsureLibModal() {
  let modal = document.getElementById('v20-disc-modal-backdrop');
  if (modal) return modal;
  modal = document.createElement('div');
  modal.id = 'v20-disc-modal-backdrop';
  modal.className = 'v20-disc-modal-backdrop';
  modal.innerHTML = `<div class="v20-disc-modal" role="dialog" aria-modal="true" aria-label="${t('v20.libModalAria')}">
    <button type="button" class="v20-disc-modal-close" id="v20-disc-modal-close" aria-label="${t('v20.libModalCloseAria')}">✕</button>
    <div id="v20-disc-modal-body"></div>
  </div>`;
  document.body.appendChild(modal);
  bindBackdropDblClickClose(modal, _v20CloseDisciplineModal);
  modal.querySelector('#v20-disc-modal-close').addEventListener('click', _v20CloseDisciplineModal);
  modal.addEventListener('click', e => {
    // data-modal-close: merits/flaws detail has no in-modal list to return to
    // (only disciplines/psychics do, since those are also opened by name from
    // a character sheet reference) — its "back" just closes the modal.
    const close = e.target.closest('[data-modal-close]'); if (close) { _v20CloseDisciplineModal(); return; }
    const back = e.target.closest('[data-disc-back]'); if (back) { _v20RenderDisciplineLibrary(); return; }
    const item = e.target.closest('[data-disc-slug]'); if (item) { _v20RenderDisciplineDetail(item.dataset.discSlug); return; }
    const pback = e.target.closest('[data-psy-back]'); if (pback) { _v20RenderPsychicLibrary(); return; }
    const pitem = e.target.closest('[data-psy-slug]'); if (pitem) { _v20RenderPsychicDetail(pitem.dataset.psySlug); return; }
    // K1 — шапка детейла: Редактировать/Сохранить (один переключатель) и Удалить.
    const editBtn = e.target.closest('#v20-disc-edit-btn');
    if (editBtn) { if (_v20LibEditMode) _v20SaveLibEdit(); else _v20EnterLibEdit(); return; }
    const delBtn = e.target.closest('#v20-disc-delete-btn');
    if (delBtn) { _v20DeleteCurrentLibRecord(); return; }
    const forkBtn = e.target.closest('#v20-disc-fork-btn');
    if (forkBtn) { _v20ForkCurrentLibRecord(); return; }
    const artBtn = e.target.closest('#v20-disc-art-btn');
    if (artBtn) {
      const panel = document.getElementById('v20-library-art-panel');
      if (!panel) { _v20UploadCurrentLibArt(); return; }
      panel.hidden = !panel.hidden;
      artBtn.setAttribute('aria-expanded', String(!panel.hidden));
      const art = panel.querySelector('[data-library-detail-art]');
      if (!panel.hidden && !art.hasAttribute('src')) {
        art.src = art.dataset.src;
        _v20LoadLibArtControls(panel.parentElement, _v20CurrentLibView);
      }
      return;
    }
    if (e.target.closest('[data-library-art-upload]')) _v20UploadCurrentLibArt();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    // Форк (2026-08-08): пока форма создания открыта поверх, Escape закрывает её —
    // не пропускаем событие в закрытие детейл-модалки библиотеки под ней.
    if (document.getElementById('lib-edit-modal')?.classList.contains('open')) return;
    _v20CloseDisciplineModal();
  });
  // Лёгкая ловушка фокуса: Tab циклится внутри открытой модалки.
  modal.addEventListener('keydown', e => {
    if (e.key !== 'Tab' || !modal.classList.contains('open')) return;
    const foci = [...modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
      .filter(el => !el.closest('[hidden]'));
    if (!foci.length) return;
    const first = foci[0], last = foci[foci.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  return modal;
}

async function _v20OpenDisciplineModal(name, preresolvedSlug) {
  _v20OpenLibModalShell();
  const body = document.getElementById('v20-disc-modal-body');
  if (body) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.libLoading')}</div>`;
  await ensureDisciplines();
  const slug = preresolvedSlug || (name ? v20DisciplineKey(name) : null);
  if (slug) _v20RenderDisciplineDetail(slug);
  else _v20RenderDisciplineLibrary();
}

// ── Library page → «Дисциплины» tab: cards (as characters), detail opens in
// the shared modal (_v20OpenDisciplineModal) instead of replacing the page ──
let _libDiscGroup = 'all';
function _libRenderDisciplineGroup() {
  const body = document.getElementById('lib-disciplines-body');
  if (!body) return;
  const g = _libDiscGroup;
  if (g === 'all')        body.innerHTML = _libDisciplineCardsHtml();
  else if (g === 'combo') body.innerHTML = _libComboCardsHtml();
  else                    body.innerHTML = _libSorceryPathsHtml(g);
}
async function loadLibrary(group) {
  if (group) _libDiscGroup = group;
  const body = document.getElementById('lib-disciplines-body');
  if (body) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;
  await ensureDisciplines();
  if (_libDiscGroup === 'combo') await ensureCombos();
  _libRenderDisciplineGroup();
}
document.getElementById('lib-disciplines-body')?.addEventListener('click', e => {
  const path = e.target.closest('[data-disc-path]');
  if (path) { _v20OpenDisciplinePathModal(path.dataset.discPath, path.dataset.pathName); return; }
  const combo = e.target.closest('[data-combo-slug]');
  if (combo) { _v20OpenComboModal(combo.dataset.comboSlug); return; }
  const card = e.target.closest('[data-disc-slug]');
  if (card) _v20OpenDisciplineModal(null, card.dataset.discSlug);
});

// ── Psychic powers reference library (зеркало справочника дисциплин выше) ──────
// Источник истины — system/library/psychics/*.md (сервер парсит → /api/library/psychics).
let _psychicsCache = null;
async function ensurePsychics() {
  if (_psychicsCache) return _psychicsCache;
  try {
    const data = await fetch('/api/library/psychics').then(r => r.json());
    _psychicsCache = Array.isArray(data) ? data : [];
  } catch { _psychicsCache = []; }
  return _psychicsCache;
}
function _psyBySlug(slug) { return (_psychicsCache || []).find(p => p.slug === slug) || null; }

function _libPsyDetailHtml(p) {
  if (!p) return '<div class="v20-disc-empty">' + t('v20.psyEmpty') + '</div>';
  const body = `${p.note ? `<div class="v20-disc-note">${escHtml(p.note)}</div>` : ''}${(p.levels || []).map(_libPowerHtml).join('')}`;
  const meta = [p.category, p.roll ? `${t('v20.rollValue', { roll: p.roll })}` : ''].filter(Boolean).join(' · ');
  return `<div class="v20-disc-detail-head"><h3>${escHtml(p.name)}</h3><span class="v20-disc-clans">${escHtml(meta)}</span></div>${body}`;
}
function _libPsyListHtml() {
  return `<div class="v20-disc-list">${(_psychicsCache || []).map(p =>
    `<button type="button" class="v20-disc-list-item" data-psy-slug="${escAttr(p.slug)}"><span>${escHtml(p.name)}</span><span class="v20-disc-list-clans">${escHtml(p.category || '')}</span></button>`).join('')}</div>`;
}
// Библиотека → вкладка «Психика»: карточки (как у персонажей), детали — в той же
// общей модалке, что и дисциплины (см. _v20OpenPsychicModal ниже).
function _libPsychicCardsHtml() {
  return `<div class="lib-cards">${(_psychicsCache || []).map(p => {
    const art = p.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/psychics/${escAttr(p.slug)}.png" alt="">`
      : '';
    const badge = p.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
    const inner = `<div class="lib-card-name">${escHtml(_libStripEn(p.name))}</div><div class="lib-card-meta">${escHtml(p.category || '')}</div>${badge}`;
    return `<button type="button" class="lib-card${p.hasArt ? ' has-art' : ''}" data-search-name="${escAttr(p.name)}" data-psy-slug="${escAttr(p.slug)}">
      ${art}${p.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}
function _libRenderPsyList() {
  const body = document.getElementById('lib-psychics-body');
  if (body) body.innerHTML = _libPsychicCardsHtml();
}
async function loadPsychicsLibrary() {
  const body = document.getElementById('lib-psychics-body');
  if (body) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;
  await ensurePsychics();
  _libRenderPsyList();
}
document.getElementById('lib-psychics-body')?.addEventListener('click', e => {
  const card = e.target.closest('[data-psy-slug]');
  if (card) _v20OpenPsychicModal(null, card.dataset.psySlug);
});

// ── Библиотека: справочник достоинств (физические/умственные/социальные/сверхъестественные) ──
let _meritsCache = { physical: null, mental: null, social: null, supernatural: null };

function _libMeritDetailHtml(m) {
  if (!m) return '<div class="cdet-empty">' + t('v20.meritEmpty') + '</div>';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(m.name)}</h3></div><div class="merit-lib-detail"><div class="merit-lib-cost">${'●'.repeat(m.points)} ${t('v20.pts')}</div><div class="merit-lib-desc">${escHtml(m.description)}</div></div>`;
}

// Библиотека → вкладка «Достоинства»: карточки (как у персонажей), детали — в
// общей модалке (см. _v20EnsureLibModal). Категория идёт с карточки, т.к. кэш
// достоинств ключуется по категории, а не общим списком, как у дисциплин.
function _libMeritCardsHtml(category) {
  const merits = _meritsCache[category] || [];
  return `<div class="lib-cards">${merits.map(m => {
    const art = m.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/merits/${escAttr(m.slug)}.png" alt="">`
      : '';
    const inner = `<div class="lib-card-name">${escHtml(m.name)}</div>
      <div class="lib-card-points">${'<span class="lib-dot"></span>'.repeat(m.points)}</div>
      ${m.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : ''}`;
    return `<button type="button" class="lib-card${m.hasArt ? ' has-art' : ''}" data-merit-slug="${escAttr(m.slug)}" data-merit-category="${category}">
      ${art}${m.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

function _libRenderMeritList(category) {
  const body = document.getElementById('lib-merits-body');
  if (body) body.innerHTML = _libMeritCardsHtml(category);
}

function _v20RenderMeritDetail(slug, category) {
  const merit = (_meritsCache[category] || []).find(m => m.slug === slug);
  const html = `<button type="button" class="v20-disc-back" data-modal-close>${t('v20.libClose')}</button>${_libMeritDetailHtml(merit)}`;
  _v20SetLibDetailBody(html, merit ? { kind: 'merits', slug, category, custom: !!merit.custom } : null);
}

async function _v20OpenMeritModal(slug, category) {
  _v20OpenLibModalShell();
  _v20RenderMeritDetail(slug, category);
}

async function loadMeritsLibrary(category) {
  const body = document.getElementById('lib-merits-body');
  if (!body) return;

  body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;

  try {
    const merits = await fetch(`/api/library/merits/${category}`).then(r => r.json());
    _meritsCache[category] = Array.isArray(merits) ? merits : [];
    _libRenderMeritList(category);
  } catch (e) {
    body.innerHTML = `<div class="cdet-empty">${t('v20.loadError', { msg: escHtml(e.message) })}</div>`;
  }
}

document.getElementById('lib-merits-body')?.addEventListener('click', e => {
  const card = e.target.closest('[data-merit-slug]');
  if (card) _v20OpenMeritModal(card.dataset.meritSlug, card.dataset.meritCategory);
});

// ── Библиотека: справочник архетипов «Натура и Маска» (единый плоский список,
// категорий нет — зеркало достоинств выше без category) ──
// Список записей Библиотеки: ошибка HTTP или не-массив ({error}) — исключение, а не [].
// ensure*-кэши ниже при сбое возвращают [] БЕЗ кэширования: иначе один разовый 500
// навсегда (до перезагрузки) превращал кнопки 📚 листов в пустышки.
async function _v20FetchLibList(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = await r.json();
  if (!Array.isArray(data)) throw new Error(data?.error || 'bad response');
  return data;
}
let _archetypesCache = null;
async function ensureArchetypes() {
  if (_archetypesCache) return _archetypesCache;
  try { _archetypesCache = await _v20FetchLibList('/api/library/archetypes'); }
  catch { return []; }
  return _archetypesCache;
}
function _archetypeBySlug(slug) { return (_archetypesCache || []).find(a => a.slug === slug) || null; }

function _libArchetypeDetailHtml(a) {
  if (!a) return '<div class="cdet-empty">' + t('about.archEmpty') + '</div>';
  const en = (a.name_en && a.name_en !== a.name) ? ` <small>(${escHtml(a.name_en)})</small>` : '';
  const desc = a.description ? `<div class="merit-lib-desc">${escHtml(a.description)}</div>` : '';
  const will = a.willpower ? `<div class="lib-power-sec"><div class="lib-power-label">${escHtml(t('about.archWill'))}</div><p class="lib-power-text">${escHtml(a.willpower)}</p></div>` : '';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(a.name)}${en}</h3></div><div class="merit-lib-detail">${desc}${will}</div>`;
}

// Архетипы рендерят арт как достоинства (hasArt из /api/library/archetypes;
// PNG — web/public/library-img/archetypes/<slug>.png, сцены — в манифесте).
function _libArchetypeCardsHtml() {
  return `<div class="lib-cards">${(_archetypesCache || []).map(a => {
    const art = a.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/archetypes/${escAttr(a.slug)}.png" alt="">`
      : '';
    const inner = `<div class="lib-card-name">${escHtml(a.name)}</div>
      ${a.name_en ? `<div class="lib-card-meta">${escHtml(a.name_en)}</div>` : ''}
      ${a.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : ''}`;
    return `<button type="button" class="lib-card${a.hasArt ? ' has-art' : ''}" data-archetype-slug="${escAttr(a.slug)}">
      ${art}${a.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

function _libRenderArchetypeList() {
  const body = document.getElementById('lib-archetypes-body');
  if (!body) return;
  body.innerHTML = _libArchetypeCardsHtml();
}

function _v20RenderArchetypeDetail(slug) {
  const a = _archetypeBySlug(slug);
  const html = `<button type="button" class="v20-disc-back" data-modal-close>${t('v20.libClose')}</button>${_libArchetypeDetailHtml(a)}`;
  _v20SetLibDetailBody(html, a ? { kind: 'archetypes', slug, category: 'archetypes', custom: !!a.custom } : null);
}

function _v20OpenArchetypeModal(slug) {
  _v20OpenLibModalShell();
  _v20RenderArchetypeDetail(slug);
}

async function loadArchetypesLibrary() {
  const body = document.getElementById('lib-archetypes-body');
  if (!body) return;

  body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;

  try {
    _archetypesCache = await _v20FetchLibList('/api/library/archetypes');
    _libRenderArchetypeList();
  } catch (e) {
    body.innerHTML = `<div class="cdet-empty">${t('v20.loadError', { msg: escHtml(e.message) })}</div>`;
  }
}

document.getElementById('lib-archetypes-body')?.addEventListener('click', e => {
  const card = e.target.closest('[data-archetype-slug]');
  if (card) _v20OpenArchetypeModal(card.dataset.archetypeSlug);
});

// ── Библиотека: справочник специализаций (единый плоский список, категорий нет —
// зеркало архетипов выше; группировка в карточках — по способности) ──
let _specializationsCache = null;
async function ensureSpecializations() {
  if (_specializationsCache) return _specializationsCache;
  try { _specializationsCache = await _v20FetchLibList('/api/library/specializations'); }
  catch { return []; }
  return _specializationsCache;
}
function _specializationBySlug(slug) { return (_specializationsCache || []).find(s => s.slug === slug) || null; }

// Линейка специализации (doc/design/archive/2026-10-16-specializations-lineage-spec.md): '' = подходит всем;
// тот же словарь, что SPEC_LINEAGES в routes/library.js. Метка «Линейка: …» — только при непустом коде.
const SPEC_LINEAGES = ['', 'vampire', 'mage', 'mortal', 'ghoul', 'werewolf', 'changeling'];
function specLineageLabel(code) { return t(code ? `lib.lineage.${code}` : 'lib.lineage.all'); }
function specLineageNote(s) { return s?.lineage ? `${t('lib.labelLineage')}: ${specLineageLabel(s.lineage)}` : ''; }

function _libSpecializationDetailHtml(s) {
  if (!s) return '<div class="cdet-empty">' + t('v20.specEmpty') + '</div>';
  const abil = s.ability ? `<div class="lib-card-meta">${escHtml(s.ability)}</div>` : '';
  const lin = specLineageNote(s) ? `<div class="lib-card-meta" data-spec-lineage>${escHtml(specLineageNote(s))}</div>` : '';
  const desc = s.description ? `<div class="merit-lib-desc">${escHtml(s.description)}</div>` : '';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(s.name)}</h3>${abil}${lin}</div><div class="merit-lib-detail">${desc}</div>`;
}

// Карточки группируются по способности: сначала канонические группы (Таланты /
// Навыки / Познания по V20_ABILITIES), затем способности вне канона (авторские).
function _libSpecializationCardsHtml() {
  const items = _specializationsCache || [];
  const byAbil = new Map();
  for (const s of items) {
    const k = String(s.ability || '').trim();
    if (!byAbil.has(k)) byAbil.set(k, []);
    byAbil.get(k).push(s);
  }
  const card = s => {
    const art = s.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/specializations/${escAttr(s.slug)}.png" alt="">`
      : '';
    const inner = `<div class="lib-card-name">${escHtml(s.name)}</div>
      ${s.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : ''}`;
    return `<button type="button" class="lib-card${s.hasArt ? ' has-art' : ''}" data-specialization-slug="${escAttr(s.slug)}">
      ${art}${s.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  };
  const sections = [];
  const groups = [['talents', V20_ABILITIES.talents], ['skills', V20_ABILITIES.skills], ['knowledges', V20_ABILITIES.knowledges]];
  for (const [, names] of groups) {
    const present = names.filter(n => byAbil.has(n));
    if (!present.length) continue;
    sections.push(present.map(n =>
      `<div class="lib-subsec"><div class="lib-subsec-title">${escHtml(n)}</div><div class="lib-cards">${byAbil.get(n).map(card).join('')}</div></div>`).join(''));
  }
  const canon = new Set(V20_ABILITIES.talents.concat(V20_ABILITIES.skills, V20_ABILITIES.knowledges));
  for (const [n, list] of byAbil) {
    if (!n || canon.has(n)) continue;
    sections.push(`<div class="lib-subsec"><div class="lib-subsec-title">${escHtml(n)}</div><div class="lib-cards">${list.map(card).join('')}</div></div>`);
  }
  return sections.join('');
}

function _libRenderSpecializationList() {
  const body = document.getElementById('lib-specializations-body');
  if (!body) return;
  body.innerHTML = _libSpecializationCardsHtml();
}

function _v20RenderSpecializationDetail(slug) {
  const s = _specializationBySlug(slug);
  const html = `<button type="button" class="v20-disc-back" data-modal-close>${t('v20.libClose')}</button>${_libSpecializationDetailHtml(s)}`;
  _v20SetLibDetailBody(html, s ? { kind: 'specializations', slug, category: 'specializations', custom: !!s.custom } : null);
}

function _v20OpenSpecializationModal(slug) {
  _v20OpenLibModalShell();
  _v20RenderSpecializationDetail(slug);
}

async function loadSpecializationsLibrary() {
  const body = document.getElementById('lib-specializations-body');
  if (!body) return;

  body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;

  try {
    _specializationsCache = await _v20FetchLibList('/api/library/specializations');
    _libRenderSpecializationList();
  } catch (e) {
    body.innerHTML = `<div class="cdet-empty">${t('v20.loadError', { msg: escHtml(e.message) })}</div>`;
  }
}

document.getElementById('lib-specializations-body')?.addEventListener('click', e => {
  const card = e.target.closest('[data-specialization-slug]');
  if (card) _v20OpenSpecializationModal(card.dataset.specializationSlug);
});

// ── Библиотека: справочник недостатков (физические/умственные/социальные/сверхъестественные) ──
let _flawsCache = { 'физические': null, 'умственные': null, 'социальные': null, 'сверхъестественные': null };

function _libFlawDetailHtml(m) {
  if (!m) return '<div class="cdet-empty">' + t('v20.flawEmpty') + '</div>';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(m.name)}</h3></div><div class="merit-lib-detail"><div class="merit-lib-cost">${'●'.repeat(m.points)} ${t('v20.pts')}</div><div class="merit-lib-desc">${escHtml(m.description)}</div></div>`;
}

// Библиотека → вкладка «Недостатки»: карточки (как у персонажей), детали — в
// общей модалке (см. _v20EnsureLibModal). Зеркалит достоинства выше.
function _libFlawCardsHtml(category) {
  const flaws = _flawsCache[category] || [];
  return `<div class="lib-cards">${flaws.map(m => {
    const art = m.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/flaws/${escAttr(m.slug)}.png" alt="">`
      : '';
    const inner = `<div class="lib-card-name">${escHtml(m.name)}</div>
      <div class="lib-card-points">${'<span class="lib-dot"></span>'.repeat(m.points)}</div>
      ${m.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : ''}`;
    return `<button type="button" class="lib-card${m.hasArt ? ' has-art' : ''}" data-flaw-slug="${escAttr(m.slug)}" data-flaw-category="${category}">
      ${art}${m.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

function _libRenderFlawList(category) {
  const body = document.getElementById('lib-flaws-body');
  if (body) body.innerHTML = _libFlawCardsHtml(category);
}

function _v20RenderFlawDetail(slug, category) {
  const flaw = (_flawsCache[category] || []).find(m => m.slug === slug);
  const html = `<button type="button" class="v20-disc-back" data-modal-close>${t('v20.libClose')}</button>${_libFlawDetailHtml(flaw)}`;
  _v20SetLibDetailBody(html, flaw ? { kind: 'flaws', slug, category, custom: !!flaw.custom } : null);
}

async function _v20OpenFlawModal(slug, category) {
  _v20OpenLibModalShell();
  _v20RenderFlawDetail(slug, category);
}

async function loadFlawsLibrary(category) {
  const body = document.getElementById('lib-flaws-body');
  if (!body) return;

  body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;

  try {
    const flaws = await fetch(`/api/library/flaws/${encodeURIComponent(category)}`).then(r => r.json());
    _flawsCache[category] = Array.isArray(flaws) ? flaws : [];
    _libRenderFlawList(category);
  } catch (e) {
    body.innerHTML = `<div class="cdet-empty">${t('v20.loadError', { msg: escHtml(e.message) })}</div>`;
  }
}

document.getElementById('lib-flaws-body')?.addEventListener('click', e => {
  const card = e.target.closest('[data-flaw-slug]');
  if (card) _v20OpenFlawModal(card.dataset.flawSlug, card.dataset.flawCategory);
});

// ── Библиотека: справочник фактов биографии (общие/вампиры/гули/маги/подменыши) ──
// В отличие от достоинств/недостатков, у Дополнений нет фиксированной
// стоимости — это шкала 1–5, где важно, что даёт каждый уровень. Поэтому
// карточка/детали рендерятся по образцу дисциплин (_libPowerHtml/_libLevelDots),
// а не достоинств (_libMeritDetailHtml).
let _backgroundsCache = { general: null, vampire: null, ghoul: null, mage: null, changeling: null };

function _backgroundBySlug(category, slug) {
  return (_backgroundsCache[category] || []).find(b => b.slug === slug) || null;
}

// Разбирает multiline "system" ("1: текст\n2: текст\n…") в HTML-блоки уровней,
// тем же визуальным языком, что и уровни дисциплин/психики.
function _libBackgroundLevelsHtml(system) {
  const levels = String(system || '').split('\n').map(line => {
    const m = line.match(/^(\d+):\s*(.*)$/);
    return m ? { n: parseInt(m[1], 10), text: m[2] } : null;
  }).filter(Boolean);
  return levels.map(l => `<div class="lib-power">
    <div class="lib-power-head">${_libLevelDots(l.n)}</div>
    <p class="lib-power-text">${escHtml(l.text)}</p>
  </div>`).join('');
}

function _libBackgroundDetailHtml(b) {
  if (!b) return '<div class="cdet-empty">' + t('v20.bgEmpty') + '</div>';
  const sect = b.sectOnly ? `<span class="lib-card-sect">${t('v20.only', { name: escHtml(b.sectOnly) })}</span>` : '';
  // Описание — тем же классом, что у достоинств/архетипов/специализаций
  // (.merit-lib-desc, 22px): единый кегль описаний раздела «О персонаже».
  const note = b.description ? `<div class="merit-lib-desc">${escHtml(b.description)}</div>` : '';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(b.name)}</h3>${sect}</div>${note}${_libBackgroundLevelsHtml(b.system)}`;
}

function _libBackgroundCardsHtml(category) {
  const items = _backgroundsCache[category] || [];
  return `<div class="lib-cards">${items.map(b => {
    const art = b.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/backgrounds/${escAttr(b.slug)}.png" alt="">`
      : '';
    const inner = `<div class="lib-card-name">${escHtml(b.name)}</div>
      ${b.sectOnly ? `<div class="lib-card-sect">${t('v20.only', { name: escHtml(b.sectOnly) })}</div>` : ''}
      ${b.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : ''}`;
    return `<button type="button" class="lib-card${b.hasArt ? ' has-art' : ''}" data-bg-slug="${escAttr(b.slug)}" data-bg-category="${category}">
      ${art}${b.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

function _libRenderBackgroundList(category) {
  const body = document.getElementById('lib-backgrounds-body');
  if (body) body.innerHTML = _libBackgroundCardsHtml(category);
}

function _v20RenderBackgroundDetail(slug, category) {
  const bg = _backgroundBySlug(category, slug);
  const html = `<button type="button" class="v20-disc-back" data-modal-close>${t('v20.libClose')}</button>${_libBackgroundDetailHtml(bg)}`;
  _v20SetLibDetailBody(html, bg ? { kind: 'backgrounds', slug, category, custom: !!bg.custom } : null);
}

async function _v20OpenBackgroundModal(slug, category) {
  _v20OpenLibModalShell();
  _v20RenderBackgroundDetail(slug, category);
}

async function loadBackgroundsLibrary(category) {
  const body = document.getElementById('lib-backgrounds-body');
  if (!body) return;

  body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;

  try {
    const items = await fetch(`/api/library/backgrounds/${category}`).then(r => r.json());
    _backgroundsCache[category] = Array.isArray(items) ? items : [];
    _libRenderBackgroundList(category);
  } catch (e) {
    body.innerHTML = `<div class="cdet-empty">${t('v20.loadError', { msg: escHtml(e.message) })}</div>`;
  }
}

document.getElementById('lib-backgrounds-body')?.addEventListener('click', e => {
  const card = e.target.closest('[data-bg-slug]');
  if (card) _v20OpenBackgroundModal(card.dataset.bgSlug, card.dataset.bgCategory);
});

// ── Страница «Вампиры» → «Кланы» (K5, 2026-08-04) — карточки/детейл зеркалят
// дисциплины: тот же .lib-cards/.lib-card, тот же общий modal shell, K1 для
// правки/удаления авторских записей. Секта показывается прямо на карточке
// (.lib-card-sect — тот же класс, что уже помечает секто-ограниченные факты
// биографии, не второй бейдж под ту же задачу).
let _clansCache = null;
async function ensureClans() {
  if (_clansCache) return _clansCache;
  try { _clansCache = await _v20FetchLibList('/api/library/clans'); }
  catch { return []; }
  return _clansCache;
}
function _clanBySlug(slug) { return (_clansCache || []).find(c => c.slug === slug) || null; }

// ── Клановые дисциплины из Библиотеки (spec doc/design/archive/info-tab-library-pickers §8) ──
// Единый источник — поле «Дисциплины» записи клана. Серверный двойник — web/lib/ability-profile.js
// (findLibClan/parseClanDisciplineField); оба разбора обязаны совпадать (паритет — all.test.js).
// Синхронно по уже загруженным кешам: вызывающий заранее ждёт ensureClans()+ensureDisciplines().
// Кеш кланов пуст (офлайн-сбой API) → фоллбэк RULES_V20.clans.
const _v20LcNorm = s => String(s || '').toLocaleLowerCase('ru').replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
const _v20Bare = name => String(name || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
const _v20En = name => (String(name || '').match(/\(([^)]+)\)\s*$/) || [])[1] || '';

function _v20ClanKey(clanName) {
  const key = _v20LcNorm(String(clanName || '').replace(/\(.*?\)/g, ' ').replace(/[«»"']/g, ''));
  if (!key || key.includes('⚠️')) return '';
  return (RULES_V20.clanAliases || {})[key] || key;
}
function v20FindLibClan(clanName, clans) {
  const list = clans || [];
  const key = _v20ClanKey(clanName);
  const rawEn = _v20LcNorm(_v20En(clanName));
  if (!key && !rawEn) return null;
  const exact = list.find(c => _v20LcNorm(_v20Bare(c.name)) === key || (_v20En(c.name) && _v20LcNorm(_v20En(c.name)) === key)
    || (rawEn && _v20LcNorm(_v20En(c.name)) === rawEn));
  if (exact) return exact;
  if (key.length < 4) return null;
  const prefixed = list.filter(c => { const ru = _v20LcNorm(_v20Bare(c.name)); return ru.startsWith(key) || key.startsWith(ru); });
  return prefixed.sort((a, b) => _v20Bare(a.name).length - _v20Bare(b.name).length)[0] || null;
}
function v20ParseClanDisciplineField(field, disciplines) {
  const out = new Map();
  for (const tok of String(field || '').split(/[,;]|\s—\s/).map(s => s.trim()).filter(Boolean)) {
    const bare = _v20LcNorm(_v20Bare(tok));
    const paren = _v20En(tok);
    const disc = (disciplines || []).find(d => _v20LcNorm(_v20Bare(d.name)) === bare || (_v20En(d.name) && _v20LcNorm(_v20En(d.name)) === bare)
      || (paren && _v20En(d.name) && _v20LcNorm(_v20En(d.name)) === _v20LcNorm(paren)));
    if (!disc) continue;
    const note = paren && _v20LcNorm(paren) !== _v20LcNorm(_v20En(disc.name)) && _v20LcNorm(paren) !== _v20LcNorm(_v20Bare(disc.name)) ? paren.trim() : '';
    const prev = out.get(disc.slug || disc.name);
    if (!prev || (prev.note && !note)) out.set(disc.slug || disc.name, { disc, note });
  }
  return [...out.values()];
}
// → [{ disc, note }]; disc — запись Библиотеки ({ name } в фоллбэке без записи).
function v20LibClanDisciplines(clanName) {
  const discs = _disciplinesCache || [];
  if ((_clansCache || []).length) {
    const rec = v20FindLibClan(clanName, _clansCache);
    return rec ? v20ParseClanDisciplineField(rec.disciplines, discs) : [];
  }
  const info = clanName ? v20ClanInfo(clanName) : null;
  if (!info) return [];
  const byName = n => discs.find(d => _v20LcNorm(_v20Bare(d.name)) === _v20LcNorm(n)) || { name: n };
  return [...info.disciplines.map(n => ({ disc: byName(n), note: '' })),
    ...(info.conditional || []).map(c => ({ disc: byName(c.name), note: c.note }))];
}
// «+ клановые» в листе: только безусловные клановые (условные — «Имя (пометка)» — добавляются вручную).
function v20ClanFillDisciplines(clanName) {
  return v20LibClanDisciplines(clanName).filter(x => !x.note).map(x => x.disc.name);
}
// Лист рендерится синхронно: до загрузки кешей Библиотеки работает фоллбэк RULES_V20, после
// загрузки — одна перерисовка (попытка одна на сессию: сбой API оставляет фоллбэк).
let _v20ClanLibRequested = false;
function _v20EnsureClanLib(rerender) {
  if (_v20ClanLibRequested) return;
  _v20ClanLibRequested = true;
  Promise.all([ensureClans(), ensureDisciplines()]).then(() => { if ((_clansCache || []).length) rerender(); });
}
// Совпадает ли имя из листа/карточки («Прорицание», «Прорицание (Auspex)», «Auspex») с записью.
function v20DiscNameMatches(name, disc) {
  const n = _v20LcNorm(_v20Bare(name));
  const en = _v20LcNorm(_v20En(name));
  const dRu = _v20LcNorm(_v20Bare(disc?.name)), dEn = _v20LcNorm(_v20En(disc?.name));
  return !!n && (n === dRu || (dEn && (n === dEn || en === dEn)));
}

function _libClanDetailHtml(c) {
  if (!c) return '<div class="cdet-empty">' + t('v20.clanEmpty') + '</div>';
  const sect = c.sect ? `<span class="lib-card-sect">${escHtml(c.sect)}</span>` : '';
  const rows = [
    c.disciplines ? `<div class="lib-power-sec"><div class="lib-power-label">${t('v20.clanDiscLabel')}</div><p class="lib-power-text">${escHtml(c.disciplines)}</p></div>` : '',
    c.weakness ? `<div class="lib-power-sec"><div class="lib-power-label">${t('v20.clanWeakLabel')}</div><p class="lib-power-text">${escHtml(c.weakness)}</p></div>` : '',
  ].join('');
  const note = c.note ? `<div class="v20-disc-note">${escHtml(c.note)}</div>` : '';
  const desc = c.description ? `<p class="lib-power-text">${escHtml(c.description)}</p>` : '';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(c.name)}</h3>${sect}</div>${note}${rows}${desc}`;
}

function _libClanCardsHtml() {
  return `<div class="lib-cards">${(_clansCache || []).map(c => {
    const art = c.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/clans/${escAttr(c.slug)}.png" alt="">`
      : '';
    const badge = c.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
    const sect = c.sect ? `<div class="lib-card-sect">${escHtml(c.sect)}</div>` : '';
    const inner = `<div class="lib-card-name">${escHtml(_libStripEn(c.name))}</div>${sect}${badge}`;
    return `<button type="button" class="lib-card${c.hasArt ? ' has-art' : ''}" data-search-name="${escAttr(c.name)}" data-clan-slug="${escAttr(c.slug)}">
      ${art}${c.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

function _v20RenderClanDetail(slug) {
  const c = _clanBySlug(slug);
  _v20SetLibDetailBody(_libClanDetailHtml(c), c ? { kind: 'clans', slug, category: null, custom: !!c.custom } : null);
}

async function _v20OpenClanModal(slug) {
  _v20OpenLibModalShell();
  const body = document.getElementById('v20-disc-modal-body');
  if (body) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.libLoading')}</div>`;
  await ensureClans();
  _v20RenderClanDetail(slug);
}

function _libRenderClanList() {
  const body = document.getElementById('lib-clans-body');
  if (body) body.innerHTML = _libClanCardsHtml();
}

document.getElementById('lib-clans-body')?.addEventListener('click', e => {
  const card = e.target.closest('[data-clan-slug]');
  if (card) _v20OpenClanModal(card.dataset.clanSlug);
});

// ── Страница «Вампиры» → «Секты» (K5) — зеркало кланов выше, без секто-бейджа
// (секта сама на себя не ссылается) и без «Дисциплины»/«Слабость».
let _sectsCache = null;
async function ensureSects() {
  if (_sectsCache) return _sectsCache;
  try {
    const data = await fetch('/api/library/sects').then(r => r.json());
    _sectsCache = Array.isArray(data) ? data : [];
  } catch { _sectsCache = []; }
  return _sectsCache;
}
function _sectBySlug(slug) { return (_sectsCache || []).find(s => s.slug === slug) || null; }

function _libSectDetailHtml(s) {
  if (!s) return '<div class="cdet-empty">' + t('v20.sectEmpty') + '</div>';
  const note = s.note ? `<div class="v20-disc-note">${escHtml(s.note)}</div>` : '';
  const desc = s.description ? `<p class="lib-power-text">${escHtml(s.description)}</p>` : '';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(s.name)}</h3></div>${note}${desc}`;
}

function _libSectCardsHtml() {
  return `<div class="lib-cards">${(_sectsCache || []).map(s => {
    const art = s.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/sects/${escAttr(s.slug)}.png" alt="">`
      : '';
    const badge = s.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
    const inner = `<div class="lib-card-name">${escHtml(s.name)}</div>${badge}`;
    return `<button type="button" class="lib-card${s.hasArt ? ' has-art' : ''}" data-sect-slug="${escAttr(s.slug)}">
      ${art}${s.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

function _v20RenderSectDetail(slug) {
  const s = _sectBySlug(slug);
  _v20SetLibDetailBody(_libSectDetailHtml(s), s ? { kind: 'sects', slug, category: null, custom: !!s.custom } : null);
}

async function _v20OpenSectModal(slug) {
  _v20OpenLibModalShell();
  const body = document.getElementById('v20-disc-modal-body');
  if (body) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.libLoading')}</div>`;
  await ensureSects();
  _v20RenderSectDetail(slug);
}

function _libRenderSectList() {
  const body = document.getElementById('lib-sects-body');
  if (body) body.innerHTML = _libSectCardsHtml();
}

document.getElementById('lib-sects-body')?.addEventListener('click', e => {
  const card = e.target.closest('[data-sect-slug]');
  if (card) _v20OpenSectModal(card.dataset.sectSlug);
});

// ── Страница «Вампиры» → «Титулы» (2026-08-06) — зеркало секты выше, с двумя
// отличиями: «Принадлежность» (affiliation, свободный текст — не всегда секта,
// переиспользует .lib-card-sect как у клановой «Секты») и бейдж «Негативный».
let _titlesCache = null;
async function ensureTitles() {
  if (_titlesCache) return _titlesCache;
  try {
    const data = await fetch('/api/library/titles').then(r => r.json());
    _titlesCache = Array.isArray(data) ? data : [];
  } catch { _titlesCache = []; }
  return _titlesCache;
}
function _titleBySlug(slug) { return (_titlesCache || []).find(t => t.slug === slug) || null; }

function _libTitleDetailHtml(ttl) {
  if (!ttl) return '<div class="cdet-empty">' + t('v20.titleEmpty') + '</div>';
  const aff = ttl.affiliation ? `<span class="lib-card-sect">${escHtml(ttl.affiliation)}</span>` : '';
  const negBadge = ttl.negative ? `<span class="lib-card-negative-badge">${t('v20.negativeTitleBadge')}</span>` : '';
  const note = ttl.note ? `<div class="v20-disc-note">${escHtml(ttl.note)}</div>` : '';
  const desc = ttl.description ? `<p class="lib-power-text">${escHtml(ttl.description)}</p>` : '';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(ttl.name)}</h3>${aff}</div>${negBadge}${note}${desc}`;
}

function _libTitleCardsHtml() {
  return `<div class="lib-cards">${(_titlesCache || []).map(ttl => {
    const art = ttl.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/titles/${escAttr(ttl.slug)}.png" alt="">`
      : '';
    const badge = ttl.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
    // Бейдж «Негативный» — прямой ребёнок .lib-card (не внутри .lib-card-overlay), чтобы
    // абсолютное позиционирование в правый верхний угол считалось от самой карточки, а не
    // от нижней плашки-градиента арта (у неё свой positioning context).
    const negBadge = ttl.negative ? `<span class="lib-card-negative-badge">${t('v20.negativeBadge')}</span>` : '';
    const aff = ttl.affiliation ? `<div class="lib-card-sect">${escHtml(ttl.affiliation)}</div>` : '';
    const inner = `<div class="lib-card-name">${escHtml(ttl.name)}</div>${aff}${badge}`;
    return `<button type="button" class="lib-card${ttl.hasArt ? ' has-art' : ''}" data-title-slug="${escAttr(ttl.slug)}">
      ${art}${negBadge}${ttl.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

function _v20RenderTitleDetail(slug) {
  const t = _titleBySlug(slug);
  _v20SetLibDetailBody(_libTitleDetailHtml(t), t ? { kind: 'titles', slug, category: null, custom: !!t.custom } : null);
}

async function _v20OpenTitleModal(slug) {
  _v20OpenLibModalShell();
  const body = document.getElementById('v20-disc-modal-body');
  if (body) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.libLoading')}</div>`;
  await ensureTitles();
  _v20RenderTitleDetail(slug);
}

function _libRenderTitleList() {
  const body = document.getElementById('lib-titles-body');
  if (body) body.innerHTML = _libTitleCardsHtml();
}

document.getElementById('lib-titles-body')?.addEventListener('click', e => {
  const card = e.target.closest('[data-title-slug]');
  if (card) _v20OpenTitleModal(card.dataset.titleSlug);
});

// ── «Обряды Шабаша» (2026-10-15, п.6 мастер-спеки) — зеркало титулов выше.
// Имена с префиксом sab- (kind 'sabbat-rites'), чтобы не пересекаться
// с кровавыми ритуалами (_ritBySlug/ensureRituals, kind 'rituals').
let _sabRitesCache = null;

async function ensureSabRites() {
  if (_sabRitesCache) return _sabRitesCache;
  let list = [];
  try { list = await fetch('/api/library/sabbat-rites').then(r => r.json()); } catch { /* пусто */ }
  if (!Array.isArray(list)) list = [];
  _sabRitesCache = list;
  return list;
}
function _sabRiteBySlug(slug) { return (_sabRitesCache || []).find(x => x.slug === slug) || null; }

function _libSabRiteDetailHtml(r) {
  if (!r) return '<div class="v20-disc-empty">' + t('v20.empty') + '</div>';
  const badge = r.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
  const type = r.type ? `<span class="lib-card-sect">${escHtml(r.type)}</span>` : '';
  const note = r.note ? `<div class="v20-disc-note">${escHtml(r.note)}</div>` : '';
  const desc = r.description ? `<p class="lib-power-text">${escHtml(r.description)}</p>` : '';
  const src = r.source ? `<div class="v20-disc-note">${t('v20.sourceValue', { source: escHtml(r.source) })}</div>` : '';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(_libStripEn(r.name))}</h3>${type}${badge}</div>${note}${desc}${src}`;
}

function _libSabRiteCardsHtml() {
  return `<div class="lib-cards">${(_sabRitesCache || []).map(r => {
    const art = r.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/sabbat-rites/${escAttr(r.slug)}.png" alt="">`
      : '';
    const badge = r.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
    const type = r.type ? `<div class="lib-card-sect">${escHtml(r.type)}</div>` : '';
    const inner = `<div class="lib-card-name">${escHtml(_libStripEn(r.name))}</div>${type}${badge}`;
    return `<button type="button" class="lib-card${r.hasArt ? ' has-art' : ''}" data-search-name="${escAttr(r.name)}" data-sabrite-slug="${escAttr(r.slug)}">
      ${art}${r.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

function _v20RenderSabRiteDetail(slug) {
  const r = _sabRiteBySlug(slug);
  _v20SetLibDetailBody(_libSabRiteDetailHtml(r), r ? { kind: 'sabbat-rites', slug, category: null, custom: !!r.custom } : null);
}

async function _v20OpenSabRiteModal(slug) {
  _v20OpenLibModalShell();
  const body = document.getElementById('v20-disc-modal-body');
  if (body) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.libLoading')}</div>`;
  await ensureSabRites();
  _v20RenderSabRiteDetail(slug);
}

function _libRenderSabRiteList() {
  const body = document.getElementById('lib-sabbat-rites-body');
  if (body) body.innerHTML = _libSabRiteCardsHtml();
}

document.getElementById('lib-sabbat-rites-body')?.addEventListener('click', e => {
  const card = e.target.closest('[data-sabrite-slug]');
  if (card) _v20OpenSabRiteModal(card.dataset.sabriteSlug);
});

// ── «Пути Просветления» (2026-10-15, спека library-paths-spec) — зеркало титулов.
// kind 'vampire-paths' (единый с каталогом, как у _mdLibRoutes-видов).
let _pathsCache = null;

async function ensurePaths() {
  if (_pathsCache) return _pathsCache;
  let list = [];
  try { list = await fetch('/api/library/vampire-paths').then(r => r.json()); } catch { /* пусто */ }
  if (!Array.isArray(list)) list = [];
  _pathsCache = list;
  return list;
}
function _pathBySlug(slug) { return (_pathsCache || []).find(x => x.slug === slug) || null; }

function _libPathDetailHtml(r) {
  if (!r) return '<div class="v20-disc-empty">' + t('v20.empty') + '</div>';
  const badge = r.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
  const sub = [r.nickname, r.virtues, r.pillar].filter(Boolean).map(escHtml).join(' · ');
  const sins = Array.isArray(r.sins) ? r.sins : [];
  const sinsHtml = sins.length ? `<div class="lib-power-sec"><div class="lib-power-label">${t('lib.pathSins')}</div>`
    + `<ol class="lib-path-sins" reversed>${sins.map(s =>
      `<li value="${Number(s.rating) || ''}"><span class="lib-path-sin">${escHtml(s.sin || '')}</span>`
      + (s.reason ? `<span class="lib-path-reason">${escHtml(s.reason)}</span>` : '') + `</li>`).join('')}</ol></div>` : '';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(_libStripEn(r.name))}</h3>${badge}</div>`
    + (sub ? `<div class="v20-disc-clans">${sub}</div>` : '')
    + (r.note ? `<div class="v20-disc-note">${escHtml(r.note)}</div>` : '')
    + (r.description ? `<p class="lib-power-text">${escHtml(r.description)}</p>` : '')
    + sinsHtml
    + (r.source ? `<div class="v20-disc-note">${t('v20.sourceValue', { source: escHtml(r.source) })}</div>` : '');
}

function _libPathCardsHtml() {
  return `<div class="lib-cards">${(_pathsCache || []).map(r => {
    const art = r.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/vampire-paths/${escAttr(r.slug)}.png" alt="">`
      : '';
    const badge = r.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
    const sub = r.nickname ? `<div class="lib-card-sect">${escHtml(r.nickname)}</div>` : '';
    const inner = `<div class="lib-card-name">${escHtml(_libStripEn(r.name))}</div>${sub}${badge}`;
    return `<button type="button" class="lib-card${r.hasArt ? ' has-art' : ''}" data-search-name="${escAttr(r.name)}" data-path-slug="${escAttr(r.slug)}">
      ${art}${r.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

function _v20RenderPathDetail(slug) {
  const r = _pathBySlug(slug);
  _v20SetLibDetailBody(_libPathDetailHtml(r), r ? { kind: 'vampire-paths', slug, category: null, custom: !!r.custom } : null);
}

async function _v20OpenPathModal(slug) {
  _v20OpenLibModalShell();
  const body = document.getElementById('v20-disc-modal-body');
  if (body) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.libLoading')}</div>`;
  await ensurePaths();
  _v20RenderPathDetail(slug);
}

function _libRenderPathList() {
  const body = document.getElementById('lib-paths-body');
  if (body) body.innerHTML = _libPathCardsHtml();
}

document.getElementById('lib-paths-body')?.addEventListener('click', e => {
  const card = e.target.closest('[data-path-slug]');
  if (card) _v20OpenPathModal(card.dataset.pathSlug);
});

// Точка входа страницы «Вампиры» (навигация — scripts.js, navigate()).
// which опционален — переключение вкладки без перезагрузки данных (обе уже
// в кэше после первого открытия страницы).
async function loadKindred(which) {
  if (!which || which === 'clans') {
    const body = document.getElementById('lib-clans-body');
    if (body && !_clansCache) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;
    await ensureClans();
    _libRenderClanList();
  }
  if (!which || which === 'sects') {
    const body = document.getElementById('lib-sects-body');
    if (body && !_sectsCache) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;
    await ensureSects();
    _libRenderSectList();
  }
  if (!which || which === 'titles') {
    const body = document.getElementById('lib-titles-body');
    if (body && !_titlesCache) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;
    await ensureTitles();
    _libRenderTitleList();
  }
  if (!which || which === 'rites') {
    const body = document.getElementById('lib-sabbat-rites-body');
    if (body && !_sabRitesCache) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;
    await ensureSabRites();
    _libRenderSabRiteList();
  }
  if (!which || which === 'paths') {
    const body = document.getElementById('lib-paths-body');
    if (body && !_pathsCache) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;
    await ensurePaths();
    _libRenderPathList();
  }
}

// ── «Смертные» (2026-08-08) — 5 категорий с идентичной схемой (имя/источник/примечание/
// описание), один параметризуемый набор функций вместо пяти копий. group — один из
// 'government'/'religious'/'crime'/'civic'/'positions'.
const _mortLibCache = new Map(); // group -> list

async function ensureMortLib(group) {
  if (_mortLibCache.has(group)) return _mortLibCache.get(group);
  let list = [];
  try { list = await fetch(`/api/library/mortal-${group}`).then(r => r.json()); } catch { /* пусто */ }
  if (!Array.isArray(list)) list = [];
  _mortLibCache.set(group, list);
  return list;
}
function _mortBySlug(group, slug) { return (_mortLibCache.get(group) || []).find(x => x.slug === slug) || null; }

function _libMortCardsHtml(group) {
  const list = _mortLibCache.get(group) || [];
  return `<div class="lib-cards">${list.map(r => {
    const art = r.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/mortal-${group}/${escAttr(r.slug)}.png" alt="">`
      : '';
    const badge = r.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
    const inner = `<div class="lib-card-name">${escHtml(r.name)}</div>${badge}`;
    // data-mort-card-group (не data-mort-group) — намеренно другое имя атрибута: karточки
    // тоже нуждались в маркере категории для клик-делегата ниже, но data-mort-group уже занят
    // кнопками переключения подвкладок (scripts.js) — клик по карточке подхватывался ИХ
    // делегатом через closest('[data-mort-group]'), тот не находил .disciplines-subtab-bar
    // у карточки и падал на null.querySelectorAll (найдено 2026-08-08, живая проверка).
    return `<button type="button" class="lib-card${r.hasArt ? ' has-art' : ''}" data-mort-slug="${escAttr(r.slug)}" data-mort-card-group="${group}">
      ${art}${r.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

function _libMortDetailHtml(r) {
  if (!r) return '<div class="v20-disc-empty">' + t('v20.empty') + '</div>';
  const badge = r.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(r.name)}</h3>${badge}</div>
    ${r.source ? `<div class="v20-disc-note">${t('v20.sourceValue', { source: escHtml(r.source) })}</div>` : ''}
    ${r.note ? `<div class="v20-disc-note">${escHtml(r.note)}</div>` : ''}
    <p class="lib-power-text">${escHtml(r.description || '')}</p>`;
}

async function _libRenderMortList(group) {
  const body = document.getElementById(`lib-mortal-${group}-body`);
  if (body) body.innerHTML = _libMortCardsHtml(group);
}

function _v20RenderMortDetail(group, slug) {
  const r = _mortBySlug(group, slug);
  _v20SetLibDetailBody(_libMortDetailHtml(r), r ? { kind: `mortal-${group}`, slug, category: null, custom: !!r.custom } : null);
}
async function _v20OpenMortModal(group, slug) {
  _v20OpenLibModalShell();
  await ensureMortLib(group);
  _v20RenderMortDetail(group, slug);
}

// Точка входа вкладки «Смертные» — зеркалит loadKindred выше, но циклом по группам вместо
// трёх ручных if — все пять категорий используют одну схему карточки/детейла.
const MORT_GROUPS = ['government', 'religious', 'crime', 'civic', 'positions'];
async function loadMortalLib(which) {
  for (const group of MORT_GROUPS) {
    if (which && which !== group) continue;
    const body = document.getElementById(`lib-mortal-${group}-body`);
    if (body && !_mortLibCache.has(group)) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;
    await ensureMortLib(group);
    await _libRenderMortList(group);
  }
}
document.addEventListener('click', e => {
  const card = e.target.closest('[data-mort-slug]');
  if (card) { _v20OpenMortModal(card.dataset.mortCardGroup, card.dataset.mortSlug); return; }
});

// ── «Гули и ревенанты» (2026-10-15, п.5 мастер-спеки) — зеркало «Смертных» выше.
// group — 'ghouls' (kind 'ghouls') или 'revenants' (kind 'revenant-families').
// data-ghoul-slug/data-ghoul-card-group — свои имена атрибутов (не пересекаются
// с data-mort-*, см. комментарий у _libMortCardsHtml).
const _ghoulLibCache = new Map(); // group -> list
const _GHOUL_API = { ghouls: 'ghouls', revenants: 'revenant-families' };

async function ensureGhoulLib(group) {
  if (_ghoulLibCache.has(group)) return _ghoulLibCache.get(group);
  let list = [];
  try { list = await fetch(`/api/library/${_GHOUL_API[group]}`).then(r => r.json()); } catch { /* пусто */ }
  if (!Array.isArray(list)) list = [];
  _ghoulLibCache.set(group, list);
  return list;
}
function _ghoulBySlug(group, slug) { return (_ghoulLibCache.get(group) || []).find(x => x.slug === slug) || null; }

function _libGhoulCardsHtml(group) {
  const list = _ghoulLibCache.get(group) || [];
  return `<div class="lib-cards">${list.map(r => {
    const art = r.hasArt
      ? `<img class="lib-card-art" loading="lazy" decoding="async" src="/library-img/${_GHOUL_API[group]}/${escAttr(r.slug)}.png" alt="">`
      : '';
    const badge = r.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
    const inner = `<div class="lib-card-name">${escHtml(_libStripEn(r.name))}</div>${badge}`;
    return `<button type="button" class="lib-card${r.hasArt ? ' has-art' : ''}" data-search-name="${escAttr(r.name)}" data-ghoul-slug="${escAttr(r.slug)}" data-ghoul-card-group="${group}">
      ${art}${r.hasArt ? `<div class="lib-card-overlay">${inner}</div>` : inner}
    </button>`;
  }).join('')}</div>`;
}

function _libGhoulDetailHtml(r) {
  if (!r) return '<div class="v20-disc-empty">' + t('v20.empty') + '</div>';
  const badge = r.custom ? `<span class="lib-card-custom-badge">${t('v20.authorBadge')}</span>` : '';
  const disc = r.disciplines ? `<div class="lib-power-sec"><div class="lib-power-label">${t('v20.clanDiscLabel')}</div><p class="lib-power-text">${escHtml(r.disciplines)}</p></div>` : '';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(_libStripEn(r.name))}</h3>${badge}</div>
    ${r.source ? `<div class="v20-disc-note">${t('v20.sourceValue', { source: escHtml(r.source) })}</div>` : ''}
    ${r.note ? `<div class="v20-disc-note">${escHtml(r.note)}</div>` : ''}
    ${disc}
    <p class="lib-power-text">${escHtml(r.description || '')}</p>`;
}

async function _libRenderGhoulList(group) {
  const body = document.getElementById(`lib-ghouls-${group}-body`);
  if (body) body.innerHTML = _libGhoulCardsHtml(group);
}

function _v20RenderGhoulDetail(group, slug) {
  const r = _ghoulBySlug(group, slug);
  _v20SetLibDetailBody(_libGhoulDetailHtml(r), r ? { kind: _GHOUL_API[group], slug, category: null, custom: !!r.custom } : null);
}
async function _v20OpenGhoulModal(group, slug) {
  _v20OpenLibModalShell();
  await ensureGhoulLib(group);
  _v20RenderGhoulDetail(group, slug);
}

// Точка входа вкладки «Гули и ревенанты» — зеркалит loadMortalLib выше.
const GHOUL_GROUPS = ['ghouls', 'revenants'];
async function loadGhoulLib(which) {
  for (const group of GHOUL_GROUPS) {
    if (which && which !== group) continue;
    const body = document.getElementById(`lib-ghouls-${group}-body`);
    if (body && !_ghoulLibCache.has(group)) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loading')}</div>`;
    await ensureGhoulLib(group);
    await _libRenderGhoulList(group);
  }
}
document.addEventListener('click', e => {
  const card = e.target.closest('[data-ghoul-slug]');
  if (card) { _v20OpenGhoulModal(card.dataset.ghoulCardGroup, card.dataset.ghoulSlug); return; }
});

// ── Mortal sheet: «Психические способности» row reference (зеркало v20DisciplineKey/
// _v20OpenDisciplineModal выше, но источник — _psychicsCache/ensurePsychics(), не дисциплины).
// Имя силы из листа («Психометрия», «Биоконтроль») → slug в справочнике психических способностей.
function v20PsychicKey(name) {
  const norm = String(name || '').toLowerCase().replace(/\(.*?\)/g, '').trim();
  if (!norm) return null;
  for (const p of (_psychicsCache || [])) {
    const ru = p.name.toLowerCase().replace(/\(.*?\)/g, '').trim();
    if (ru === norm || norm.startsWith(ru) || ru.startsWith(norm)) return p.slug;
  }
  return null;
}
function v20PsychicInfo(name) { const slug = v20PsychicKey(name); return slug ? _psyBySlug(slug) : null; }

function _v20RenderPsychicLibrary() {
  const body = document.getElementById('v20-disc-modal-body');
  if (!body) return;
  body.innerHTML = `<h3>${t('v20.psyLibTitle')}</h3>${_libPsyListHtml()}`;
}
function _v20RenderPsychicDetail(slug) {
  const p = _psyBySlug(slug);
  const html = `<button type="button" class="v20-disc-back" data-psy-back>${t('v20.libBack')}</button>${_libPsyDetailHtml(p)}`;
  _v20SetLibDetailBody(html, p ? { kind: 'psychics', slug, category: null, custom: !!p.custom } : null);
}
// Reuses the same modal shell/backdrop as _v20OpenDisciplineModal (#v20-disc-modal-backdrop) —
// only one of the two modals is ever open at a time (vampire sheet has no psychic rows and vice
// versa), so sharing the DOM node is safe and avoids a near-duplicate modal markup block.
async function _v20OpenPsychicModal(name, preresolvedSlug) {
  _v20OpenLibModalShell();
  const body = document.getElementById('v20-disc-modal-body');
  if (body) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.libLoading')}</div>`;
  await ensurePsychics();
  const slug = preresolvedSlug || (name ? v20PsychicKey(name) : null);
  if (slug) _v20RenderPsychicDetail(slug);
  else _v20RenderPsychicLibrary();
}

// ── Библиотека → подраздел «Ритуалы»: плитки (.lib-cards, как у дисциплин),
// детали — в общей модалке. У модалки нет внутреннего списка (как у достоинств —
// только закрыть через data-modal-close); CRUD и арт — generic K1 через view
// { kind: 'rituals' } (правка/удаление — только custom, канон — форк + арт).
function _libRitDetailHtml(r) {
  if (!r) return '<div class="v20-disc-empty">' + t('lib.rit.empty') + '</div>';
  const unverified = r.source && !r.verified
    ? ` <span class="rit-unverified" title="${escAttr(t('lib.rit.unverifiedTip'))}">${t('lib.rit.unverified')}</span>` : '';
  return `<div class="v20-disc-detail-head"><h3>${escHtml(r.name)}</h3>`
    + `<span class="v20-disc-clans">${escHtml(t('lib.rit.levelShort', { n: r.level ?? '?' }))} · ${escHtml(t('lib.rit.tradition.' + r.tradition))}</span></div>`
    + `${r.literary ? `<div class="lib-power-sec"><div class="lib-power-label">${t('lib.rit.literary')}</div><p class="lib-power-text">${escHtml(r.literary)}</p></div>` : ''}`
    + `${r.system ? `<div class="lib-power-sec"><div class="lib-power-label">${t('lib.rit.system')}</div><p class="lib-power-text">${escHtml(r.system)}</p></div>` : ''}`
    + `${r.source ? `<div class="v20-disc-note">${t('lib.rit.source')}: ${escHtml(r.source)}${unverified}</div>` : ''}`;
}
function _v20RenderRitualDetail(slug) {
  const r = _ritBySlug(slug);
  const html = `<button type="button" class="v20-disc-back" data-modal-close>${t('v20.libClose')}</button>${_libRitDetailHtml(r)}`;
  _v20SetLibDetailBody(html, r ? { kind: 'rituals', slug, category: null, custom: !!r.custom } : null);
}
async function _v20OpenRitualModal(slug) {
  _v20OpenLibModalShell();
  const body = document.getElementById('v20-disc-modal-body');
  if (body) body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.libLoading')}</div>`;
  await ensureRituals();
  _v20RenderRitualDetail(slug);
}

// ── XP mode: clicking a dot up spends experience instead of a free edit ──
let _v20XpMode = false;

function _v20LabelFromPath(path, m) {
  const parts = path.split('.');
  if (parts[0] === 'attributes') { const found = V20_ATTRS[parts[1]]?.find(([k]) => k === parts[2]); return found ? found[1] : parts[2]; }
  if (parts[0] === 'abilities') return m.abilities[parts[1]][+parts[2]]?.name || t('v20.abilityFallback');
  return path;
}

function _v20XpKindFromPath(path, m) {
  if (path.startsWith('attributes.')) return { kind: 'attribute', label: _v20LabelFromPath(path, m) };
  if (path.startsWith('abilities.')) return { kind: 'ability', label: _v20LabelFromPath(path, m) };
  if (path.startsWith('disciplines.')) {
    const name = m.disciplines[+path.split('.')[1]]?.name || t('v20.disciplineFallback');
    // Условные клановые (пометка в записи клана) тоже идут по клановой цене.
    const isClanDisc = v20LibClanDisciplines(m.header.clan).some(({ disc }) => v20DiscNameMatches(name, disc));
    return { kind: 'discipline', label: name, isClanDisc };
  }
  if (path === 'virtues.conscience')  return { kind: 'virtue', label: t('v20.virtueConsc') };
  if (path === 'virtues.selfcontrol') return { kind: 'virtue', label: t('v20.virtueSelf') };
  if (path === 'virtues.courage')     return { kind: 'virtue', label: t('v20.virtueCourage') };
  if (path === 'humanity')            return { kind: 'humanity', label: m.path || t('v20.humanity') };
  if (path === 'willpower.permanent') return { kind: 'willpower', label: t('v20.willpower') };
  return null; // факты биографии и пр. — без таблицы стоимости, повышаются свободно даже в режиме опыта
}

// Unchecks the highest filled box in a boolean-array pool (spend 1 point of blood/willpower).
function _v20SpendPool(path) {
  const arr = _v20Get(_v20Model, path) || [];
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i]) { arr[i] = false; _v20Set(_v20Model, path, arr); return true; }
  }
  return false;
}

async function _v20RunAction(action) {
  const m = _v20Model;
  if (action === 'fill-clan-disc') {
    const names = v20ClanFillDisciplines(m.header.clan);
    if (!names.length) return;
    // disciplines больше не гарантированно предзаполнен 6 слотами (см. _v20Empty) — создать
    // строку, если её ещё нет, вместо записи в несуществующий объект по индексу.
    names.forEach((name, i) => {
      if (!m.disciplines[i]) m.disciplines[i] = { name: '', val: 0 };
      m.disciplines[i].name = name;
    });
  } else if (action === 'insert-clan-weakness') {
    const info = v20ClanInfo(m.header.clan);
    if (!info || !info.weakness) return;
    if (m.flaw.trim() && !await showConfirm(t('v20.weaknessConfirm'), { confirmText: t('v20.weaknessConfirmBtn') })) return;
    m.flaw = info.weakness;
  } else if (action === 'open-disc-library') {
    _v20ToggleLibPicker('discipline');
    return;
  } else if (action === 'open-psy-library') {
    _v20ToggleLibPicker('numina');
    return;
  } else if (action === 'spend-blood') {
    const genInfo = (m.lineage || '') === 'vampires' ? v20GenerationInfo(m.header.generation) : null;
    if (genInfo && genInfo.bloodMax == null) {   // 3-е поколение — счётчик без потолка
      if (_num(m.bloodPoolCount, 0) <= 0) return;
      m.bloodPoolCount = _num(m.bloodPoolCount, 0) - 1;
    } else if (!_v20SpendPool('bloodPool')) return;
  } else if (action === 'spend-willpower') {
    if (!_v20SpendPool('willpower.temp')) return;
  } else return;
  _v20MarkDirty();
  _v20RenderSheet(document.getElementById('cdet-sheet-panel'), _v20Ctx.name);
}

// V20 inline library picker (disciplines/numina in character sheet)
async function _v20LoadLibrary(kind) {
  if (_v20LibraryCache[kind]) return _v20LibraryCache[kind];
  try {
    if (kind === 'meritflaw') {
      // Достоинства/недостатки живут в двух раздельных эндпоинтах — сливаем в один список,
      // помечая каждую запись _kind (сырые JSON-записи library/{merits,flaws} не несут этот
      // дискриминатор сами по себе).
      const [merits, flaws] = await Promise.all([
        fetch('/api/library/merits').then(r => r.json()),
        fetch('/api/library/flaws').then(r => r.json()),
      ]);
      const tag = (list, k) => (Array.isArray(list) ? list : []).map(x => ({ ...x, _kind: k }));
      _v20LibraryCache[kind] = [...tag(merits, 'merit'), ...tag(flaws, 'flaw')];
    } else if (kind === 'background:vampire') {
      // Факты биографии листа вампира (R18): только общие и вампирские + титулы отдельной
      // группой. Элементы помечены _group — ключом группы пикера (см. _v20ToggleLibPicker).
      const [bgs, titles] = await Promise.all([
        fetch('/api/library/backgrounds').then(r => r.json()),
        fetch('/api/library/titles').then(r => r.json()),
      ]);
      const own = (Array.isArray(bgs) ? bgs : []).filter(x => x.category === 'general' || x.category === 'vampire')
        .map(x => ({ ...x, _group: x.category }));
      _v20LibraryCache[kind] = [...own, ...(Array.isArray(titles) ? titles : []).map(x => ({ ...x, _group: 'titles' }))];
    } else {
      const endpoint = kind === 'discipline' ? '/api/library/disciplines'
        : kind === 'background' ? '/api/library/backgrounds'
        : kind === 'ritual' ? '/api/library/rituals'
        : '/api/library/psychics';
      const data = await fetch(endpoint).then(r => r.json());
      _v20LibraryCache[kind] = Array.isArray(data) ? data : [];
    }
  } catch { _v20LibraryCache[kind] = []; }
  return _v20LibraryCache[kind];
}

function _v20LibPickerKindToSection(kind) {
  if (kind === 'discipline') return 'disciplines';
  if (kind === 'meritflaw') return 'meritsFlaws';
  if (kind === 'background') return 'backgrounds';
  if (kind === 'ritual') return 'rituals';
  return 'psychicPowers';
}

// «+ из библиотеки» листа — общий LibPicker.mount (spec lib-pickers-unified В2). Разметка панели —
// пустой .lib-picker[data-v20-lib-kind] (_v20LibPanel); лист перерисовывается целиком, поэтому
// монтируем при каждом открытии. Выбор — _v20AddLibraryItem (он же перерисовывает лист).
function _v20LibPanel(kind) {
  return `<div class="lib-picker" data-v20-lib-kind="${kind}" hidden></div>`;
}
function _v20LibHint(kind, item) {
  // Группированный пикер вампира: категорию уже называет группа; у титула — «Принадлежность».
  if (item._group === 'titles') return item.affiliation || '';
  if (item._group) return item.sectOnly ? t('v20.onlyLower', { name: item.sectOnly }) : '';
  return kind === 'meritflaw'
    ? `${item._kind === 'flaw' ? t('v20.kindFlaw') : t('v20.kindMerit')} · ${item.category || ''} · ${item.points ?? 0} ${t('v20.ptsShort')}`
    : kind === 'background'
    ? [item.category, item.sectOnly ? t('v20.onlyLower', { name: item.sectOnly }) : ''].filter(Boolean).join(' · ')
    : kind === 'ritual'
    ? [t('lib.rit.levelShort', { n: item.level ?? '?' }), t('lib.rit.tradition.' + item.tradition)].join(' · ')
    : ((item.levels || []).length ? t('v20.levelsCount', { n: (item.levels || []).length }) : '');
}
function _v20ToggleLibPicker(kind) {
  const panel = document.getElementById('cdet-sheet-panel');
  const pickerEl = panel?.querySelector(`.lib-picker[data-v20-lib-kind="${kind}"]`);
  if (!pickerEl || !window.LibPicker) return;
  // Факты биографии вампира — свой набор с группами «Общие / Вампиры / Титулы» (R18);
  // смертные и прочие — все категории одним списком, как раньше.
  const vampBg = kind === 'background' && (_v20Model?.lineage || '') === 'vampires';
  const listAttrs = { 'data-v20-lib-kind': kind };
  LibPicker.mount(pickerEl, {
    searchPlaceholder: t('v20.sheetSearchPh'), searchAttrs: { 'data-v20-lib-kind': kind },
    header: kind === 'ritual' ? `<label class="lib-picker-toggle"><input type="checkbox" data-v20-rit-all> ${escHtml(t('v20.ritAllTraditions'))}</label>` : '',
    listAttrs,
    groups: vampBg ? [
      { key: 'general', label: t('library.bg.general'), listAttrs },
      { key: 'vampire', label: t('library.bg.vampire'), listAttrs },
      { key: 'titles', label: t('library.kin.titles'), listAttrs },
    ] : null,
    emptyText: t('v20.sheetNothingFound'),
    source: async () => {
      let lib = await _v20LoadLibrary(vampBg ? 'background:vampire' : kind);
      if (kind === 'ritual') lib = _v20FilterRituals(lib || [], pickerEl);
      return (lib || []).map(item => ({ value: item.name || item.ru || '', hint: _v20LibHint(kind, item), search: item.nameEn || '', group: item._group }));
    },
    itemAttrs: it => ({ 'data-v20-lib-item': it.value, 'data-v20-lib-kind': kind }),
    onPick: it => _v20AddLibraryItem(kind, it.value),
  }).toggle();
}

// Ритуалы (doc/design/archive/2026-09-24-library-rituals-spec.md §11): по умолчанию — только
// традиции колдовских дисциплин персонажа; «Все традиции» снимает отбор. Если ни одна
// дисциплина персонажа не опознана как колдовская — показываем всё.
const _V20_RITUAL_TRADITION_RE = [
  ['thaumaturgy', /тауматург|thaumaturg/i], ['necromancy', /некромант|necromanc/i],
  ['assamite', /ассамит|assamite/i], ['koldun', /колдун|koldun/i], ['osiris', /бардо|осирис|bardo|osiris/i],
];
function _v20RitualTraditions() {
  const names = (_v20Model?.disciplines || []).map(d => String(d?.name || '')).filter(Boolean);
  return _V20_RITUAL_TRADITION_RE.filter(([, re]) => names.some(n => re.test(n))).map(([code]) => code);
}
function _v20FilterRituals(lib, pickerEl) {
  const all = pickerEl.querySelector('[data-v20-rit-all]')?.checked;
  const own = _v20RitualTraditions();
  return (all || !own.length) ? lib : lib.filter(r => own.includes(r.tradition));
}

function _v20AddLibraryItem(kind, name) {
  const section = _v20LibPickerKindToSection(kind);
  const m = _v20Model;
  if (!m[section]) return;

  if (kind === 'meritflaw') {
    // Достоинства/недостатки хранят points+kind из библиотеки, не дот-значение «1», в отличие
    // от дисциплин/нумина ниже — берём их из закешированного списка пикера по имени.
    const lib = _v20LibraryCache.meritflaw || [];
    const found = lib.find(x => (x.name || '') === name);
    const points = found ? Number(found.points) || 0 : 0;
    const mfKind = found?._kind === 'flaw' ? 'flaw' : 'merit';
    const emptySlot = m.meritsFlaws.find(x => !String(x?.name || '').trim());
    if (emptySlot) { emptySlot.name = name; emptySlot.points = points; emptySlot.kind = mfKind; }
    else m.meritsFlaws.push({ name, points, kind: mfKind });
    _v20MarkDirty();
    _v20RenderSheet(document.getElementById('cdet-sheet-panel'), _v20Ctx.name);
    return;
  }

  if (kind === 'ritual') {
    const found = (_v20LibraryCache.ritual || []).find(x => (x.name || '') === name);
    const level = found?.level != null ? String(found.level) : '';
    const emptySlot = m.rituals.find(x => !String(x?.name || '').trim());
    if (emptySlot) { emptySlot.name = name; emptySlot.level = level; }
    else m.rituals.push({ name, level });
    _v20MarkDirty();
    _v20RenderSheet(document.getElementById('cdet-sheet-panel'), _v20Ctx.name);
    return;
  }

  // Заполнить первую уже существующую пустую строку (оставшуюся от ИИ-листа или от «+
  // Добавить»), а не всегда плодить новую — иначе клик по «+ Из справочника» добавлял 7-ю
  // строку, даже если впереди были пустые.
  const emptySlot = m[section].find(x => !String(x?.name || '').trim());
  if (emptySlot) { emptySlot.name = name; emptySlot.val = 1; }
  else m[section].push({ name, val: 1 });

  _v20MarkDirty();
  _v20RenderSheet(document.getElementById('cdet-sheet-panel'), _v20Ctx.name);
}

// Advisory budget/limit check (not blocking — Рассказчик может переопределить вручную).
function _v20Validate(m) {
  const lineage = m.lineage || 'vampires';
  const budget = lineage === 'vampires'
    ? (m.schema === 'vampire-1' && typeof _vampCreationBudget === 'function' ? _vampCreationBudget(m) : RULES_V20.creation.vampires.kamarilla)
    : lineage === 'mortals' ? RULES_V20.creation.mortals
    : lineage === 'fairies' ? RULES_V20.creation.fairies
    : null;
  if (!budget) return { items: [], warnings: [{ text: t('v20.valNoBudget'), level: 'info' }] };

  const attrTotal = ['physical', 'social', 'mental'].reduce((a, g) => a + Object.values(m.attributes[g]).reduce((x, y) => x + y, 0), 0);
  const attrBase = ['physical', 'social', 'mental'].reduce((a, g) => a + Object.keys(m.attributes[g]).length, 0);
  const abilTotal = ['talents', 'skills', 'knowledges'].reduce((a, g) => a + m.abilities[g].reduce((x, s) => x + _num(s.val, 0), 0), 0);
  const virtTotal = m.virtues.conscience + m.virtues.selfcontrol + m.virtues.courage;
  const bgTotal = m.backgrounds.reduce((a, b) => a + _num(b.val, 0), 0);
  const discTotal = m.disciplines.reduce((a, d) => a + _num(d.val, 0), 0);

  const items = [
    { label: t('v20.bandAttrs'), used: attrTotal - attrBase, max: budget.attrs.reduce((a, b) => a + b, 0) },
    { label: t('v20.bandAbilities'), used: abilTotal, max: budget.abilities.reduce((a, b) => a + b, 0) },
    { label: t('v20.colVirtues'), used: virtTotal - 3, max: budget.virtues },
    { label: t('v20.colBackgrounds'), used: bgTotal, max: budget.backgrounds },
  ];
  if (lineage === 'vampires') items.push({ label: t('v20.valDiscStart'), used: discTotal, max: budget.disciplines });

  const warnings = [];
  const stillChargen = _num(m.experience.spent, 0) === 0;
  if (stillChargen) {
    for (const g of ['talents', 'skills', 'knowledges']) for (const s of m.abilities[g]) {
      if (_num(s.val, 0) > 3 && s.name) warnings.push({ text: t('v20.valCharGenWarn', { name: s.name }), level: 'warn' });
    }
  }
  if (lineage === 'vampires') {
    // Единая таблица максимума точек (см. RULES_V20.generations[gen].maxDots, character_sheet_v20.md)
    // — потолок для характеристик/способностей/дисциплин/фактов биографии, не только дисциплин.
    const maxDots = _v20MaxDotsForGen(m.header.generation);
    for (const g of ['physical', 'social', 'mental']) for (const [k, ru] of _v20AttrPairs(m, g)) {
      if (m.attributes[g][k] > maxDots) warnings.push({ text: t('v20.valAboveMax', { name: ru, val: m.attributes[g][k], max: maxDots, gen: m.header.generation || '—' }), level: 'error' });
    }
    for (const g of ['talents', 'skills', 'knowledges']) for (const s of m.abilities[g]) {
      if (s.name && _num(s.val, 0) > maxDots) warnings.push({ text: t('v20.valAboveMaxSimple', { name: s.name, val: s.val, max: maxDots }), level: 'error' });
    }
    for (const d of m.disciplines) {
      if (d.name && d.val > maxDots) warnings.push({ text: t('v20.valAboveMaxSimple', { name: d.name, val: d.val, max: maxDots }), level: 'error' });
    }
    for (const b of m.backgrounds) {
      if (b.name && b.val > maxDots) warnings.push({ text: t('v20.valAboveMaxSimple', { name: b.name, val: b.val, max: maxDots }), level: 'error' });
    }
  } else {
    for (const g of ['physical', 'social', 'mental']) for (const [k, ru] of _v20AttrPairs(m, g)) {
      if (m.attributes[g][k] > 5) warnings.push({ text: t('v20.valAbove5', { name: ru }), level: 'error' });
    }
  }
  return { items, warnings };
}

function _v20RenderValidationReport(m) {
  const r = _v20Validate(m);
  const rows = r.items.map(it => `<div class="v20-val-row${it.used > it.max ? ' over' : ''}"><span>${escHtml(it.label)}</span><span>${it.used} / ${it.max}</span></div>`).join('');
  const warn = r.warnings.length
    ? `<ul class="v20-val-warnings">${r.warnings.map(w => `<li class="v20-val-${w.level}">${escHtml(w.text)}</li>`).join('')}</ul>`
    : `<div class="v20-val-ok">${t('v20.valOk')}</div>`;
  return `<div class="v20-val-budgets">${rows}</div>${warn}<div class="v20-val-note">${t('v20.valNote')}</div>`;
}

function _v20ToggleValidation() {
  const box = document.getElementById('v20-validate-report');
  if (!box) return;
  if (box.classList.contains('open')) { box.classList.remove('open'); box.innerHTML = ''; return; }
  box.innerHTML = _v20RenderValidationReport(_v20Model);
  box.classList.add('open');
}

function _v20RenderSheet(panel, charName) {
  if (_v20Model && _v20Model.schema === 'vampire-1' && typeof _vampRenderSheet === 'function') return _vampRenderSheet(panel, charName);
  const m = _v20Model;
  const isVamp = (m.lineage || '') === 'vampires';
  const derived = _v20Derive(m);
  const clanInfo = isVamp ? v20ClanInfo(m.header.clan) : null;

  const genMaxDots = isVamp ? _v20MaxDotsForGen(m.header.generation) : 5;   // Единая таблица максимума точек (атрибуты/способности/дисциплины/факты биографии)
  // Кубик рендерится для ВСЕХ строк способностей; пока у строки нет имени — disabled
  // + тултип «сначала впишите название» (см. input-обработчик в _v20BindPanel,
  // снимающий disabled без полного ре-рендера, чтобы не терять фокус).
  const rollIcon = (kind, path, disabled) => disabled
    ? `<button type="button" class="v20-roll-icon-btn" data-roll-seed="${kind}:${path}" title="${t('v20.rollNeedName')}" disabled>🎲</button>`
    : `<button type="button" class="v20-roll-icon-btn" data-roll-seed="${kind}:${path}" title="${t('v20.rollTitle')}">🎲</button>`;
  const attrCol = g => `<div class="v20-col"><div class="v20-col-title">${V20_ATTR_GROUP_LABELS[g]}</div>${V20_ATTRS[g].map(([k, ru]) =>
    `<div class="v20-row-roll-wrap">${_v20DotRow(ru, `attributes.${g}.${k}`, m.attributes[g][k], genMaxDots)}${rollIcon('attr', `attributes.${g}.${k}`)}</div>`).join('')}</div>`;
  const abilCol = g => {
    const baseline = _v20AbilityBaselineLen(g);
    const rows = m.abilities[g].map((slot, i) => {
      const rowHtml = slot.fixed
        ? _v20DotRow(slot.name, `abilities.${g}.${i}.val`, slot.val, genMaxDots)
        : _v20NamedDotRow(`abilities.${g}.${i}.name`, slot.name, `abilities.${g}.${i}.val`, slot.val, genMaxDots, i >= baseline ? `abilities:${g}` : '');
      return `<div class="v20-row-roll-wrap">${rowHtml}${rollIcon('abil', `abilities.${g}.${i}`, !slot.name)}</div>`;
    }).join('');
    return `<div class="v20-col"><div class="v20-col-title">${V20_ABILITY_GROUP_LABELS[g]}${_v20AddRowBtn(`abilities:${g}`)}</div>${rows}</div>`;
  };

  const header = `
    <div class="v20-header">
      ${_v20Field(t('v20.fName'), 'header.name', m.header.name)}
      ${_v20Field(t('v20.fNature'), 'header.nature', m.header.nature)}
      ${isVamp ? _v20Field(t('v20.fClan'), 'header.clan', m.header.clan) : _v20Field(t('v20.fConcept'), 'header.concept', m.header.concept)}
      ${_v20Field(t('v20.fPlayer'), 'header.player', m.header.player)}
      ${_v20Field(t('v20.fMask'), 'header.demeanor', m.header.demeanor)}
      ${isVamp ? _v20Field(t('v20.fGen'), 'header.generation', m.header.generation) : _v20Field('—', 'header._x1', '')}
      ${_v20Field(t('v20.fChronicle'), 'header.chronicle', m.header.chronicle)}
      ${_v20Field(t('v20.fArchetype'), 'header.concept', m.header.concept)}
      ${isVamp ? _v20Field(t('v20.fSire'), 'header.sire', m.header.sire) : _v20Field('—', 'header._x2', '')}
    </div>`;

  const attributes = `
    <div class="v20-band">${t('v20.bandAttrs')}</div>
    <div class="v20-grid3">${attrCol('physical')}${attrCol('social')}${attrCol('mental')}</div>`;

  const abilities = `
    <div class="v20-band">${t('v20.bandAbilities')}</div>
    <div class="v20-grid3">${abilCol('talents')}${abilCol('skills')}${abilCol('knowledges')}</div>`;

  if (isVamp) _v20EnsureClanLib(() => { if (_v20Model === m) _v20RenderSheet(document.getElementById('cdet-sheet-panel'), charName); });
  const clanFill = isVamp ? v20ClanFillDisciplines(m.header.clan) : [];
  const discFillBtn = clanFill.length && clanFill.every((_, i) => !m.disciplines[i]?.name)
    ? `<button type="button" class="v20-mini-action" data-v20-action="fill-clan-disc" title="${t('v20.fillClanDiscTip')}">+ ${t('v20.fillClanDiscBtn')}</button>` : '';
  const discLibBtn = `<button type="button" class="v20-mini-action v20-lib-add-btn" data-v20-lib-kind="discipline" title="${t('v20.libDiscTip')}">+ ${t('v20.addFromLibBtn')}</button>`;
  const discRow = (d, i) => {
    const known = !!v20DisciplineKey(d.name);
    const infoBtn = known ? `<button type="button" class="v20-disc-info-btn" data-disc-view="${escAttr(d.name)}" title="${t('v20.rollPowerTitle', { name: escAttr(d.name) })}">ℹ</button>` : '';
    const rm = i >= _V20_BASELINE_LEN.disciplines ? `<button type="button" class="v20-row-remove-btn" data-v20-remove="disciplines" data-v20-remove-idx="${i}" title="${t('v20.removeRowTip')}">×</button>` : '';
    return `<div class="v20-row v20-named v20-disc-row">${rm}${infoBtn}<input class="v20-line-input" data-tpath="disciplines.${i}.name" value="${escAttr(d.name)}" placeholder="…">${_v20DotsHtml(`disciplines.${i}.val`, d.val, genMaxDots)}</div>`;
  };
  const discCol = `<div class="v20-col">
    <div class="v20-col-title">${t('v20.colDisciplines')}${discFillBtn}${discLibBtn}${_v20AddRowBtn('disciplines')}</div>
    ${_v20LibPanel('discipline')}
    ${m.disciplines.map(discRow).join('')}
  </div>`;
  const bgLibBtn = `<button type="button" class="v20-mini-action v20-lib-add-btn" data-v20-lib-kind="background" title="${t('v20.libBgTip')}">+ ${t('v20.addFromLibBtn')}</button>`;
  const bgCol = `<div class="v20-col"><div class="v20-col-title">${t('v20.colBackgrounds')}${bgLibBtn}${_v20AddRowBtn('backgrounds')}</div>
    ${_v20LibPanel('background')}
    ${m.backgrounds.map((b, i) => _v20NamedDotRow(`backgrounds.${i}.name`, b.name, `backgrounds.${i}.val`, b.val, genMaxDots, i >= _V20_BASELINE_LEN.backgrounds ? 'backgrounds' : '')).join('')}</div>`;
  const virtCol = `<div class="v20-col"><div class="v20-col-title">${t('v20.colVirtues')}</div>
      ${_v20DotRow(t('v20.virtueConsc'), 'virtues.conscience', m.virtues.conscience)}
      ${_v20DotRow(t('v20.virtueSelf'), 'virtues.selfcontrol', m.virtues.selfcontrol)}
      ${_v20DotRow(t('v20.virtueCourage'), 'virtues.courage', m.virtues.courage)}</div>`;
  const advantages = `
    <div class="v20-band">${t('v20.bandAdvantages')}</div>
    <div class="v20-grid3">${isVamp ? discCol : ''}${bgCol}${virtCol}</div>`;

  // Психические способности — мортал-зеркало дисциплин (см. discCol выше): «Нумина / Грани»
  // листа смертного (Шаг 8, character_sheet_mortal.md) для экстрасенсов/практиков худо-магии;
  // у обычного смертного секция рендерится с пустыми/нулевыми строками, как и Дисциплины:0
  // у вампира без выбранного клана. Только для мортал-линейки — вампиры/ченджлинги её не видят.
  const isMortal = (m.lineage || '') === 'mortals';
  const psyLibBtn = `<button type="button" class="v20-mini-action v20-lib-add-btn" data-v20-lib-kind="numina" title="${t('v20.libPsyTip')}">+ ${t('v20.addFromLibBtn')}</button>`;
  const psyRow = (p, i) => {
    const known = !!v20PsychicKey(p.name);
    const infoBtn = known ? `<button type="button" class="v20-disc-info-btn" data-psy-view="${escAttr(p.name)}" title="${t('v20.rollPowerTitle', { name: escAttr(p.name) })}">ℹ</button>` : '';
    const rm = i >= _V20_BASELINE_LEN.psychicPowers ? `<button type="button" class="v20-row-remove-btn" data-v20-remove="psychicPowers" data-v20-remove-idx="${i}" title="${t('v20.removeRowTip')}">×</button>` : '';
    return `<div class="v20-row v20-named v20-disc-row">${rm}${infoBtn}<input class="v20-line-input" data-tpath="psychicPowers.${i}.name" value="${escAttr(p.name)}" placeholder="…">${_v20DotsHtml(`psychicPowers.${i}.val`, p.val, 5)}</div>`;
  };
  const psychics = isMortal ? `
    <div class="v20-band">${t('v20.bandPsychic')}</div>
    <div class="v20-grid3">
      <div class="v20-col">
        <div class="v20-col-title">${t('v20.colNumina')}${psyLibBtn}${_v20AddRowBtn('psychicPowers')}</div>
        ${_v20LibPanel('numina')}
        ${m.psychicPowers.map(psyRow).join('')}
      </div>
      <div class="v20-col"></div>
      <div class="v20-col"></div>
    </div>` : '';

  const healthRows = V20_HEALTH.map(([k, ru, pen]) =>
    `<label class="v20-health-row"><input type="checkbox" class="v20-box" data-bpath="health.${k}"${m.health[k] ? ' checked' : ''}><span class="v20-health-name">${escHtml(ru)}</span><span class="v20-health-pen">${escHtml(pen)}</span></label>`).join('');

  const mfLibBtn = `<button type="button" class="v20-mini-action v20-lib-add-btn" data-v20-lib-kind="meritflaw" title="${t('v20.libMfTip')}">+ ${t('v20.addFromLibBtn')}</button>`;
  const mfRows = m.meritsFlaws.map((mf, i) => {
    const rm = `<button type="button" class="v20-row-remove-btn" data-v20-remove="meritsFlaws" data-v20-remove-idx="${i}" title="${t('v20.removeRowTip')}">×</button>`;
    return `<div class="v20-row v20-named v20-mf-row">${rm}
      <input class="v20-line-input" data-tpath="meritsFlaws.${i}.name" value="${escAttr(mf.name)}" placeholder="${t('v20.mfNamePh')}">
      <select class="v20-mf-kind" data-tpath="meritsFlaws.${i}.kind">
        <option value="merit"${mf.kind !== 'flaw' ? ' selected' : ''}>${t('v20.kindMerit')}</option>
        <option value="flaw"${mf.kind === 'flaw' ? ' selected' : ''}>${t('v20.kindFlaw')}</option>
      </select>
      <input type="number" min="0" class="v20-mini-input" data-tpath="meritsFlaws.${i}.points" value="${escAttr(mf.points)}">
    </div>`;
  }).join('');

  const bottom = `
    <div class="v20-band">${t('v20.bandAdvState')}</div>
    <div class="v20-grid3 v20-bottom">
      <div class="v20-col">
        <div class="v20-col-title">${t('v20.colMf')}${mfLibBtn}${_v20AddRowBtn('meritsFlaws')}</div>
        ${_v20LibPanel('meritflaw')}
        ${mfRows}
        <div class="v20-col-title" style="margin-top:12px">${t('v20.colFlaw')}${clanInfo && clanInfo.weakness ? `<button type="button" class="v20-mini-action" data-v20-action="insert-clan-weakness" title="${t('v20.insertWeaknessTip')}">+ ${t('v20.insertWeaknessBtn')}</button>` : ''}</div>
        <input class="v20-field-input" data-tpath="flaw" value="${escAttr(m.flaw)}">
      </div>
      <div class="v20-col">
        <div class="v20-stat-block v20-stat-block--centered">
          <div class="v20-stat-title"><input class="v20-line-input v20-path-title" data-tpath="path" value="${escAttr(m.path)}" placeholder="${t('v20.humanity')}">${_v20AutoBadge(m.humanity, derived.humanity, 'humanity', 'dot')}</div>
          ${_v20DotsHtml('humanity', m.humanity, 10)}
        </div>
        <div class="v20-stat-block v20-stat-block--centered">
          <div class="v20-stat-title">${t('v20.willpower')} ${_v20AutoBadge(m.willpower.permanent, derived.willpower, 'willpower.permanent', 'dot')}<button type="button" class="v20-mini-action" data-v20-action="spend-willpower" title="${t('v20.spendWillpowerTip')}">−1</button></div>
          ${_v20DotsHtml('willpower.permanent', m.willpower.permanent, 10)}
          <div class="v20-stat-title v20-stat-subtitle">${t('v20.statWillTemp')}</div>
          ${_v20BoxesHtml('willpower.temp', m.willpower.temp, m.willpower.permanent)}
        </div>
        ${isVamp ? `<div class="v20-stat-block v20-stat-block--centered">
          <div class="v20-stat-title">${t('v20.statBlood')}${derived.gen ? `<span class="v20-gen-info" title="${t('v20.genInfoTitle', { gen: m.header.generation, blood: derived.gen.bloodMax ?? t('v20.genNoCap'), turn: derived.gen.bloodPerTurn ?? '—', dots: derived.gen.maxDots })}">ⓘ</span>` : ''}<button type="button" class="v20-mini-action" data-v20-action="spend-blood" title="${t('v20.spendBloodTip')}">−1</button></div>
          ${derived.gen && derived.gen.bloodMax == null
            ? `<input type="number" min="0" class="v20-mini-input v20-blood-counter" data-tpath="bloodPoolCount" value="${escAttr(m.bloodPoolCount)}" title="${t('v20.gen3CountTitle')}">`
            : _v20BoxesHtml('bloodPool', m.bloodPool)}
          <label class="v20-inline-field">${t('v20.lblBloodTurn')} ${derived.gen && derived.gen.bloodPerTurn != null ? _v20AutoBadge(m.bloodPerTurn, derived.gen.bloodPerTurn, 'bloodPerTurn', 'text') : ''}<input class="v20-mini-input" data-tpath="bloodPerTurn" value="${escAttr(m.bloodPerTurn)}"></label>
        </div>` : ''}
      </div>
      <div class="v20-col">
        <div class="v20-col-title">${t('v20.colHealth')}</div>
        <div class="v20-health">${healthRows}</div>
        <div class="v20-stat-block" style="margin-top:12px">
          <div class="v20-stat-title">${t('v20.statExp')}</div>
          <label class="v20-inline-field">${t('v20.expTotal')} <input class="v20-mini-input" data-tpath="experience.total" data-exp value="${escAttr(m.experience.total)}"></label>
          <label class="v20-inline-field">${t('v20.expSpent')} <input class="v20-mini-input" data-tpath="experience.spent" data-exp value="${escAttr(m.experience.spent)}"></label>
          <label class="v20-inline-field">${t('v20.expRemain')} <span class="v20-exp-remain" id="v20-exp-remain">${_num(m.experience.total, 0) - _num(m.experience.spent, 0)}</span></label>
        </div>
        ${m.experience.log?.length ? `<div class="v20-xp-log">
          <div class="v20-xp-log-title">${t('v20.xpLogTitle')}</div>
          ${m.experience.log.slice(0, 8).map(le => `<div class="v20-xp-log-row"><span>${escHtml(le.date)} · ${escHtml(le.text)}</span><span>−${le.cost}</span></div>`).join('')}
        </div>` : ''}
      </div>
    </div>`;

  const specRows = m.specializations.length ? m.specializations.map((s, i) => {
    const rm = `<button type="button" class="v20-row-remove-btn" data-v20-remove="specializations" data-v20-remove-idx="${i}" title="${t('v20.removeRowTip')}">×</button>`;
    return `<div class="v20-pair-row">${rm}<input class="v20-line-input" data-tpath="specializations.${i}.ability" value="${escAttr(s.ability)}" placeholder="${t('v20.specAbilityPh')}"><input class="v20-line-input" data-tpath="specializations.${i}.spec" value="${escAttr(s.spec)}" placeholder="${t('v20.specSpecPh')}"></div>`;
  }).join('') : `<div class="cdet-empty">${t('v20.specEmpty')}</div>`;
  const otRows = m.otherTraits.map((t, i) => _v20NamedDotRow(`otherTraits.${i}.name`, t.name, `otherTraits.${i}.val`, t.val, genMaxDots, i >= _V20_BASELINE_LEN.otherTraits ? 'otherTraits' : '')).join('');
  const ritRows = m.rituals.map((r, i) => {
    const rm = i >= _V20_BASELINE_LEN.rituals ? `<button type="button" class="v20-row-remove-btn" data-v20-remove="rituals" data-v20-remove-idx="${i}" title="${t('v20.removeRowTip')}">×</button>` : '';
    return `<div class="v20-pair-row">${rm}<input class="v20-line-input" data-tpath="rituals.${i}.name" value="${escAttr(r.name)}" placeholder="${t('v20.ritNamePh')}"><input class="v20-line-input v20-ritual-lvl" data-tpath="rituals.${i}.level" value="${escAttr(r.level)}" placeholder="${t('v20.ritLevelPh')}"></div>`;
  }).join('');
  const ritLibBtn = `<button type="button" class="v20-mini-action v20-lib-add-btn" data-v20-lib-kind="ritual" title="${t('v20.libRitTip')}">+ ${t('v20.addFromLibBtn')}</button>`;
  const ritLibBlock = `${_v20LibPanel('ritual')}`;
  const V20_DESC = [['birthDate', t('v20.descBirth')], ['apparentAge', t('v20.descAppAge')], ['deathDate', t('v20.descDeath')], ['gender', t('v20.descGender')], ['race', t('v20.descRace')], ['hair', t('v20.descHair')], ['eyes', t('v20.descEyes')], ['heightWeight', t('v20.descHeightW')], ['build', t('v20.descBuild')], ['nationality', t('v20.descNationality')]];
  // Видимый возраст = Год обращения − Год рождения (карточка, web/lib/parsers.js: c.birthYear/
  // c.embraceYear) — «замер на моменте Объятия» (character_sheet_v20.md, «Ограничения»). Если
  // поле листа пустое/0 (т.е. ИИ/пользователь его не задавал), предзаполняем расчётом, но
  // оставляем редактируемым — Рассказчик может переопределить по нестандартным лоровым причинам.
  // Деградация: при отсутствии/нечисловых годах (напр. «⚠️ Не указан») — обычный текстовый ввод.
  const apparentAgeComputed = _v20ComputeApparentAge(_v20Ctx?.card);
  if (apparentAgeComputed != null && !String(m.description.apparentAge || '').trim()) m.description.apparentAge = String(apparentAgeComputed);
  const descFields = V20_DESC.map(([k, l]) => {
    if (k !== 'apparentAge' || apparentAgeComputed == null) return _v20Field(l, `description.${k}`, m.description[k]);
    const isComputed = String(m.description[k] || '').trim() === String(apparentAgeComputed);
    const badge = _v20AutoBadge(m.description[k], apparentAgeComputed, 'description.apparentAge', 'text');
    return `<label class="v20-field"><span class="v20-field-lbl">${escHtml(l)}${badge}</span><input class="v20-field-input" data-tpath="description.${k}" value="${escAttr(m.description[k] || '')}" title="${isComputed ? t('v20.apparentAgeTip') : ''}"></label>`;
  }).join('');
  // Кодревью 2026-08-11 (F3): подписи полей вынесены в отдельный массив и
  // продублированы на каждую ячейку через data-label — на ≤700px .v20-combat-row
  // становится карточкой («таблица → карточки», responsive-adaptive-layout-plan.md
  // §2.1), где head-строка скрывается, а подпись каждого поля рисуется рядом с ним
  // через ::before на обёртке (у <input> генерируемый контент не рендерится).
  const V20_COMBAT_COLS = ['weapon', 'diff', 'damage', 'range', 'rate', 'clip', 'size'];
  const V20_COMBAT_LABELS = [t('v20.combatWeapon'), t('v20.combatDiff'), t('v20.combatDamage'), t('v20.combatRange'), t('v20.combatRate'), t('v20.combatClip'), t('v20.combatSize')];
  const combatHead = `<div class="v20-combat-row v20-combat-head">${V20_COMBAT_LABELS.map(l => `<span>${l}</span>`).join('')}</div>`;
  const combatRows = m.combat.map((c, i) =>
    `<div class="v20-combat-row">${V20_COMBAT_COLS.map((k, ci) =>
      `<label class="v20-combat-cell" data-label="${escAttr(V20_COMBAT_LABELS[ci])}"><input class="v20-line-input" data-tpath="combat.${i}.${k}" value="${escAttr(c[k])}"></label>`).join('')}</div>`).join('');

  const page2 = `
    <div class="v20-band">${t('v20.bandSpecParams')}${(isVamp || isMortal) ? t('v20.bandSepRituals') : ''}</div>
    <div class="v20-grid3">
      <div class="v20-col"><div class="v20-col-title">${t('v20.colSpec')}${_v20AddRowBtn('specializations', 'v20.specAddTip')}</div>${specRows}</div>
      <div class="v20-col"><div class="v20-col-title">${t('v20.colOther')}${_v20AddRowBtn('otherTraits')}</div>${otRows}</div>
      ${(isVamp || isMortal) ? `<div class="v20-col"><div class="v20-col-title">${t('v20.colRituals')}${ritLibBtn}${_v20AddRowBtn('rituals')}</div>${ritLibBlock}${ritRows}</div>` : '<div class="v20-col"></div>'}
    </div>
    <div class="v20-band">${t('v20.bandHistory')}</div>
    <div class="v20-grid3">
      <div class="v20-col">
        <div class="v20-col-title">${t('v20.colHistory')}</div>
        <textarea class="v20-textarea" data-tpath="history" rows="5" placeholder="${t('v20.historyPh')}">${escHtml(m.history)}</textarea>
        <div class="v20-col-title" style="margin-top:12px">${t('v20.colGoals')}</div>
        <textarea class="v20-textarea" data-tpath="goals" rows="3" placeholder="${t('v20.goalsPh')}">${escHtml(m.goals)}</textarea>
      </div>
      <div class="v20-col">
        <div class="v20-col-title">${t('v20.colDesc')}</div>
        <div class="v20-desc-fields">${descFields}</div>
      </div>
      <div class="v20-col">
        <div class="v20-col-title">${t('v20.colAllies')}</div>
        <textarea class="v20-textarea" data-tpath="allies" rows="4" placeholder="${t('v20.onePerLinePh')}">${escHtml(m.allies)}</textarea>
        <div class="v20-col-title" style="margin-top:12px">${t('v20.colPossessions')}</div>
        <textarea class="v20-textarea" data-tpath="possessions" rows="4" placeholder="${t('v20.onePerLinePh')}">${escHtml(m.possessions)}</textarea>
      </div>
    </div>
    <div class="v20-band">${t('v20.bandCombat')}</div>
    <div class="v20-combat">${combatHead}${combatRows}</div>`;

  panel.innerHTML = `
    <div class="cdet-sheet-toolbar">
      <button class="cdet-sheet-btn primary" id="v20-save" disabled title="${t('v20.saveTip')}">${t('v20.savedSheet')}</button>
      <button class="cdet-sheet-btn" id="v20-regen" title="${t('v20.regenTip')}">${t('v20.regenBtn')}</button>
      <button class="cdet-sheet-btn" id="v20-validate" title="${t('v20.validateTip')}">${t('v20.validateBtn')}</button>
      <button class="cdet-sheet-btn${_v20XpMode ? ' active' : ''}" id="v20-xpmode" title="${t('v20.xpTip')}">${t('v20.xpModeBtn')}${_v20XpMode ? t('v20.xpModeOn') : ''}</button>
      <span class="v20-status" id="v20-status"></span>
    </div>
    <div class="v20-val-report" id="v20-validate-report"></div>
    <div class="v20-sheet">${header}${attributes}${abilities}${advantages}${psychics}${bottom}${page2}</div>
    <div class="v20-foot">${t('v20.creationFoot')}</div>`;

  document.getElementById('v20-save').addEventListener('click', _v20Save);
  document.getElementById('v20-regen').addEventListener('click', e => _v20Regen(e.currentTarget));
  document.getElementById('v20-validate').addEventListener('click', _v20ToggleValidation);
  document.getElementById('v20-xpmode').addEventListener('click', () => { _v20XpMode = !_v20XpMode; _v20RenderSheet(panel, charName); });
  _v20BindPanel(panel);
}

function _v20RebuildDots(span, val) {
  const max = +span.dataset.max || 5;
  span.querySelectorAll('.v20-dot').forEach(dot => {
    const d = +dot.dataset.d;
    dot.classList.toggle('on', d <= val);
    dot.setAttribute('aria-checked', d === val);
  });
  const num = span.querySelector('.v20-dot-num');
  if (num) num.textContent = val;
}

// Кумулятивные боксы (временная Воля, Запас крови) — зеркало _v20RebuildDots для .v20-box[data-i].
// Health-боксы не проходят через эту функцию (у них нет data-i / они не рендерятся _v20BoxesHtml).
// `permanentCount` — значение постоянного трейта; заполненные боксы с индексом ≥ permanentCount
// получают класс .over (жёлтый) — визуальное исключение «временное > постоянного».
function _v20RebuildBoxes(wrap, arr, permanentCount = Infinity) {
  wrap.querySelectorAll('.v20-box').forEach(box => {
    if (box.dataset.i === undefined) return;
    const i = +box.dataset.i;
    const on = !!arr[i];
    const over = on && i >= permanentCount;
    box.classList.toggle('on', on);
    box.classList.toggle('over', over);
    box.setAttribute('aria-checked', on);
    if (over) box.setAttribute('title', t('v20.boxOverTip'));
    else box.removeAttribute('title');
  });
  // Обновить счётчик рядом с боксами, если он есть (см. .v20-box-count в vampire-sheet/mage-sheet).
  // Точный поиск по data-bcount (== bpath боксов) — не берём чужой счётчик из общего parent.
  const count = arr.filter(Boolean).length;
  const bpath = wrap.querySelector('.v20-box')?.dataset.bpath || '';
  const cnt = bpath ? wrap.parentElement?.querySelector(`.v20-box-count[data-bcount="${bpath}"]`) : null;
  if (cnt) cnt.textContent = String(count);
}

// Единая точка правды для окраски «временное > постоянного» (.over):
// permanent-значение для временного трейта по bpath ('willpower.temp' → 'willpower.permanent').
// Пути без .temp-суффикса (напр. 'bloodPool') → Infinity: никаких .over (нет permanent/temp split).
// Через _num, а не Number(x) || Infinity — нулевой permanent должен оставаться 0, а не Infinity
// (спека doc/design/archive/temp-trait-over-color-fixes).
function _v20TempPermCount(model, bpath) {
  const permPath = bpath.replace(/\.temp$/, '.permanent');
  return permPath !== bpath ? _num(_v20Get(model, permPath), Infinity) : Infinity;
}

// Смена permanent-трейта (onDot) → перерисовать связанные temp-боксы, чтобы класс .over
// (жёлтый) обновился без полного рендера листа. Нет суффикса .permanent / нет парного
// temp-массива / нет боксов в DOM — тихо выходим.
function _v20RefreshTempOnPermanentChange(panel, model, dpath, nv) {
  if (!/\.permanent$/.test(dpath)) return;
  const tempPath = dpath.replace(/\.permanent$/, '.temp');
  const tempArr = _v20Get(model, tempPath);
  if (!Array.isArray(tempArr)) return;
  const tempWrap = panel.querySelector(`.v20-boxes .v20-box[data-bpath="${tempPath}"]`)?.closest('.v20-boxes');
  if (tempWrap) _v20RebuildBoxes(tempWrap, tempArr, nv);
}

function _v20BindPanel(panel) {
  if (panel._v20Bound) return;
  panel._v20Bound = true;
  const onDot = async dot => {
    const span = dot.closest('.v20-dots'); if (!span) return;
    const dpath = span.dataset.dpath, d = +dot.dataset.d;
    const cur = _v20Get(_v20Model, dpath) || 0;
    const cap = _v20DotCapFor(dpath, _v20Model);
    const nv = Math.min(cap, (cur === d) ? d - 1 : d);     // click filled max → step down; else set to d (clamped to generation/trait cap)
    if (_v20XpMode && nv > cur) {
      const info = _v20XpKindFromPath(dpath, _v20Model);
      if (info) {
        const cost = v20XpCost(info.kind, cur, nv, info.isClanDisc);
        const avail = _num(_v20Model.experience.total, 0) - _num(_v20Model.experience.spent, 0);
        if (cost > avail && !await showConfirm(t('v20.xpConfirm', { name: info.label, cur, next: nv, cost, avail }), { confirmText: t('v20.xpConfirmBtn') })) return;
        _v20Model.experience.spent = _num(_v20Model.experience.spent, 0) + cost;
        _v20Model.experience.log.unshift({ date: new Date().toISOString().slice(0, 10), text: `${info.label}: ${cur}→${nv}`, cost });
        _v20Set(_v20Model, dpath, nv);
        const addedXp = _v20SyncSpecializations(_v20Model);
        _v20MarkDirty();
        if (addedXp.length) showToast(t('v20.specAutoAdded', { name: addedXp.join(', ') }));
        _v20RenderSheet(panel, _v20Ctx.name);
        return;
      }
    }
    _v20Set(_v20Model, dpath, nv);
    const added = _v20SyncSpecializations(_v20Model);
    _v20MarkDirty();
    if (added.length) {
      showToast(t('v20.specAutoAdded', { name: added.join(', ') }));
      _v20RenderSheet(panel, _v20Ctx.name);
    } else {
      _v20RebuildDots(span, nv);
      // Если менялся permanent-трейт — перерисовать связанные боксы temp (.over жёлтый).
      _v20RefreshTempOnPermanentChange(panel, _v20Model, dpath, nv);
    }
  };
  // Кумулятивные боксы (временная Воля, Запас крови — не health): клик по N-му боксу заполняет
  // 1..N, повторный клик по уже последнему заполненному — снимает его (step-down, как у onDot).
  // Матчится только data-i !== undefined — health-боксы (без data-i) сюда не попадают, у них
  // остаётся независимый одиночный тоггл через нативный change-обработчик ниже.
  const onBox = box => {
    const wrap = box.closest('.v20-boxes'); if (!wrap) return;
    const bpath = box.dataset.bpath, i = +box.dataset.i;
    const arr = _v20Get(_v20Model, bpath) || [];
    const cur = arr.filter(Boolean).length;
    const d = i + 1;
    const nv = (cur === d) ? d - 1 : d;
    const nvArr = _fillBoxes(arr.length, nv);
    _v20Set(_v20Model, bpath, nvArr);
    // Permanent-значение из bpath (напр. 'willpower.temp' → 'willpower.permanent') —
    // единый хелпер, чтобы «лишние» боксы были жёлтыми (.over).
    _v20RebuildBoxes(wrap, nvArr, _v20TempPermCount(_v20Model, bpath));
    _v20MarkDirty();
  };
  panel.addEventListener('click', e => {
    const dot = e.target.closest('.v20-dot'); if (dot) { onDot(dot); return; }
    const box = e.target.closest('.v20-box'); if (box && box.dataset.i !== undefined) { onBox(box); return; }
    const badge = e.target.closest('.v20-auto-badge'); if (badge) { _v20ApplyAutoBadge(badge); return; }
    const action = e.target.closest('[data-v20-action]'); if (action) { _v20RunAction(action.dataset.v20Action); return; }
    const discView = e.target.closest('[data-disc-view]'); if (discView) { _v20OpenDisciplineModal(discView.dataset.discView); return; }
    const psyView = e.target.closest('[data-psy-view]'); if (psyView) { _v20OpenPsychicModal(psyView.dataset.psyView); return; }
    const rollBtn = e.target.closest('.v20-roll-icon-btn'); if (rollBtn) {
      if (rollBtn.disabled) return;   // строка без имени — бросать нечего
      const [kind, path] = rollBtn.dataset.rollSeed.split(':');
      _v20OpenRollModal(kind === 'attr' ? { attr: path } : { abil: path });
      return;
    }
    const addBtn = e.target.closest('[data-v20-add]'); if (addBtn) {
      const [section, group] = addBtn.dataset.v20Add.split(':');
      _v20AddRow(section, group || null);
      return;
    }
    const rmBtn = e.target.closest('[data-v20-remove]'); if (rmBtn) {
      const [section, group] = rmBtn.dataset.v20Remove.split(':');
      _v20RemoveRow(section, group || null, +rmBtn.dataset.v20RemoveIdx);
      return;
    }
    const libAddBtn = e.target.closest('.v20-lib-add-btn'); if (libAddBtn) {
      const kind = libAddBtn.dataset.v20LibKind;
      if (kind) _v20ToggleLibPicker(kind);
      return;
    }
  });
  panel.addEventListener('input', e => {
    // «Все традиции» в пикере ритуалов — перерисовать список с учётом текущего поиска.
    if (e.target.matches('[data-v20-rit-all]')) {
      e.target.closest('.lib-picker')?._libPicker?.refresh();
      return;
    }
  });
  panel.addEventListener('keydown', e => {
    const dot = e.target.closest('.v20-dot');
    if (dot && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onDot(dot); return; }
    // Клавиатурный доступ для кумулятивных боксов (span[role=checkbox], не <input>, поэтому нет
    // бесплатного Space-тоггла из коробки) — см. onBox выше.
    const box = e.target.closest('.v20-box');
    if (box && box.dataset.i !== undefined && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onBox(box); }
  });
  panel.addEventListener('change', e => {
    // Только health-боксы доходят сюда: настоящие <input type=checkbox> без data-i, независимый
    // одиночный тоггл. Временная Воля/Запас крови — span[role=checkbox] без нативного change,
    // обрабатываются кликом/keydown → onBox выше.
    const box = e.target.closest('.v20-box');
    if (box) {
      _v20Set(_v20Model, box.dataset.bpath, box.checked);
      _v20MarkDirty();
      return;
    }
    const t = e.target.closest('[data-tpath="header.clan"], [data-tpath="header.generation"]');
    if (t) {
      if (t.dataset.tpath === 'header.generation') _v20ClampToGen(_v20Model);   // generation dropped → re-cap traits already above the new ceiling
      _v20RenderSheet(panel, _v20Ctx.name);  // refresh clan/gen-derived badges & actions
    }
  });
  panel.addEventListener('input', e => {
    const inp = e.target.closest('[data-tpath]'); if (!inp) return;
    _v20Set(_v20Model, inp.dataset.tpath, inp.value);
    // Имя способности только что вписали/стёрли — переключить disabled кубика в той же
    // строке без полного ре-рендера (иначе инпут потеряет фокус).
    if (/^abilities\.\w+\.\d+\.name$/.test(inp.dataset.tpath)) {
      const btn = inp.closest('.v20-row-roll-wrap')?.querySelector('.v20-roll-icon-btn');
      if (btn) {
        const has = !!inp.value.trim();
        btn.disabled = !has;
        btn.title = has ? t('v20.rollTitle') : t('v20.rollNeedName');
      }
    }
    if (inp.dataset.exp !== undefined) {
      const el = document.getElementById('v20-exp-remain');
      if (el) el.textContent = _num(_v20Model.experience.total, 0) - _num(_v20Model.experience.spent, 0);
    }
    _v20MarkDirty();
  });
}

let _v20Revision = 0;
function _v20MarkDirty() {
  ++_v20Revision;
  _v20DirtyFlag = true;
  const btn = document.getElementById('v20-save');
  const st = document.getElementById('v20-status');
  if (btn) { btn.disabled = false; btn.textContent = t('v20.btnSaveSheet'); }
  if (st) { st.textContent = t('v20.unsaved'); st.className = 'v20-status dirty'; }
}

async function _v20Save() {
  const ctx = _v20Ctx;
  const revision = _v20Revision;
  const btn = document.getElementById('v20-save'), st = document.getElementById('v20-status');
  btn.disabled = true; const old = btn.textContent; btn.textContent = t('v20.saving');
  // Coerce numeric text fields before persisting
  _v20Model.experience.total = _num(_v20Model.experience.total, 0);
  _v20Model.experience.spent = _num(_v20Model.experience.spent, 0);
  _v20Model.bloodPerTurn = _num(_v20Model.bloodPerTurn, 0);
  _v20Model.bloodPoolCount = _num(_v20Model.bloodPoolCount, 0);
  try {
    const r = await fetch(`/api/characters/${encodeURIComponent(_v20Ctx.slug)}/sheet-data${location.search}`,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: _v20Model }) }
    ).then(r => r.json());
    if (!r.ok) throw new Error(r.error || t('v20.errGeneric'));
    if (_v20Ctx !== ctx || revision !== _v20Revision) return;
    _v20DirtyFlag = false;
    btn.textContent = t('v20.savedSheet'); btn.disabled = true;
    if (st) { st.textContent = t('v20.savedStatus'); st.className = 'v20-status ok'; }
  } catch (e) {
    btn.disabled = false; btn.textContent = old;
    if (st) { st.textContent = '✗ ' + e.message; st.className = 'v20-status err'; }
  }
}

async function _v20Regen(btn) {
  const ctx = _v20Ctx;
  if (_v20DirtyFlag && !await showConfirm(t('v20.regenDirty'), { danger: true, confirmText: t('v20.regenBtnConfirm') })) return;
  else if (!_v20DirtyFlag && !await showConfirm(t('v20.regenClean'), { confirmText: t('v20.regenBtnConfirm') })) return;
  if (ctx !== _v20Ctx || !btn.isConnected) return;
  const old = btn.textContent; btn.disabled = true; btn.textContent = t('v20.regenLoading');
  try {
    const ok = await _generateSheet({ scope: 'character', name: _v20Ctx.name, slug: _v20Ctx.slug }, null);
    if (ctx !== _v20Ctx || !btn.isConnected) return;
    if (!ok) throw new Error(t('v20.genFailed'));
    const q = location.search ? location.search + '&fromMd=1' : '?fromMd=1';
    const d = await fetch(`/api/characters/${encodeURIComponent(_v20Ctx.slug)}/sheet-data${q}`).then(r => r.json());
    if (ctx !== _v20Ctx || !btn.isConnected) return;
    _v20Model = _v20ModelFrom(d, _v20Ctx.card);
    _v20DirtyFlag = false;
    _v20RenderSheet(document.getElementById('cdet-sheet-panel'), _v20Ctx.name);
  } catch (e) {
    showToast(t('v20.errPrefix', { msg: e.message }), 'error');
    btn.disabled = false; btn.textContent = old;
  }
}

let _v20Model = null, _v20Ctx = null, _v20DirtyFlag = false;
let _v20LibraryCache = { discipline: null, numina: null, meritflaw: null, background: null, 'background:vampire': null };
async function _loadCharSheet(charSlug) {
  const panel = document.getElementById('cdet-sheet-panel');
  if (!panel) return;
  panel.dataset.loaded = '1';
  panel.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.sheetLoading')}</div>`;
  // Card-level birthYear/embraceYear (already parsed by parseCharacter, см. web/lib/parsers.js)
  // — used to auto-fill description.apparentAge = embraceYear − birthYear (Шаг: апп. возраст).
  const card = (STATE.characters || []).find(ch => ch.slug === charSlug) || null;
  // FIX-4b (doc/audit/2026-07-28-fix-plan.md): slug — стабильная идентичность для
  // запросов к API; name остаётся только для отображения (может совпадать у двух
  // разных персонажей).
  const ctx = _v20Ctx = { name: card?.name || charSlug, slug: charSlug, card };
  _v20Model = null;
  _v20DirtyFlag = false; _v20XpMode = false;
  let d;
  try {
    // Prefetch in parallel (cached after first call) so the ℹ-lookup buttons in psyRow/discRow
    // already know which rows match the library on the very first render, not only after the
    // user opens the 📚 reference modal once.
    [d] = await Promise.all([
      fetch(`/api/characters/${encodeURIComponent(charSlug)}/sheet-data${location.search}`).then(r => r.json()),
      ensurePsychics(),
    ]);
  }
  catch (e) { panel.innerHTML = `<div class="cdet-empty">${t('v20.loadError', { msg: escHtml(e.message) })}</div>`; return; }
  if (ctx !== _v20Ctx || !panel.isConnected) return;
  // Фея (линейка fairies) — собственный лист подменыша (changeling-sheet.js), не V20-макет.
  if (d && d.lineage === 'fairies' && typeof _loadFairySheet === 'function') {
    // _v20Ctx уже указывает на фею, а _v20Model — на предыдущего вампира: сбрасываем,
    // чтобы панель кубов не взяла чужие атрибуты под именем феи.
    _v20Model = null;
    await _loadFairySheet(panel, charSlug, card, d);
    return;
  }
  // Оборотень (линейка werewolves) — собственный лист (werewolf-sheet.js), то же правило сброса.
  if (d && d.lineage === 'werewolves' && typeof _loadWerewolfSheet === 'function') {
    _v20Model = null;
    await _loadWerewolfSheet(panel, charSlug, card, d);
    return;
  }
  // Маг (линейка mages) — собственный лист (mage-sheet.js), то же правило сброса.
  if (d && d.lineage === 'mages' && typeof _loadMageSheet === 'function') {
    _v20Model = null;
    await _loadMageSheet(panel, charSlug, card, d);
    return;
  }
  _v20Model = _v20ModelFrom(d, card);
  _v20RenderSheet(panel, charSlug);
}

// ═══════════════════ V20 sheet: generate · view · edit (dot-radio) ═══════════════════

function _sheetApi(ctx) {
  const qs = location.search;
  if (ctx.scope === 'module') {
    const base = `/api/chronicles/${encodeURIComponent(ctx.chr)}/modules/${encodeURIComponent(ctx.mod)}/npc/${encodeURIComponent(ctx.slug)}/sheet`;
    return { get: base + qs, gen: base + '/generate' + qs, put: base + qs };
  }
  const base = `/api/characters/${encodeURIComponent(ctx.slug)}/sheet`;
  return { get: base + qs, gen: base + '/generate' + qs, put: base + qs };
}

const _SHEET_EDIT_SECTIONS = /атрибут|способност|преимуществ|дисциплин|предыстор|добродетел|нумина|(?<!производные )характеристик/i;
function _sheetDots(v) { v = Math.max(0, Math.min(5, v | 0)); return '●'.repeat(v) + '○'.repeat(5 - v); }

// Find which cells of a table row carry a 0–5 rating (dots / number / combined).
function _parseRatingCells(cells) {
  let dotsIdx = -1, numIdx = -1, combinedIdx = -1, value = null, m;
  for (let j = 1; j < cells.length; j++) {
    const c = cells[j];
    if (/^[●○]+$/.test(c)) { dotsIdx = j; value = (c.match(/●/g) || []).length; }
    else if ((m = c.match(/^([●○]+)\s*(\d+)$/))) { combinedIdx = j; value = parseInt(m[2], 10); }
    else if (/^\d+$/.test(c)) { const n = parseInt(c, 10); if (n >= 0 && n <= 5) { numIdx = j; value = n; } }
  }
  if (value == null || value < 0 || value > 5) return null;
  return { value, dotsIdx, numIdx, combinedIdx };
}

// Parse a sheet markdown into editable rated rows (preserving line indices for rebuild).
function _parseSheetForEdit(md) {
  const lines = (md || '').replace(/\r\n/g, '\n').split('\n');
  const groups = [], editable = [];
  let curSection = '', curSub = '', curGroup = null, m;
  const flush = () => {
    if (curGroup && curGroup.rows.length) {
      curGroup.firstLineIdx = curGroup.rows[0].lineIdx;
      curGroup.lastLineIdx = curGroup.rows[curGroup.rows.length - 1].lineIdx;
      groups.push(curGroup);
    }
    curGroup = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if ((m = ln.match(/^##\s+(.+)$/)))  { flush(); curSection = m[1].replace(/[#*]/g, '').trim(); curSub = ''; continue; }
    if ((m = ln.match(/^###\s+(.+)$/))) { flush(); curSub     = m[1].replace(/[#*]/g, '').trim(); continue; }
    if (!(_SHEET_EDIT_SECTIONS.test(curSection) || _SHEET_EDIT_SECTIONS.test(curSub))) continue;
    if (!/^\s*\|/.test(ln) || /\|\s*:?-{3,}/.test(ln)) continue;     // not a data row / separator
    const cells = ln.split('|').slice(1, -1).map(c => c.trim());
    if (cells.length < 2) continue;
    const name = cells[0].replace(/\*\*/g, '').trim();
    // Skip table header rows (\b is unreliable for Cyrillic, so match stems anchored at start)
    if (!name || /^(название|поле|характеристик|атрибут|способност|дисциплин|предыстор|добродетел|уровень|значение)/i.test(name)) continue;
    const rating = _parseRatingCells(cells);
    if (!rating) continue;
    if (!curGroup) curGroup = { section: curSection, subsection: curSub, rows: [] };
    const row = { name, value: rating.value, lineIdx: i, cells, rating };
    curGroup.rows.push(row); editable.push(row);
  }
  flush();
  return { lines, groups, editable };
}

function _rebuildSheetRow(cells, rating, v) {
  const out = cells.slice();
  if (rating.combinedIdx >= 0) out[rating.combinedIdx] = _sheetDots(v) + ' ' + v;
  if (rating.dotsIdx >= 0)     out[rating.dotsIdx]     = _sheetDots(v);
  if (rating.numIdx >= 0)      out[rating.numIdx]      = String(v);
  return '| ' + out.join(' | ') + ' |';
}
// New row added from a library picker — same 3-column shape (name / dots / value)
// as every existing Дисциплины/Нумина table row, so _rebuildSheetRow renders it
// identically to a parsed one. lineIdx stays null: it doesn't exist in the
// original file yet, _buildEditedSheet below splices it in by group range.
function _makeNewSheetRow(name) {
  return { name, value: 1, lineIdx: null, cells: [name, '', ''], rating: { value: 1, dotsIdx: 1, numIdx: 2, combinedIdx: -1 } };
}
function _buildEditedSheet(parsed) {
  const lines = parsed.lines.slice();
  // Rebuild each group's row range from its current (possibly add/removed-from)
  // rows list. Processing bottom-of-file-first keeps not-yet-processed groups'
  // firstLineIdx/lastLineIdx (captured at parse time, before any edits) valid —
  // a splice only ever shifts line numbers *below* itself.
  const ordered = parsed.groups.slice().sort((a, b) => b.firstLineIdx - a.firstLineIdx);
  for (const g of ordered) {
    const rowLines = g.rows.map(r => _rebuildSheetRow(r.cells, r.rating, r.value));
    lines.splice(g.firstLineIdx, g.lastLineIdx - g.firstLineIdx + 1, ...rowLines);
  }
  return lines.join('\n');
}

// Which library (if any) backs this group's "+ Добавить" picker.
function _sheetLibraryKind(g) {
  const t = `${g.section} ${g.subsection}`;
  if (/дисциплин/i.test(t)) return 'discipline';
  if (/нумина/i.test(t)) return 'numina';
  return null;
}
function _libraryEntryDesc(kind, entry) {
  return kind === 'discipline' ? (entry.note || entry.clans || '') : (entry.category || '');
}
// Loads (once per modal open) only the library kinds actually present among
// the sheet's editable groups — a mortal sheet never fetches disciplines,
// a vampire sheet never fetches psychics.
async function _prefetchSheetLibraries(state) {
  const kinds = new Set();
  for (const g of state.parsed.groups) { const k = _sheetLibraryKind(g); if (k) kinds.add(k); }
  await Promise.all([...kinds].map(async k => {
    const url = k === 'discipline' ? '/api/library/disciplines' : '/api/library/psychics';
    try { state.library[k] = await fetch(url).then(r => r.json()); }
    catch { state.library[k] = []; }
  }));
}
function _dotControl(idx, v) {
  let s = `<span class="sheet-dots" data-row="${idx}">`;
  for (let d = 1; d <= 5; d++) s += `<span class="sheet-dot${d <= v ? ' on' : ''}" data-row="${idx}" data-val="${d}"></span>`;
  return s + `<span class="sheet-dot-val">${v}</span></span>`;
}
function _renderSheetEditor(state) {
  const parsed = state.parsed;
  if (!parsed.editable.length) return `<div class="cdet-empty">${t('v20.sheetEmpty')}</div>`;
  return parsed.groups.map((g, gi) => {
    const title = [g.section, g.subsection].filter(Boolean).join(' · ');
    const rows = g.rows.map(r => {
      const idx = parsed.editable.indexOf(r);
      return `<div class="sheet-edit-row">
        <span class="sheet-edit-name">${escHtml(r.name)}</span>
        ${_dotControl(idx, r.value)}
        <button type="button" class="sheet-row-remove" data-row="${idx}" title="${t('v20.removeRowTip')}">✕</button>
      </div>`;
    }).join('');
    const kind = _sheetLibraryKind(g);
    const addUi = (kind && state.library[kind]) ? `
      <button type="button" class="sheet-add-btn" data-group-idx="${gi}">${t('v20.sheetAddFromLib')}</button>
      <div class="lib-picker" data-group-idx="${gi}" hidden></div>` : '';
    return `<div class="sheet-edit-group"><div class="sheet-edit-gtitle">${escHtml(title)}</div>${rows}${addUi}</div>`;
  }).join('');
}
function _rerenderSheetEditor() {
  const body = document.getElementById('sheet-modal-body');
  if (body && _sheetEditState) body.innerHTML = `<div class="sheet-edit">${_renderSheetEditor(_sheetEditState)}</div>`;
}

let _sheetEditState = null;
function _ensureSheetOverlay() {
  let ov = document.getElementById('sheet-overlay');
  if (ov) return ov;
  ov = document.createElement('div');
  ov.id = 'sheet-overlay'; ov.className = 'sheet-overlay';
  ov.innerHTML = `<div class="sheet-modal">
    <div class="sheet-modal-head">
      <span class="sheet-modal-title" id="sheet-modal-title">${t('v20.sheetModalTitle')}</span>
      <div class="sheet-modal-actions" id="sheet-modal-actions"></div>
      <button class="sheet-modal-close" id="sheet-modal-close" title="${t('v20.sheetCloseTip')}">✕</button>
    </div>
    <div class="sheet-modal-body" id="sheet-modal-body"></div>
    <div class="sheet-modal-status" id="sheet-modal-status"></div>
  </div>`;
  document.body.appendChild(ov);
  bindBackdropDblClickClose(ov, _closeSheetOverlay);
  ov.querySelector('#sheet-modal-close').addEventListener('click', _closeSheetOverlay);
  ov.querySelector('#sheet-modal-body').addEventListener('click', e => {
    const dot = e.target.closest('.sheet-dot');
    if (dot) { _onSheetDotClick(dot); return; }
    const addBtn = e.target.closest('.sheet-add-btn');
    if (addBtn) { _onSheetAddBtnClick(addBtn); return; }
    const rm = e.target.closest('.sheet-row-remove');
    if (rm) { _onSheetRowRemoveClick(rm); return; }
  });
  return ov;
}
function _closeSheetOverlay() { const ov = document.getElementById('sheet-overlay'); if (ov) ov.classList.remove('open'); _sheetEditState = null; }
function _onSheetDotClick(dotEl) {
  if (!_sheetEditState) return;
  const idx = +dotEl.dataset.row, dv = +dotEl.dataset.val;
  const r = _sheetEditState.parsed.editable[idx]; if (!r) return;
  r.value = (r.value === dv) ? dv - 1 : dv;                 // click active dot → step down (allows 0)
  const cont = dotEl.closest('.sheet-dots');
  cont.querySelectorAll('.sheet-dot').forEach(el => el.classList.toggle('on', +el.dataset.val <= r.value));
  cont.querySelector('.sheet-dot-val').textContent = r.value;
}
// «+ Добавить из справочника» модалки листа — общий LibPicker.mount (spec lib-pickers-unified В2).
function _onSheetAddBtnClick(btn) {
  const picker = btn.parentElement.querySelector('.lib-picker[data-group-idx]');
  if (!picker || !window.LibPicker || !_sheetEditState) return;
  const gi = +btn.dataset.groupIdx;
  const kind = _sheetLibraryKind(_sheetEditState.parsed.groups[gi]);
  LibPicker.mount(picker, {
    searchPlaceholder: t('v20.sheetSearchPh'), searchAttrs: { 'data-group-idx': gi },
    emptyText: t('v20.sheetNothingFound'), noItemsText: t('v20.sheetNothingFound'),
    source: () => (_sheetEditState?.library[kind] || []).map(e => ({ value: e.name, hint: _libraryEntryDesc(kind, e) })),
    itemAttrs: it => ({ 'data-group-idx': gi, 'data-name': it.value }),
    onPick: it => _onSheetLibPick(gi, it.value),
  }).toggle();
}
function _onSheetLibPick(gi, name) {
  const g = _sheetEditState.parsed.groups[gi];
  const row = _makeNewSheetRow(name);
  g.rows.push(row);
  _sheetEditState.parsed.editable.push(row);
  _rerenderSheetEditor();
}
function _onSheetRowRemoveClick(btn) {
  const idx = +btn.dataset.row;
  const row = _sheetEditState.parsed.editable[idx];
  if (!row) return;
  for (const g of _sheetEditState.parsed.groups) {
    const ri = g.rows.indexOf(row);
    if (ri >= 0) { g.rows.splice(ri, 1); break; }
  }
  _sheetEditState.parsed.editable.splice(idx, 1);
  _rerenderSheetEditor();
}

async function openSheetOverlay(ctx, mode) {
  _ensureSheetOverlay();
  const ov = document.getElementById('sheet-overlay'); ov.classList.add('open');
  const title = ov.querySelector('#sheet-modal-title');
  const actions = ov.querySelector('#sheet-modal-actions');
  const body = ov.querySelector('#sheet-modal-body');
  const status = ov.querySelector('#sheet-modal-status');
  status.textContent = ''; status.className = 'sheet-modal-status'; actions.innerHTML = '';
  title.textContent = t('v20.sheetTitle', { name: ctx.name || ctx.label || t('v20.personDefault') });
  body.innerHTML = `<div class="loading-state"><div class="spinner"></div>${t('v20.loadingSoon')}</div>`;

  let d;
  try { d = await fetch(_sheetApi(ctx).get).then(r => r.json()); }
  catch (e) { body.innerHTML = `<div class="cdet-empty">${t('v20.errPrefix', { msg: escHtml(e.message) })}</div>`; return; }
  if (!d.exists || !d.content) { body.innerHTML = `<div class="cdet-empty">${t('v20.sheetNotGenerated')}</div>`; return; }

  if (mode === 'edit') {
    _sheetEditState = { ctx, parsed: _parseSheetForEdit(d.content), library: {} };
    await _prefetchSheetLibraries(_sheetEditState);
    body.innerHTML = `<div class="sheet-edit">${_renderSheetEditor(_sheetEditState)}</div>`;
    actions.innerHTML = `<button class="sheet-btn sheet-btn-save" id="sheet-save">${t('v20.btnSaveSheet')}</button>`;
    ov.querySelector('#sheet-save').addEventListener('click', _saveSheetEdit);
  } else {
    _sheetEditState = null;
    body.innerHTML = `<div class="sheet-view md-body">${mdToHtmlBlock(_stripSheetHeader(d.content))}</div>`;
    actions.innerHTML = `<button class="sheet-btn" id="sheet-to-edit">${t('v20.editBtn')}</button>`;
    ov.querySelector('#sheet-to-edit').addEventListener('click', async () => await openSheetOverlay(ctx, 'edit'));
  }
}

async function _saveSheetEdit() {
  if (!_sheetEditState) return;
  const status = document.getElementById('sheet-modal-status');
  const btn = document.getElementById('sheet-save');
  btn.disabled = true; btn.textContent = t('v20.saving'); status.textContent = ''; status.className = 'sheet-modal-status';
  try {
    const md = _buildEditedSheet(_sheetEditState.parsed);
    const d = await fetch(_sheetApi(_sheetEditState.ctx).put,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: md }) }
    ).then(r => r.json());
    if (!d.ok) throw new Error(d.error || t('v20.errGeneric'));
    status.textContent = t('v20.savedStatus'); status.classList.add('ok');
    _sheetEditState.ctx.onSaved?.();
  } catch (e) { status.textContent = '✗ ' + e.message; status.classList.add('err'); }
  finally { btn.disabled = false; btn.textContent = t('v20.btnSaveSheet'); }
}

// Generate (or regenerate) a sheet for any context (character / module NPC).
async function _generateSheet(ctx, btn) {
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = t('v20.genLoading'); }
  try {
    const prefs = JSON.parse(localStorage.getItem('ai-feature-prefs') || '{}');
    const pref  = _getPref(prefs, 'sheet', 'claude');
    const d = await fetch(_sheetApi(ctx).gen,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: pref.provider, model: pref.model }) }
    ).then(r => r.json());
    if (!d.ok) throw Object.assign(new Error(d.error || t('v20.errGeneric')), { aiBody: d });
    ctx.onSaved?.();
    return true;
  } catch (e) { showAiError(e.aiBody || e, { operation: t('ais.featSheet') }); return false; }
  finally { if (btn) { btn.disabled = false; btn.textContent = old; } }
}

async function _diaryGenerate(charSlug) {
  const period = document.getElementById('diary-period').value.trim();
  if (!period) { _diaryMsg(t('v20.diaryPeriodPrompt'), false); return; }
  const btn = document.getElementById('diary-gen'); const old = btn.textContent;
  btn.disabled = true; btn.textContent = t('v20.genLoading'); _diaryMsg('');
  try {
    const featPrefs    = JSON.parse(localStorage.getItem('ai-feature-prefs') || '{}');
    const pref         = _getPref(featPrefs, 'prose', 'openrouter');
    const preferSource = pref.provider;
    const orModel      = _providerHasModel(preferSource) ? (pref.model || null) : null;
    const r = await fetch(`/api/characters/${encodeURIComponent(charSlug)}/diary/generate`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ period, session: document.getElementById('diary-session').value.trim(), hint: document.getElementById('diary-hint').value.trim(), preferSource, orModel }) }).then(r => r.json());
    if (r.error) { _diaryMsg(''); showAiError(r, { operation: t('ais.featProse') }); return; }
    document.getElementById('diary-text').value = r.text || '';
    _diaryMsg(t('v20.diaryGenerated', { source: r.source }));
  } catch (e) { _diaryMsg(t('v20.errPrefix', { msg: e.message }), false); }
  finally { btn.disabled = false; btn.textContent = old; }
}

async function _diarySave(charSlug) {
  const period = document.getElementById('diary-period').value.trim();
  const text   = document.getElementById('diary-text').value.trim();
  if (!period) { _diaryMsg(t('v20.diaryPeriodPrompt'), false); return; }
  if (!text)   { _diaryMsg(t('v20.diaryEmptyText'), false); return; }
  const btn = document.getElementById('diary-save'); const old = btn.textContent;
  btn.disabled = true; btn.textContent = '⏳…';
  try {
    const r = await fetch(`/api/characters/${encodeURIComponent(charSlug)}/diary`,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ period, session: document.getElementById('diary-session').value.trim(), text }) }).then(r => r.json());
    if (r.error) { _diaryMsg(r.error, false); return; }
    _diaryMsg(t('v20.savedStatus'));
    STATE.characters = []; await ensureCharsLoaded();
    const c = STATE.characters.find(ch => ch.slug === charSlug);
    const panel = document.querySelector('#char-detail-content [data-panel="diaries"]');
    if (panel && c) panel.innerHTML = renderDiaryList(c);
  } catch (e) { _diaryMsg(t('v20.errPrefix', { msg: e.message }), false); }
  finally { btn.disabled = false; btn.textContent = old; }
}

