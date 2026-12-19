'use strict';
// Location card parsing. Extracted from parsers.js during the
// 2026-07-12 decomposition.

const { readPrompt, readPrompts, unescapeFreeformBody } = require('./shared');

// Граница раздела карточки — ТОТ ЖЕ набор, что у записи (routes/locations.js
// LOC_SECTION_END): заголовок 2-4 уровня, строка-разделитель «---» или конец файла.
// До 2026-11-27 чтение ждало только «\n## »/«\n---», поэтому последний раздел карточки
// (без хвостового разделителя) не читался вовсе, а «### » внутри раздела чтение
// пропускало, хотя запись на нём раздел заканчивала.
// ── Разделы карточки: ОДИН источник на чтение и запись ───────────────────────
// Заголовки разделов и граница раздела живут здесь, а routes/locations.js их
// импортирует. Пока у чтения и записи были свои наборы, они трижды расходились
// (код-ревью 2026-11-27/28): запись заканчивала раздел на «### », а чтение нет;
// чтение считало границей «----», а запись только «---»; запись видела
// «### 🎭 Атмосфера», а чтение требовало ровно «## ». Каждое расхождение означало
// одно и то же: панель показывает обрезанный текст, а следующее сохранение дописывает
// его поверх — с потерей хвоста раздела.
//
// Эмодзи необязательны: карточки Парижа старше шаблона и местами без них.
// ВАЖНО: в этих регекспах нельзя «\b» после кириллицы — в JS это граница ASCII-слова,
// после «Атмосфера» она не срабатывает, и раздел не находится вовсе.
const LOC_HEADING = {
  atmosphere: /^#{2,4}\s+(?:🎭\s*)?Атмосфера/i,
  sensory:    /^#{2,4}\s+(?:👁️?\s*)?Сенсорная палитра/i,
  vtm:        /^#{2,4}\s+(?:🩸\s*)?(?:VtM|Контекст)/i,
  keyPoints:  /^#{2,4}\s+(?:🗺️?\s*)?Ключевые точки/i,
  hooks:      /^#{2,4}\s+(?:🪝\s*)?(?:Сценарные крючки|Крючки|\d+\s+крючка?)/i,
};

// Конец раздела: следующий заголовок 2–4 уровня, строка-разделитель (3+ дефиса и больше
// ничего) или конец файла. Строка «--- ночью ---» разделителем НЕ считается — это текст
// автора. Разделитель таблицы («|---|---|») под шаблон не попадает: он начинается с «|».
const LOC_SECTION_END = /^(?:#{2,4}\s|-{3,}\s*$)/;

/**
 * Строки раздела: индекс строки заголовка и индекс первой строки за разделом.
 * @param {string} card содержимое карточки
 * @param {RegExp} headingRe запись из LOC_HEADING
 * @returns {{lines: string[], start: number, end: number}|null} null — раздела нет
 */
function locSectionSpan(card, headingRe) {
  const lines = String(card == null ? '' : card).split('\n');
  const start = lines.findIndex(l => headingRe.test(l));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !LOC_SECTION_END.test(lines[end])) end++;
  return { lines, start, end };
}

/**
 * Тело раздела как есть (без обрезки по краям — её делает вызывающий), либо null.
 * @param {string} card @param {RegExp} headingRe
 * @returns {string|null}
 */
function readLocSectionBody(card, headingRe) {
  const span = locSectionSpan(card, headingRe);
  return span ? span.lines.slice(span.start + 1, span.end).join('\n') : null;
}

// ── Списочные поля («Контроль», «Присутствие», «Фракции») ───────────────────────────────
/**
 * Делит значение метаполя на элементы по «,» и «;» вне круглых скобок: старые карточки
 * хранят пояснения в скобках («Сеттиты (клубы, бары), Анархи (улицы)»). Плейсхолдеры
 * шаблона («[фракция]») и прочерки элементами не считаются.
 * @param {string|null|undefined} raw
 * @returns {string[]}
 */
function splitMetaList(raw) {
  const out = [];
  let depth = 0, cur = '';
  for (const ch of String(raw == null ? '' : raw)) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if ((ch === ',' || ch === ';') && depth === 0) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map(t => t.trim()).filter(t => t && !/^\[.*\]$/.test(t) && !/^[-–—]+$/.test(t));
}

/**
 * Глушит «,» и «;» внутри элемента — но только НА ВЕРХНЕМ УРОВНЕ, там же, где их видит
 * разделителями `splitMetaList`. Запятая внутри скобок — часть пояснения («Носферату
 * (транспортная сеть, наблюдение)»), и глушить её нельзя: круг «прочитали — записали»
 * портил бы значение, которого пользователь не касался (bagReport 2026-11-19).
 * Незакрытая скобка закрывается: иначе при следующем чтении элемент утянет в себя соседей
 * по списку (`splitMetaList` внутри скобок не режет). Лишняя закрывающая безопасна — обе
 * функции считают глубину одинаково и ниже нуля не уходят.
 * @param {string} s
 * @returns {string}
 */
function _muteListSeparators(s) {
  let depth = 0, out = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    out += ((ch === ',' || ch === ';') && depth === 0) ? ' ' : ch;
  }
  return depth > 0 ? out + ')'.repeat(depth) : out;
}

/**
 * Собирает значение списочного метаполя для записи в строку метаданных. Внутри элемента
 * «,» и «;» верхнего уровня глушатся (они — разделители списка), «|» заменяется всегда
 * (разделитель полей строки метаданных).
 * @param {string[]} items
 * @returns {string}
 */
function joinMetaList(items) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(items) ? items : []) {
    const t = _muteListSeparators(String(raw == null ? '' : raw).replace(/[\r\n]+/g, ' '))
      .replace(/\|/g, '∣').replace(/\s+/g, ' ').trim();
    const k = t.toLowerCase();
    if (!t || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out.join(', ');
}

// ── Location card parser ─────────────────────────────────────────────────────
/**
 * Разбирает Markdown-карточку локации в плоскую структуру для API/фронтенда.
 * Тот же источник истины, которым парсится и сохранённая карточка, и сырой
 * AI-сгенерированный текст (см. `POST /api/locations/parse-generated`).
 * @param {string} rawContent — содержимое `<slug>.md` (или сырой сгенерированный текст той же структуры)
 * @param {string} folderName — имя папки локации (кладётся в `slug`)
 * @returns {{slug: string, title?: string, subtype?: string, district?: string, neighborhood?: string,
 *   address?: string, zone?: string, dangerLevel?: string, control?: string, presence?: string,
 *   controlList: string[], presenceList: string[], factionList: string[], atmosphere?: string,
 *   sensoryPalette: {channel: string, value: string}[], locStatus?: string, faction?: string,
 *   figures?: string, threats?: string, masquerade?: string, masqueradeLevel: 'low'|'medium'|'high'|'unknown',
 *   vtmText?: string, hooks: string[], keyPoints: {place: string, desc: string}[],
 *   imagePrompt?: string, negativePrompt?: string,
 *   imagePrompts: {title: string, value: string}[], negativePrompts: {title: string, value: string}[]}}
 */
function parseLocation(rawContent, folderName) {
  const content = rawContent.replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const loc = { slug: folderName };

  const hm = content.match(/^#\s+(.+)$/m);
  if (hm) loc.title = hm[1].trim();

  // Parse any **Label:** value | or end-of-line pattern
  function metaField(label) {
    const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // [^\\S\\n]* — пробелы без перевода строки: пустое последнее поле («… | **Контроль:** ») не должно
    // захватывать следующую строку карточки («---») как своё значение (Б21).
    const m = content.match(new RegExp(`\\*\\*${esc}:\\*\\*[^\\S\\n]*([^|\\n]+?)(?=[^\\S\\n]*\\||[^\\S\\n]*\\n|[^\\S\\n]*$)`, 'm'));
    return m ? m[1].trim() : null;
  }

  loc.subtype      = metaField('Название');
  loc.district     = metaField('Район');
  loc.neighborhood = metaField('Дополнение к адресу');
  loc.address      = metaField('Адрес');
  loc.zone         = metaField('Зона');
  loc.dangerLevel  = metaField('Опасность');
  loc.control      = metaField('Контроль');
  // «Присутствие» (линейки) и списочный вид «Контроля» — спека influence-charts-2026-11-16 §6.
  // loc.control остаётся строкой: на неё опираются поиск и свободная генерация.
  loc.presence     = metaField('Присутствие');
  loc.controlList  = splitMetaList(loc.control);
  loc.presenceList = splitMetaList(loc.presence);
  // «Частный домен» (2026-08-06, план «карточка локации» §3.4) — чекбокс на VtM-
  // вкладке: переключает, что хранит поле «Фракция» (loc.faction) — название фракции
  // или имя персонажа-хозяина. Само поле faction парсер не различает (просто текст).
  loc.privateDomain = /^да$/i.test(metaField('Частный домен') || '');

  // Atmosphere — emoji and exact wording optional
  // Тело раздела — от конца строки заголовка: при пустом разделе захват пуст, а не «следующий
  // заголовок с таблицей» (раньше `\n+` съедал перевод строки перед «## …», и граница терялась).
  const atmBody = readLocSectionBody(content, LOC_HEADING.atmosphere);
  if (atmBody !== null) loc.atmosphere = unescapeFreeformBody(atmBody).trim();

  // Sensory palette — raw table text.
  // Канал с пустым значением — это канал, который ждёт заполнения, а не отсутствие канала:
  // такие строки раньше выбрасывались, и интерфейс терял их из списка. Из-за этого правка
  // вкладки «Сенсорика» в только что созданной локации отбивалась сервером — клиент отправлял
  // таблицу без каналов, которых он не видел (баг-репорт 2026-11-25).
  // Отсекаем только служебные строки таблицы: разделитель (|---|---|, |:-|-:|) и шапку
  // («Канал | Описание», «Чувство | Деталь» — в данных 19 таких строк, настоящих каналов без
  // `**` нет; шапку узнаём по подписи и отсутствию выделения, чтобы не съесть рукописный канал).
  const SENS_SEPARATOR_RE = /^[\s\-:]*$/;
  const SENS_HEADER_CHANNEL_RE = /^(канал|канал ощущений|чувство|ощущение|channel|sense)$/i;
  const SENS_HEADER_VALUE_RE = /^(деталь|описание|detail|description)?$/i;
  const sensBody = readLocSectionBody(content, LOC_HEADING.sensory);
  if (sensBody !== null) {
    loc.sensoryPalette = (sensBody.match(/^\|[^|\n]+\|[^|\n]*\|/gm) || [])
      .map(r => {
        const raw = r.split('|').slice(1, -1);
        const cells = raw.map(c => c.replace(/\*\*/g, '').trim());
        return { channel: cells[0] || '', value: cells[1] || '', bold: /\*\*/.test(raw[0] || '') };
      })
      .filter(r => r.channel
        && !(SENS_SEPARATOR_RE.test(r.channel) && SENS_SEPARATOR_RE.test(r.value))
        && !(!r.bold && SENS_HEADER_CHANNEL_RE.test(r.channel) && SENS_HEADER_VALUE_RE.test(r.value)))
      .map(({ channel, value }) => ({ channel, value }));
  } else {
    loc.sensoryPalette = [];
  }

  // VtM table fields
  for (const [label, key] of [
    ['Статус',            'locStatus'],
    ['Фракция',           'faction'],
    ['Постоянные фигуры', 'figures'],
    ['Угрозы',            'threats'],
    ['Маскарад',          'masquerade'],
  ]) {
    const m = content.match(new RegExp(`\\|\\s*\\*\\*${label}\\*\\*\\s*\\|\\s*([^|\\n]+)\\|`));
    if (m) loc[key] = m[1].trim();
  }

  // VtM section — prose only (strip table rows, separator lines, Маскарад inline)
  const vtmBody = readLocSectionBody(content, LOC_HEADING.vtm);
  if (vtmBody !== null) {
    const prose = unescapeFreeformBody(vtmBody)
      .split('\n')
      .filter(l => !l.startsWith('|'))
      .join('\n')
      .replace(/\*\*Маскарад:\*\*[^\n]*/g, '')
      .trim();
    if (prose) loc.vtmText = prose;
  }

  // Masquerade from inline bold if not found in table
  if (!loc.masquerade) {
    const maqInline = content.match(/\*\*Маскарад:\*\*\s*([^\n]+)/);
    if (maqInline) loc.masquerade = maqInline[1].trim();
  }

  // «Фракции» — та же строка таблицы «Фракция», прочитанная списком. При «Частном домене»
  // в ней имя хозяина, а не фракции: список пуст, строка loc.faction остаётся как есть.
  loc.factionList = loc.privateDomain ? [] : splitMetaList(loc.faction);

  const maq = loc.masquerade || '';
  loc.masqueradeLevel = maq.includes('🟢') ? 'low' : maq.includes('🟡') ? 'medium' : maq.includes('🔴') ? 'high' : 'unknown';

  // Hooks — emoji, numbering and heading text optional
  const hooksBody = readLocSectionBody(content, LOC_HEADING.hooks);
  loc.hooks = hooksBody === null
    ? []
    : (hooksBody.match(/^\d+\..+$/gm) || []).map(h => h.replace(/^\d+\.\s*/, '').trim());

  // Key points table (## Ключевые точки...)
  const keyBody = readLocSectionBody(content, LOC_HEADING.keyPoints);
  if (keyBody !== null) {
    loc.keyPoints = (keyBody.match(/^\|[^|\n]+\|[^|\n]+\|/gm) || [])
      .filter(r => !r.match(/[-]{3}/) && !r.match(/^\|\s*\*?\*?(?:Место|Place|Параметр)\*?\*?\s*\|/i))
      .map(r => {
        const cells = r.split('|').slice(1, -1).map(c => c.replace(/\*\*/g, '').trim());
        return { place: cells[0], desc: cells[1] };
      })
      .filter(r => r.place);
  } else {
    loc.keyPoints = [];
  }

  // Image prompts (handles both card formats — see readPrompt)
  const imgPM = readPrompt(content, 'image');
  if (imgPM !== undefined) loc.imagePrompt = imgPM;
  const negPM = readPrompt(content, 'negative');
  if (negPM !== undefined) loc.negativePrompt = negPM;

  // Все «Образы» карточки (location-image-quality FR4): imagePrompt/negativePrompt остаются первым
  // блоком ради совместимости, а выбор «Образа» перед генерацией работает по этим спискам.
  // negativePrompts выровнен по imagePrompts: i-й негатив — негатив i-го «Образа» (пустой, если
  // в этом блоке негатива нет), поэтому вызывающему не нужно сопоставлять заголовки самому.
  // Сопоставление — строго по заголовку блока, включая пустой (промт до первого «Образа»):
  // по порядку нельзя, списки фильтруются независимо — у «Образа» без негатива его место в
  // списке негативов занял бы следующий блок, и безымянный промт получил бы чужой негатив.
  loc.imagePrompts = readPrompts(content, 'image');
  const negByTitle = readPrompts(content, 'negative');
  loc.negativePrompts = loc.imagePrompts.map(p => {
    const hit = negByTitle.find(n => n.title === p.title);
    return { title: p.title, value: hit ? hit.value : '' };
  });

  return loc;
}

module.exports = {
  parseLocation, splitMetaList, joinMetaList,
  // Общие для чтения и записи (их импортирует routes/locations.js).
  LOC_HEADING, LOC_SECTION_END, locSectionSpan, readLocSectionBody,
};
