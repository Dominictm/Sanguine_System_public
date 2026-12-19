'use strict';
// Схлопывание задвоенных связей в секции «Отношения» карточки персонажа: собственная строка
// к человеку + пустая зеркальная строка «Имя — ↔ [Тип]» к тому же человеку.
//
// Откуда взялось: зеркальная синхронизация «Взаимно» (_syncMutualRelations в
// web/routes/characters.js) искала строку для обновления ТОЛЬКО среди взаимных связей цели.
// Если у цели уже была обычная, ею же написанная связь к этому персонажу, она не поднималась
// до взаимной — рядом дописывалась вторая строка на то же имя. У связи двух персонажей
// оказывалось два буллета: один с текстом, другой пустой со видом связи. Роут вылечен
// 2026-11-29 (поиск падает на обычную строку, если взаимной нет), но уже задвоенные
// карточки чинить некому — на живых данных Парижа таких четыре.
//
// Что делает: пустую зеркальную строку убирает, а её маркер ↔ и вид связи переносит на
// строку с текстом — остаётся один буллет «Имя — ↔ [Тип] описание». Текст описания не
// домысливается и не переписывается: он и есть то, что писал владелец карточки.
//
// Чего НЕ делает: не трогает две строки, у каждой из которых есть свой текст (это не след
// бага, а осознанная запись Рассказчика), и не трогает строки с несколькими целями через
// запятую — там непонятно, к какой из целей относится перенос.
//
// Идемпотентна: после прогона пустых зеркальных строк, у которых есть «пара» на то же имя,
// в карточке нет, и test() на ней false.

// `\r?\n` — карточка, правленная вручную в Windows-редакторе, может лежать с CRLF, а раннер
// миграций (в отличие от parseCharacter) переводы строк не нормализует: с литеральным `\n`
// такой файл молча пропускался бы. Свои переводы строк карточка сохраняет — ниже '\r'
// снимается при разборе строки и возвращается при сборке.
const REL_BLOCK = /- \*\*Отношения:\*\*\r?\n((?:[ \t]+- .+\r?\n?)+)/;

// Нормализация имени цели — та же, что в web/lib/parsers/character.js: markdown-ссылка
// сводится к подписи, пробелы по краям срезаются.
function normTarget(s) {
  return s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim();
}

// Разбор одного буллета секции. Возвращает null для строки, которую миграция не разбирает
// (нет « — », несколько целей через запятую) — такие остаются как есть.
function parseRow(line) {
  const indentMatch = line.match(/^([ \t]+-[ \t]*)/);
  if (!indentMatch) return null;
  const prefix = indentMatch[1];
  const cr = line.endsWith('\r');
  const clean = line.slice(prefix.length, cr ? -1 : undefined);
  const dash = clean.indexOf(' — ');
  if (dash === -1) return null;
  const rawTarget = clean.slice(0, dash);
  if (rawTarget.includes(',')) return null;
  let rest = clean.slice(dash + 3).trim();
  let mutual = false;
  if (rest.startsWith('↔')) { mutual = true; rest = rest.slice(1).trim(); }
  // `(?!\()` — описание, начинающееся markdown-ссылкой («[Тома](../toma/toma.md) её сир»),
  // видом связи НЕ считается. Иначе миграция принимала подпись ссылки за `[Тип]`, зеркальный
  // вид её перебивал, и от ссылки оставался висящий «(../toma/toma.md)» (код-ревью 2026-11-29).
  // Парсер карточки той же неоднозначностью только путает вид связи, а здесь строка
  // пересобирается — потеря была бы необратимой.
  const typeMatch = rest.match(/^\[([^\]]+)\](?!\()\s*(.*)$/);
  return {
    prefix, rawTarget, cr,
    target: normTarget(rawTarget),
    mutual,
    relType: typeMatch ? typeMatch[1].trim() : '',
    description: (typeMatch ? typeMatch[2] : rest).trim(),
  };
}

function serializeRow(r) {
  const body = r.relType ? `[${r.relType}] ${r.description}`.trim() : r.description;
  return `${r.prefix}${r.rawTarget} — ${r.mutual ? `↔ ${body}`.trim() : body}${r.cr ? '\r' : ''}`;
}

// Пары «пустое зеркало + строка с текстом» на одно имя. Возвращает { lines, merges } или null.
function scan(text) {
  const block = text.match(REL_BLOCK);
  if (!block) return null;
  const lines = block[1].split('\n');
  const rows = lines.map(parseRow);

  // Группируем по цели: решение принимается по ВСЕМ строкам на одно имя, а не по каждому
  // зеркалу отдельно. Иначе два пустых зеркала на одну цель сливались в одну и ту же строку,
  // и вид связи у неё решал порядок буллетов — побеждало последнее зеркало (код-ревью
  // 2026-11-29). Такая карточка неоднозначна: какое из двух зеркал настоящее, знает только
  // Рассказчик, и миграция её не трогает (а значит, и test() на ней false — иначе она
  // переписывала бы карточку на каждом старте сервера).
  const byTarget = new Map();
  rows.forEach((r, i) => {
    if (!r) return;
    if (!byTarget.has(r.target)) byTarget.set(r.target, { mirrors: [], keeps: [] });
    const g = byTarget.get(r.target);
    if (r.mutual && !r.description) g.mirrors.push(i); else if (r.description) g.keeps.push(i);
  });

  const merges = [];
  for (const { mirrors, keeps } of byTarget.values()) {
    if (mirrors.length !== 1 || !keeps.length) continue;
    merges.push({ dropIdx: mirrors[0], keepIdx: keeps[0], relType: rows[mirrors[0]].relType });
  }
  merges.sort((a, b) => a.dropIdx - b.dropIdx);
  if (!merges.length) return null;
  return { block, lines, rows, merges };
}

module.exports = {
  description: 'карточки персонажей: схлопнуть задвоенную связь (своя строка + пустое «↔ [Тип]» на то же имя)',

  test(text) {
    return !!scan(text);
  },

  migrate(text) {
    const found = scan(text);
    if (!found) return text;
    const { block, lines, rows, merges } = found;
    const dropped = new Set();
    for (const m of merges) {
      const keep = rows[m.keepIdx];
      keep.mutual = true;
      // Вид связи диктует вторая сторона (авто-пара) — у строки с текстом его обычно нет
      // вовсе, но если есть, зеркальный всё равно главнее: он пришёл от владельца связи.
      if (m.relType) keep.relType = m.relType;
      lines[m.keepIdx] = serializeRow(keep);
      dropped.add(m.dropIdx);
    }
    const nextLines = lines.filter((_, i) => !dropped.has(i));
    // Замена функцией, а не строкой: описание связи — пользовательский текст, в котором
    // могли оказаться `$&`/`$1`, и подстановочные последовательности replace его испортят.
    return text.replace(block[1], () => nextLines.join('\n'));
  },
};
