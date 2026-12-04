'use strict';
// Cross-domain helpers used by 3+ parser domains (city/character/location/
// chronicle/threads) -- extracted from parsers.js during the 2026-07-12
// decomposition (doc/audit/2026-07-12-project-status-report.md).

const RU_MONTHS_NOM = [
  'Январь','Февраль','Март','Апрель','Май','Июнь',
  'Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь',
];

// ── Slug generation ──────────────────────────────────────────────────────────
// SINGLE SOURCE OF TRUTH for RU→ASCII folder slugs across server.js, tools/*.js
// and the test suite. The browser copy in public/scripts.js must mirror
// CYRILLIC_TR exactly — a unit test enforces that parity.
const CYRILLIC_TR = {
  а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'e',ж:'zh',з:'z',и:'i',й:'y',к:'k',
  л:'l',м:'m',н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'h',ц:'ts',
  ч:'ch',ш:'sh',щ:'sch',ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya',
};
// Latin letters that DON'T decompose under NFKD (so the diacritic strip can't reach
// them) — folded explicitly so international city names slug cleanly (Düsseldorf→
// dusseldorf, Şanlıurfa→sanliurfa, Malmö→malmo). Mirrored in scripts.js (_LATIN_TR).
const LATIN_TR = { ø:'o', ł:'l', đ:'d', ı:'i', ß:'ss', æ:'ae', œ:'oe', þ:'th', ð:'d' };
/**
 * @param {string} s — произвольная строка (кириллица/латиница/эмодзи)
 * @returns {string} ASCII-слаг: только `[a-z0-9_]`, без ведущих/двойных `_`
 */
function slugify(s) {
  return String(s == null ? '' : s).toLowerCase()
    // Cyrillic first (NFKD would split й→и+◌̆ and corrupt it), then fold Latin diacritics.
    .split('').map(c => CYRILLIC_TR[c] !== undefined ? CYRILLIC_TR[c] : c).join('')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .split('').map(c => LATIN_TR[c] !== undefined ? LATIN_TR[c] : c).join('')
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/_+/g, '_');
}

// Thread status display strings keyed by slug
const THREAD_STATUS = {
  active:     '🔴 Активна',
  background: '🟡 Фоновая',
  closed:     '🟢 Закрыта',
  abandoned:  '⚫ Заброшена',
};

// ── Image prompts ──────────────────────────────────────────────────────────────
// Two canonical layouts in VTM cards:
//   A) "indented"  — character cards: bullet label + indented continuation lines
//        - **🎨 Промт для генерации изображения:**
//          [Блок] …
//        - **🚫 Негативный промт:**
//          …
//   B) "fenced"    — location cards: bold label + ``` code block
//        **GPT / DALL-E 3:**
//        ```
//        …
//        ```
//        **Негативный промт (SD / Flux):**
//        ```
//        …
//        ```
/**
 * @param {string} content — Markdown карточки (персонаж или локация)
 * @param {'image'|'negative'} which — какой из двух промтов читать
 * @returns {string|undefined} текст промта, либо undefined если секция отсутствует
 */
function readPrompt(content, which) {
  // Format B (fenced) — absent in character cards (no code fences there)
  const fenceLabel = which === 'negative' ? 'Негативный промт' : 'GPT';
  const fenced = content.match(
    // `*?` — пустой блок промта тоже блок: чтение и запись должны видеть одно и то же,
    // иначе шаблонная карточка читается как «промта нет» (bagreport-fixes FR2).
    new RegExp('\\*\\*' + fenceLabel + '[^*\\n]*\\*\\*[:\\s]*\\n```[^\\n]*\\n([\\s\\S]*?)\\n```')
  );
  if (fenced) return fenced[1].trim();

  // Format A (indented bullet block)
  const bulletLabel = which === 'negative' ? 'Негативный промт' : 'Промт для генерации';
  const indented = content.match(
    new RegExp('- \\*\\*[^*]*' + bulletLabel + '[^*]*\\*\\*[^\\n]*\\n((?:[ \\t]+[^\\n]+\\n?)*)')
  );
  if (indented) return indented[1].replace(/^[ \t]+/gm, '').trim();
  return undefined;
}

/**
 * Все промты карточки, а не только первый (location-image-quality FR4). Карточка локации
 * держит несколько блоков «### Образ N — …», в каждом свой позитив и свой негатив; readPrompt
 * возвращает первый найденный и остаётся для совместимости.
 *
 * Разбор идёт по заголовкам 3–4 уровня: промт достаётся из тела своего «Образа», поэтому
 * позитивы и негативы соотносятся по заголовку, а не по порядку в файле. Промт до первого
 * такого заголовка (шаблонная карточка, карточка персонажа Format A) тоже попадает в список —
 * первым элементом с пустым заголовком, иначе смешанная карточка потеряла бы его.
 * Порядок — как в файле, поэтому первый элемент всегда совпадает с readPrompt.
 *
 * @param {string} content — Markdown карточки
 * @param {'image'|'negative'} which — какой из двух промтов читать
 * @returns {{title: string, value: string}[]} по элементу на «Образ»; пусто, если промтов нет
 */
function readPrompts(content, which) {
  // split с одной группой захвата даёт [до заголовков, заголовок, тело, заголовок, тело, …]:
  // тела стоят на чётных местах, заголовок тела — на предыдущем.
  const parts = String(content || '').split(/^(#{3,4}[ \t]+.+)$/m);
  const out = [];
  for (let i = 0; i < parts.length; i += 2) {
    const value = readPrompt(parts[i] || '', which);
    if (value !== undefined) out.push({ title: i ? parts[i - 1].replace(/^#+[ \t]+/, '').trim() : '', value });
  }
  return out;
}

/**
 * @param {string} card — исходный Markdown карточки
 * @param {'image'|'negative'} which — какой промт записать
 * @param {string} rawValue — новый текст промта
 * @param {'fenced'|'indented'} format — layout карточки (locations → 'fenced', characters → 'indented')
 * @param {number} [index] — номер «Образа» в нумерации `readPrompts(card, 'image')` (только для
 *   'fenced'). 0 — как раньше: правится первый подходящий блок карточки. Больше нуля — пишем
 *   внутрь соответствующего раздела «### Образ …»: иначе кнопка промта всегда переписывала
 *   первый образ, даже когда рисуется третий (баг-репорт 2026-11-23). Такого образа нет —
 *   карточка возвращается без изменений, диапазон проверяет роут.
 * @returns {string} обновлённый Markdown карточки (существующая секция заменена, либо вставлена новая)
 */
function writePrompt(card, which, rawValue, format, index = 0) {
  const value = String(rawValue).trim();
  if (format === 'fenced' && index > 0) {
    // Разбивка та же, что в readPrompts: тела разделов стоят на чётных местах. Считаем только
    // разделы с «Образом» (позитивным промтом) — нумерация совпадает с `loc.imagePrompts`,
    // по которой клиент и выбирает, что рисовать и что править. Отсутствующий негатив сдвинул
    // бы запись в чужой раздел, поэтому ориентируемся на позитив.
    const parts = String(card).split(/^(#{3,4}[ \t]+.+)$/m);
    let n = -1;
    for (let i = 0; i < parts.length; i += 2) {
      if (readPrompt(parts[i] || '', 'image') === undefined) continue;
      if (++n !== index) continue;
      parts[i] = writePrompt(parts[i], which, value, 'fenced', 0);
      return parts.join('');
    }
    return card;
  }
  if (format === 'fenced') {
    const label = which === 'negative' ? 'Негативный промт' : 'GPT';
    // `[\s\S]*?` (а не `+?`): блок с ПУСТЫМ промтом — существующий блок, а не «блока нет».
    // С `+?` он не находился никогда, и каждая запись пустого значения дописывала в карточку
    // ещё один раздел «## 🎨 Промт …», а разбор начинал отдавать как промт кусок разметки
    // (spec doc/design/archive/bagreport-fixes-2026-11-26 FR2).
    const re = new RegExp('(\\*\\*' + label + '[^*\\n]*\\*\\*[:\\s]*\\n```[^\\n]*\\n)([\\s\\S]*?)(\\n```)');
    if (re.test(card)) return card.replace(re, (_, pre, _old, post) => `${pre}${value}${post}`);
    if (which === 'negative') {
      const lastFence = card.lastIndexOf('```');
      const block = `\n\n**Негативный промт (SD / Flux):**\n\`\`\`\n${value}\n\`\`\``;
      if (lastFence !== -1) {
        const at = lastFence + 3;
        return card.slice(0, at) + block + card.slice(at);
      }
      return card + block + '\n';
    }
    return card + `\n\n## 🎨 Промт для генерации изображения\n\n**GPT / DALL-E 3:**\n\`\`\`\n${value}\n\`\`\`\n`;
  }
  // format === 'indented' (character cards)
  const label    = which === 'negative' ? 'Негативный промт' : 'Промт для генерации';
  const indented = value.split('\n').map(l => l.trim() ? '  ' + l.trim() : '').join('\n');
  // `(…)*`, а не `(…)+`: буллет без отступленных строк — существующий блок с пустым
  // значением. С `+` запись пустого промта не находила его и дописывала ещё один буллет
  // при каждом сохранении (spec doc/design/archive/bagreport-fixes-2026-11-26 FR3).
  const re = new RegExp('(-\\s*\\*\\*[^*]*' + label + '[^*]*\\*\\*[^\\n]*\\n)((?:[ \\t]+[^\\n]+\\n?)*)');
  // Текст промта в строке-замене отдал бы «$&»/«$1» движку регулярок (bagReport 2026-11-20).
  // Пустое значение — ничего под буллетом: с `${indented}\n` каждая запись добавляла
  // по пустой строке (4 сохранения — 4 строки), и «прочитал → записал» перестал давать
  // побайтово тот же файл (код-ревью 2026-11-27).
  if (re.test(card)) return card.replace(re, (_, lbl) => `${lbl}${indented ? indented + '\n' : ''}`);

  // Block absent → insert a fresh bullet (mirrors 'fenced' behaviour, which also appends).
  // Place it just before the trailing "--- / ## 🖼️ Изображения" block; else append at end.
  const bulletLabel = which === 'negative'
    ? '- **🚫 Негативный промт:**'
    : '- **🎨 Промт для генерации изображения:**';
  const block = `${bulletLabel}\n${indented}\n`;
  const tail  = card.match(/\n+---\s*\n+##\s+🖼/);
  if (tail) return card.slice(0, tail.index) + '\n' + block + card.slice(tail.index);
  return card.replace(/\s*$/, '\n') + block;
}

// ── Поле-буллет карточки справочника Библиотеки ───────────────────────────────
/**
 * Значение буллета «- **Метка:** значение» в карточке справочника (`system/library/**`).
 *
 * Единственная копия на восемь парсеров (`clans`, `disciplines`, `lineage-levels`, `paths`,
 * `psychics`, `rituals`, `sects`, `titles`) — раньше функция была скопирована в каждый, и в
 * каждом сидела одна и та же ловушка: `\s*(.+)$` (где `\s` включает перевод строки) у ПУСТОГО
 * буллета захватывал следующую строку файла. Авторская дисциплина без «Клан / принадлежность»
 * читалась как `clans: "- **Источник:** Книга, с. 1"`, и разметка попадала в интерфейс
 * (bagreport-fixes FR7; тот же класс, что Б21 в парсере локаций).
 *
 * `[^\S\n]*` — пробелы без перевода строки; `[^\n]*` — пустое значение допустимо.
 * @param {string} content — содержимое `.md`-карточки справочника
 * @param {string} label — подпись буллета без «**» и «:»
 * @returns {string|null} значение (возможно пустое) либо null, если буллета нет
 */
function libField(content, label) {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = String(content || '').match(new RegExp(`^[-*]\\s*\\*\\*${esc}\\s*:\\*\\*[^\\S\\n]*([^\\n]*)$`, 'm'));
  return m ? m[1].trim() : null;
}

// ── Dates / periods ────────────────────────────────────────────────────────────
/**
 * @param {string} period — `'ГГГГ-ММ'` (имя файла дневника) или `'retrospective'`
 * @returns {string} читаемая метка на русском («Март 2010», «Ретроспектива») — либо исходная строка как есть
 */
function periodLabel(period) {
  const m = String(period || '').match(/^(\d{4})-(\d{2})$/);
  if (m) return `${RU_MONTHS_NOM[parseInt(m[2]) - 1] || m[2]} ${m[1]}`;
  if (period === 'retrospective') return 'Ретроспектива';
  return String(period || '');
}

// ── Free-text vs. storage-format structure ───────────────────────────────────
// A recurring bug class (FIX-2, doc/audit/2026-07-28-fix-plan.md): user-typed
// free text written verbatim into a markdown structure the app later re-parses
// can be silently promoted into a fake record — a stray '\n' turns into an
// orphaned bullet, a '|' shifts an entire pipe-table row, a '## '/'### ' line
// fabricates a whole new heading-delimited entry (session/scene note). These
// three helpers are the single point of normalization for each case — call the
// matching one at every write site that inserts free text into that shape.

/** Bullet-list item / single-line field value — collapses embedded newlines so
 * the text can never masquerade as a second, differently-indented list line. */
function sanitizeInlineText(s) {
  return String(s == null ? '' : s).replace(/\r\n?/g, '\n').replace(/\n+/g, ' ').trim();
}

/** Multi-line indented card field block — `- **label:**` followed by
 * indented continuation lines. Used for free-text fields (e.g. «Биография»)
 * so paragraph breaks survive a save/reload cycle:
 *
 *   - **Биография:**
 *     первая строка
 *     вторая строка
 */
function _fieldLabelEsc(label) {
  return String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Read every indented line after `- **label:**` up to the next field /
 * divider / heading, or EOF. Empty lines inside the block are preserved.
 * Returns joined text or undefined when absent. */
function readFieldBlock(content, label) {
  const marker = `- **${_fieldLabelEsc(label)}:**`;
  // _fieldLabelEsc escapes regex metachars, but the marker itself is a literal
  // string here, so use startsWith (label can't contain a newline).
  const lines = content.split('\n');
  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(marker)) { startIdx = i; break; }
  }
  if (startIdx === -1) return undefined;
  const blockLines = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    // blank line or indented line → still part of the block
    if (l === '' || /^[ \t]/.test(l)) { blockLines.push(l); continue; }
    // non-indented line: a new field, a divider, or a heading ends the block
    if (/^- \*\*/.test(l) || /^## /.test(l) || /^---/.test(l)) break;
    break;
  }
  return blockLines.map(l => l.replace(/^[ \t]+/, '')).join('\n').replace(/\n+$/, '');
}

/** Replace (or append) an indented block for `- **label:**`. */
function writeFieldBlock(card, label, rawValue) {
  const value = String(rawValue == null ? '' : rawValue).replace(/\r\n?/g, '\n');
  const indented = value.split('\n').map(l => (l ? '  ' + l : '')).join('\n');
  const esc = _fieldLabelEsc(label);
  // 1) block followed by another field / divider / heading
  let re = new RegExp(`^(- \\*\\*${esc}:\\*\\*)[ \\t]*\\n([\\s\\S]*?)(?=\\n- \\*\\*|\\n## |\\n---)`, 'm');
  let m = card.match(re);
  // 2) block at end of file (nothing after it)
  if (!m) {
    re = new RegExp(`^(- \\*\\*${esc}:\\*\\*)[ \\t]*\\n([\\s\\S]*)$`, 'm');
    m = card.match(re);
  }
  if (m) {
    return card.replace(m[0], m[1] + '\n' + indented + '\n');
  }
  // 0) single-line legacy field "- **label:** value" → convert to indented block
  const singleRe = new RegExp(`^(- \\*\\*${esc}:\\*\\*)[ \\t]+(.+)$`, 'm');
  const sm = card.match(singleRe);
  if (sm) {
    return card.replace(sm[0], sm[1] + '\n' + indented + '\n');
  }
  const block = `- **${label}:**\n${indented}\n`;
  const tail = card.match(/\n+---\s*\n+##\s+🖼/);
  if (tail) return card.slice(0, tail.index) + '\n' + block + card.slice(tail.index);
  return card.replace(/\s*$/, '\n') + block;
}

/** Pipe-table cell — escape/unescape '|' around the table read/write boundary
 * (call escape in the row serializer, unescape in the row splitter) so a cell
 * value containing '|' can't shift every following column. Uses an HTML-entity
 * placeholder (not a backslash) so the existing naive `split('|')` stays correct
 * with no lookbehind/escaping-aware split logic needed. */
function escapeTableCell(s) { return String(s == null ? '' : s).replace(/\|/g, '&#124;'); }
function unescapeTableCell(s) { return String(s == null ? '' : s).replace(/&#124;/g, '|'); }

/** Multi-line freeform body (session log entry, scene note) that a caller later
 * re-splits on lines starting with '#'/'##'/'###' — escapes a leading '#' on any
 * line of the body so pasted/typed text can't fabricate a fake record boundary
 * on the next parse. Escaping (not stripping) preserves the author's text as
 * closely as possible — pair with unescapeFreeformBody wherever the body is read
 * back for display/editing, so the person who typed it never sees the backslash.
 *
 * `opts.rules` — ещё и строка-разделитель («---», «----»): её считают границей раздела
 * карточки локации (routes/locations.js LOC_SECTION_END, parsers/location.js), поэтому
 * без экрана «---» в тексте «Атмосферы» обрывал раздел при чтении, а первая же правка
 * этого раздела затирала хвост (баг-репорт 2026-11-27). Там, где границей служат только
 * заголовки (модули, описания Библиотеки), флаг не нужен — лишний экран в данных.
 * @param {string} s
 * @param {{rules?: boolean}} [opts]
 */
function sanitizeFreeformBody(s, opts = {}) {
  const rules = opts && opts.rules === true;
  return String(s == null ? '' : s).replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => (/^#+\s/.test(line) || (rules && /^-{3,}\s*$/.test(line))) ? '\\' + line : line)
    .join('\n');
}
// Снимает экран обоих видов независимо от того, с каким флагом его ставили: читающая
// сторона не знает, какой каллер писал файл, а «\---» в начале строки иначе не возникает.
function unescapeFreeformBody(s) {
  return String(s == null ? '' : s).replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => (/^\\#+\s/.test(line) || /^\\-{3,}\s*$/.test(line)) ? line.slice(1) : line)
    .join('\n');
}

// ── Markdown link helpers ────────────────────────────────────────────────────
/** @param {string} s @returns {{text: string, href: string}[]} все `[text](href)` в строке */
function mdExtractLinks(s) {
  const out = [];
  const re = /\[([^\]]+)\]\(([^)]+)\)/g;
  let m;
  while ((m = re.exec(s)) !== null) out.push({ text: m[1].trim(), href: m[2].trim() });
  return out;
}
/** @param {string} s @returns {string} тот же текст, но `[text](href)` → `text` */
function mdStripLinks(s) { return s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'); }
/** @param {string} s @returns {string} без ссылок, `**bold**`, ведущего маркера списка */
function mdStripInline(s) { return mdStripLinks(s).replace(/\*\*/g, '').replace(/^\s*[-•]\s*/, '').trim(); }

module.exports = {
  RU_MONTHS_NOM, CYRILLIC_TR, LATIN_TR, slugify,
  THREAD_STATUS, readPrompt, readPrompts, writePrompt, periodLabel, libField,
  mdExtractLinks, mdStripLinks, mdStripInline,
  sanitizeInlineText, escapeTableCell, unescapeTableCell, sanitizeFreeformBody, unescapeFreeformBody,
  readFieldBlock, writeFieldBlock,
};
