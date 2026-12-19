'use strict';
const express = require('express');
const { withFileLock } = require('../../lib/mutex');
const {
  path, fs, serverError, aiRateLimit,
  ROOT, cityDir, charsDir, locsDir, chroniclesDir, archiveDir,
  reqCity, writeFileAtomic, invalidateChars,
  getAllCharacters, getAllLocations, listModules, tableCell, LINEAGE_MAP,
  _nameMatch, rmdir, getChronicleDisplay,
  slugify, parseEvent, parseScenarioSections, replaceScenarioSection, replaceScenarioSections,
  splitH3Body, serializeScenarioSections, findScenarioSectionIndex, checkScenarioStructure,
  insertScenarioScene, hasManualSceneMarker, clearManualSceneMarker, isFinaleHeading,
  MOD_AUX, syncChronicleModuleLinks, getCityDisplayName, _npcSheetPaths, _checkNpcPromotion,
  _cleanLocName, _locType, _extractMetaList, _extractLocNamesFromScenario, _extractNpcNamesFromScenario,
  _renderModuleNpcMd, _charTimelineDigest, _extractScenarioSection, _SCENE_HEADING_RE,
  _parseScenarioScenesDirect, _parseScenarioScenesLegacy, _parseScenarioScenes, _parseScenarioLocations,
  _parseModuleLocSlugs, _writeModuleLocSlugs, _parseSessions, _cleanNpcName, _npcCardHref,
  _parseNpcEntries, _findNpcMdSection, _removeNpcEntry, _parseNpcMdGroups, _renderSessionBlock,
  _writeSessionsFile, _patchModuleMain, sanitizeInlineText, escapeTableCell, sanitizeFreeformBody,
  PARTICIPANTS_SECTION_RE, participantListRe, renderParticipantList, findModuleDescription,
  _hasTraversal,
} = require('./shared');

const METADATA_LABELS = new Map([
  ['type', 'Тип'], ['time', 'Время'], ['location', 'Локация'], ['tone', 'Тон'],
  ['format', 'Формат'], ['trackInChronology', 'Учитывать в хронологии'],
]);
const TITLE_RE = /^#[ \t]+[^\r\n]+/m;
const METADATA_HEADER_RE = /^\|[ \t]*Параметр[ \t]*\|[ \t]*Значение[ \t]*\|[ \t]*\r?\n\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*\r?\n/m;

function normalizeModuleField(key, value) {
  if (key === 'pcs' || key === 'npcs') {
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch { return undefined; }
    }
    return Array.isArray(value) && value.every(name => typeof name === 'string' && sanitizeInlineText(name).trim())
      ? value : undefined;
  }
  if (key === 'trackInChronology') return typeof value === 'boolean' ? value : undefined;
  if (key === 'title') return typeof value === 'string' ? sanitizeInlineText(value).trim() || undefined : undefined;
  if (key === 'description' || METADATA_LABELS.has(key)) return typeof value === 'string' ? value : undefined;
}

module.exports = function fieldsRouter() {
  const router = express.Router();

  router.put('/api/chronicles/:chr/modules/:mod/fields', express.json(), async (req, res) => {
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ error: 'Недопустимое имя' });
      const fields = req.body?.fields;

      const modPath = path.join(chroniclesDir(city), chr, 'modules', mod, `${mod}.md`);
      return await withFileLock(modPath + '.fields', async () => {
        let raw = await fs.readFile(modPath, 'utf-8').catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (raw === null) return res.status(404).json({ error: 'Файл модуля не найден' });
        if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.keys(fields).length)
          return res.status(400).json({ error: 'Передайте поля модуля для сохранения' });
        const entries = Object.entries(fields).map(([key, value]) => [key, normalizeModuleField(key, value)]);
        const invalid = entries.filter(([, value]) => value === undefined).map(([key]) => key);
        if (invalid.length)
          return res.status(422).json({ error: 'Неизвестные поля модуля или недопустимые значения', fields: invalid });
        // BOM (из PowerShell-редакторов) ломает ^-якоря регексов — H1 молча не патчится
        if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);

        const nl = raw.includes('\r\n') ? '\r\n' : '\n';
        for (const [key, val] of entries) {
          if (key === 'title') {
            raw = TITLE_RE.test(raw) ? raw.replace(TITLE_RE, () => `# ${val}`) : `# ${val}${nl}${nl}${raw}`;
          } else if (METADATA_LABELS.has(key)) {
            const label = METADATA_LABELS.get(key);
            const v = key === 'trackInChronology' ? (val ? 'да' : 'нет') : escapeTableCell(sanitizeInlineText(val));
            const cellRe = new RegExp(`^\\|[ \\t]*\\*\\*${label}\\*\\*[ \\t]*\\|[^\\r\\n]*\\|[ \\t]*(?=\\r?$)`, 'm');
            const row = `| **${label}** | ${v} |`;
            if (cellRe.test(raw)) {
              raw = raw.replace(cellRe, () => row);
            } else if (METADATA_HEADER_RE.test(raw)) {
              raw = raw.replace(METADATA_HEADER_RE, header => header + row + nl);
            } else if (TITLE_RE.test(raw)) {
              raw = raw.replace(TITLE_RE, title => [title, '', '| Параметр | Значение |', '|---|---|', row, ''].join(nl));
            } else {
              return res.status(422).json({ error: 'Не удалось определить место таблицы параметров модуля', fields: [key] });
            }

          } else if (key === 'description') {
            const v = sanitizeFreeformBody(String(val).trim(), { rules: true }).replace(/\n/g, nl);
            const section = findModuleDescription(raw);
            const body = v ? nl + v + nl : '';
            if (section) {
              const end = section.index + section[0].length;
              raw = raw.slice(0, section.index) + section[1] + body + (end < raw.length ? nl : '') + raw.slice(end);
            } else {
              raw = raw.trimEnd() + nl + nl + '## 💡 Концепция' + nl + body;
            }

          } else if (key === 'pcs' || key === 'npcs') {
            const block = renderParticipantList(key, val).replace(/\n/g, nl);
            const listRe = participantListRe(key);
            const section = raw.match(PARTICIPANTS_SECTION_RE);
            if (section) {
              const [, heading, body] = section;
              const nextBody = listRe.test(body)
                ? body.replace(listRe, () => block)
                : nl + block + nl + body.replace(/^(?:\r?\n)+/, '');
              raw = raw.replace(PARTICIPANTS_SECTION_RE, () => heading + nextBody);
            } else {
              raw = raw.trimEnd() + nl + nl + '## 👥 Участники' + nl + nl + block;
            }
          }
        }

        await writeFileAtomic(modPath, raw, 'utf-8');
        invalidateChars(city);
        console.log(`[mod-fields] ${city}/${chr}/${mod} →`, Object.keys(fields).join(', '));
        return res.json({ ok: true, saved: entries.map(([key]) => key) });
      });
    } catch (e) {
      console.error('[mod-fields]', e.message);
      serverError(res, e);
    }
  });

  // ── Replace scenario.md ────────────────────────────────────────────────────────


  router.put('/api/chronicles/:chr/modules/:mod/finale', express.json(), async (req, res) => {
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ error: 'Недопустимое имя' });
      const content = (req.body?.content || '').trim();
      if (!content) return res.status(400).json({ error: 'Пустой финал' });

      const modDir    = path.join(chroniclesDir(city), chr, 'modules', mod);
      const finalePath = path.join(modDir, 'finale.md');

      if (!await fs.stat(modDir).catch(() => null))
        return res.status(404).json({ error: 'Модуль не найден' });

      await writeFileAtomic(finalePath, content.endsWith('\n') ? content : content + '\n', 'utf-8');
      invalidateChars(city);
      console.log(`[mod-finale] ${city}/${chr}/${mod} finale.md rewritten`);
      res.json({ ok: true });
    } catch (e) {
      console.error('[mod-finale]', e.message);
      serverError(res, e);
    }
  });

  // ── Add single NPC to module ───────────────────────────────────────────────────


  return router;
};
