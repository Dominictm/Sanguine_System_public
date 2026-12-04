'use strict';
// district.md build/parse — карточка Района (план 2026-08-02-city-creation-restructure,
// §5.1/§8: Город → Район → Локация, без «Округа» как уровня пути). Файл лежит внутри
// самой папки района, рядом со вложенными папками его локаций:
//   cities/<city>/locations/<rayon-slug>/district.md
//   cities/<city>/locations/<rayon-slug>/<loc-slug>/<loc-slug>.md
// Имя файла всегда буквально «district.md» (не слаг) — не совпадает с именем папки
// локации (у которой имя файла = слаг папки), поэтому легко отличить от карточки
// локации при обходе дерева. Единый источник для POST /api/cities/:slug/districts,
// PUT того же, tools/new_district.js и бэкофилл-миграции
// (tools/migrations/003_district_md_backfill.js) — как buildCityMd/cityScaffold для города.

const { sanitizeInlineText, sanitizeFreeformBody, unescapeFreeformBody } = require('./shared');

const DISTRICT_FILENAME = 'district.md';
const PLACEHOLDER = '⚠️ Требуется уточнение';

// Значение однострочного буллета карточки (bagreport-fixes FR5): перевод строки свернуть
// (иначе значение подделывает соседний буллет и затирает чужое поле при обратном чтении),
// «|» сложить в похожий знак — metaField ниже читает значение до первого «|».
const inlineValue = v => sanitizeInlineText(v).replace(/\|/g, '∣');

/**
 * Собирает содержимое district.md из полей формы/CLI.
 * @param {{name?: string, type?: string, sect?: string, clan?: string, description?: string}} fields
 * @returns {string} готовый Markdown district.md
 */
function buildDistrictMd(fields = {}) {
  const name        = inlineValue(fields.name) || 'Район';
  const type        = inlineValue(fields.type) || PLACEHOLDER;
  const sect        = inlineValue(fields.sect) || PLACEHOLDER;
  const clan        = inlineValue(fields.clan) || PLACEHOLDER;
  // «Описание» — многострочное поле (FR4): переводы строки сохраняем, но ведущий «#»
  // экранируем, иначе строка пользователя «## Подрайоны» читается как новый заголовок
  // и всё описание ниже неё теряется при следующем чтении.
  const description = sanitizeFreeformBody(String(fields.description || '').trim()) || PLACEHOLDER;
  return `# 🏘️ ${name}

- **Тип района:** ${type}
- **Влияние — Секта:** ${sect}
- **Влияние — Клан:** ${clan}

---

## 📝 Описание

${description}
`;
}

/**
 * Разбирает district.md обратно в структуру для формы редактирования/API.
 * @param {string} raw — содержимое district.md
 * @returns {{name: string, type: string, sect: string, clan: string, description: string}}
 */
function parseDistrictMd(raw) {
  const content = String(raw == null ? '' : raw).replace(/^﻿/, '').replace(/\r\n/g, '\n');

  // Name from # header (strip leading emoji / whitespace) — same convention as parseCharacter.
  // `.*` (не `.+`): район с односимвольным названием («Р») тоже имеет имя.
  const hm = content.match(/^#\s+[^\wЀ-ӿ]*([\wЀ-ӿ].*)$/m);
  const name = hm ? hm[1].trim() : '';

  // Значение ищется только в НАЧАЛЕ строки-буллета: иначе текст вида «**Влияние — Клан:** X»,
  // попавший внутрь значения другого поля, читался бы как это поле (bagreport-fixes FR5).
  // Конца строки в шаблоне НЕТ: старые карточки писали хвост через «|»
  // («- **Тип района:** жилой | тихий»), значение читается до первого «|» — как и раньше.
  // С якорем «$» такая строка не находилась вовсе, и PUT затирал поле заглушкой (код-ревью).
  function metaField(label) {
    const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = content.match(new RegExp(`^[-*]\\s*\\*\\*${esc}:\\*\\*[^\\S\\n]*([^|\\n]*)`, 'm'));
    return m ? m[1].trim() : '';
  }
  const type = metaField('Тип района');
  const sect = metaField('Влияние — Секта');
  const clan = metaField('Влияние — Клан');

  // «Описание» — последний раздел шаблона, поэтому читаем его ДО КОНЦА ФАЙЛА, а не до
  // следующего «## » (bagreport-fixes FR4, вариант B): так возвращается и уже потерянный
  // текст из карточек, где пользователь написал внутри описания свой заголовок. Экран,
  // поставленный при записи, снимаем — пользователь не должен видеть «\##».
  const descM = content.match(/## (?:📝\s+)?Описание[^\n]*\n([\s\S]*)$/i);
  const description = descM ? unescapeFreeformBody(descM[1]).trim() : '';

  const isPlaceholder = v => !v || v === PLACEHOLDER;
  return {
    name,
    type: isPlaceholder(type) ? '' : type,
    sect: isPlaceholder(sect) ? '' : sect,
    clan: isPlaceholder(clan) ? '' : clan,
    description: isPlaceholder(description) ? '' : description,
  };
}

module.exports = { DISTRICT_FILENAME, DISTRICT_PLACEHOLDER: PLACEHOLDER, buildDistrictMd, parseDistrictMd };
