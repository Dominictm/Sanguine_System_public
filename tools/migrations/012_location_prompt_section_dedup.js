'use strict';
// Карточки локаций: свести задвоенные разделы «## 🎨 Промт для генерации изображения» в один
// и дать ему метку «**GPT / DALL-E 3:**».
//
// Откуда взялось (spec doc/design/archive/bagreport-fixes-2026-11-26 FR2): шаблон новой локации писал
// блок промта БЕЗ метки, поэтому readPrompt его не видел, а writePrompt не находил, куда
// писать, и дописывал ещё один раздел — при каждом сохранении промта. Плюс регексп записи
// требовал непустое тело блока, так что раздел с пустым промтом не находился никогда. На
// реальных данных это дало карточки с двумя разделами подряд: в первом безметочное ограждение
// с плейсхолдером «[промт]», во втором — метка и пустое тело. Разбор при этом отдавал как
// промт кусок разметки, и он показывался пользователю в поле промта.
//
// Код вылечен (метка в шаблоне + `[\s\S]*?`/`(…)*` в writePrompt), но уже испорченные файлы
// чинить некому — это делает миграция.
//
// Что делает: среди разделов ВТОРОГО уровня «## 🎨 Промт …» оставляет один — предпочтительно
// тот, у которого есть метка и непустое тело; плейсхолдер «[промт]» в теле вычищает; если
// метки нет ни у одного, добавляет её оставшемуся. Карточку, в которой есть «### Образ …»,
// пропускает целиком: там несколько промтов — нормальный формат, и плоская сборка раздела
// их бы схлопнула (см. OBRAZ в scan()).
//
// Идемпотентна: после прогона раздел один и метка на месте, test() на нём false.

const HEADING = /^##\s+(?:🎨\s*)?Промт для генерации изображения\s*$/;
const GPT_LABEL = '**GPT / DALL-E 3:**';

// Разделы второго уровня с этим заголовком: [{ start, end }] по строкам, end — исключительно.
// Границей раздела считаем любой следующий заголовок (## или ###) либо конец файла.
function findSections(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!HEADING.test(lines[i])) continue;
    let end = i + 1;
    while (end < lines.length && !/^#{2,4}\s/.test(lines[end])) end++;
    out.push({ start: i, end });
  }
  return out;
}

const sectionText = (lines, s) => lines.slice(s.start, s.end).join('\n');

// Авторский текст раздела: всё, что НЕ заголовок, НЕ метка блока и НЕ ограждение кода
// с его телом. Пересборка ниже вырезает раздел целиком, поэтому такие строки нужно
// вернуть — иначе заметки автора внутри раздела (и всё, что стояло после него в конце
// файла) исчезали молча при старте сервера (код-ревью 2026-11-28).
function extraLines(lines, s) {
  const out = [];
  let inFence = false;
  for (let i = s.start + 1; i < s.end; i++) {
    const line = lines[i];
    if (/^```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (/^\*\*(?:GPT|Негативный промт)[^\n]*\*\*\s*:?\s*$/.test(line.trim())) continue;
    if (!line.trim()) continue;
    out.push(line);
  }
  return out;
}

// Тело внутри ограждения кода: '' если ограждения нет или оно пусто.
function fenceBody(text) {
  const m = text.match(/```[^\n]*\n([\s\S]*?)\n```/);
  return m ? m[1].trim() : '';
}

const isPlaceholder = body => !body || body === '[промт]';

const OBRAZ = /^#{3,4}\s+[^\n]*Образ/im;

function scan(text) {
  if (!/^>\s*\*\*Название:/m.test(text)) return null;   // только карточки локаций
  // Карточку с «### Образ …» не трогаем ВОВСЕ (код-ревью 2026-11-27): сборка ниже делает
  // раздел плоским — один блок с меткой, — поэтому образы схлопнулись бы в один. Хуже
  // того, у карточки, где раздел начинается сразу с «### Образ 1», раздел-заголовок
  // выглядел «без метки», и миграция вставляла перед образами пустой безымянный блок:
  // promptIndex всех образов съезжал на единицу, и запись промта уходила в чужой образ.
  if (OBRAZ.test(text)) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const sections = findSections(lines);
  if (!sections.length) return null;
  const broken = sections.length > 1
    || !sectionText(lines, sections[0]).includes(GPT_LABEL)
    || fenceBody(sectionText(lines, sections[0])) === '[промт]';
  return broken ? { lines, sections } : null;
}

module.exports = {
  description: 'карточки локаций: один раздел промта вместо задвоенных, с меткой «GPT / DALL-E 3»',

  test(text) {
    return !!scan(text);
  },

  migrate(text) {
    const found = scan(text);
    if (!found) return text;
    const { lines, sections } = found;

    // Какой раздел оставляем: с меткой и непустым телом → с непустым телом → с меткой → первый.
    const scored = sections.map(s => {
      const txt = sectionText(lines, s);
      const body = fenceBody(txt);
      return { s, txt, body, labeled: txt.includes(GPT_LABEL), filled: !isPlaceholder(body) };
    });
    const keep = scored.find(x => x.labeled && x.filled)
      || scored.find(x => x.filled)
      || scored.find(x => x.labeled)
      || scored[0];

    // Негативный блок мог оказаться в любом из разделов — сохраняем первый найденный.
    const negM = sections.map(s => sectionText(lines, s).match(/\*\*Негативный промт[^\n]*\*\*[:\s]*\n```[^\n]*\n([\s\S]*?)\n```/))
      .find(Boolean);
    const negBody = negM ? negM[1].trim() : null;

    const body = isPlaceholder(keep.body) ? '' : keep.body;
    // Авторские строки из ВСЕХ сводимых разделов — под собранным блоком, по порядку.
    const extra = sections.flatMap(s => extraLines(lines, s))
      .filter(l => l.trim() !== '[промт]');
    const rebuilt = [
      '## 🎨 Промт для генерации изображения',
      '',
      GPT_LABEL,
      '```',
      body,
      '```',
      ...(negBody === null ? [] : ['', '**Негативный промт (SD / Flux):**', '```', negBody, '```']),
      ...(extra.length ? ['', ...extra] : []),
    ];

    // Вырезаем все разделы (с конца, чтобы индексы не поехали) и ставим собранный на место первого.
    const out = lines.slice();
    for (const s of [...sections].reverse()) out.splice(s.start, s.end - s.start);
    out.splice(sections[0].start, 0, ...rebuilt);
    // Хвост файла: ровно один перевод строки в конце.
    return out.join('\n').replace(/\n*$/, '\n');
  },
};
