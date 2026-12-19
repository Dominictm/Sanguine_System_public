'use strict';
const { sendError, aiCtx } = require('../../lib/ai/errors');
const express = require('express');
const { genPreflight, moduleNpcTarget } = require('../../lib/generation-preflight');
const { validateImageUpload } = require('../../lib/http');
const { saveCharacterArt } = require('../../lib/art-store');
const { parseCharacter } = require('../../lib/parsers');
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
  _parseNpcEntries, _findNpcMdSection, _findNpcMdSections, _removeNpcEntry, _parseNpcMdGroups, _renderSessionBlock,
  _writeSessionsFile, _patchModuleMain, sanitizeInlineText, _hasTraversal, moduleNpcImages,
} = require('./shared');

// Mirrors _LIN_WOD/_LIN_EMOJI in routes/characters.js — used only when promoting a
// modular NPC (see FIX-14 in the promote route below), so a small local copy
// (matching this project's existing pattern of per-file lineage-label tables,
// e.g. routes/tools.js LINEAGE_RU) is simpler than threading a shared import through.
const _PROMOTE_LIN_WOD   = { vampires:'Вампир', fairies:'Фея / Ченджлинг', mortals:'Смертный', werewolves:'Оборотень', mages:'Маг', hunters:'Охотник' };
const _PROMOTE_LIN_EMOJI = { vampires:'🧛', fairies:'🧚', mortals:'🧑', werewolves:'🐺', mages:'🔮', hunters:'🏹' };
const npcResource = '/api/chronicles/:chr/modules/:mod/npc/:slug';

function moduleNpcPath(req, res) {
  const city = reqCity(req);
  const { chr, mod, slug } = req.params;
  if ([chr, mod, slug].some(segment => !/^[\p{L}\p{N}_-]+$/u.test(segment))) {
    res.status(400).json({ error: 'Недопустимое имя' });
    return null;
  }
  const dir = path.join(chroniclesDir(city), chr, 'modules', mod, 'npc', slug);
  return { city, chr, mod, slug, dir };
}

async function readModuleNpcCard(npc) {
  return fs.readFile(path.join(npc.dir, `${npc.slug}.md`), 'utf-8')
    .catch(error => { if (error.code === 'ENOENT') return null; throw error; });
}

module.exports = function npcRouter({ makeGenerationClient, generateV20Sheet, ensureSheetLink }) {
  const router = express.Router();
  const writingNpcs = new Set();
  const withNpcWrite = handler => async (req, res) => {
    const npc = moduleNpcPath(req, res);
    if (!npc) return;
    const key = path.dirname(npc.dir).toLowerCase();
    if (writingNpcs.has(key)) return res.status(409).json({ error: 'Карточка уже изменяется' });
    writingNpcs.add(key);
    try { await handler(req, res, npc); }
    finally { writingNpcs.delete(key); }
  };

  router.get(`${npcResource}/card`, async (req, res) => {
    try {
      const npc = moduleNpcPath(req, res);
      if (!npc) return;
      const raw = await readModuleNpcCard(npc);
      if (raw === null) return res.status(404).json({ error: 'Карточка модульного НПС не найдена' });
      const { city, chr, mod, slug, dir } = npc;
      const character = parseCharacter(raw, slug, 'mortal');
      const label = character.lineageLabel?.toLowerCase();
      const lineage = Object.keys(LINEAGE_MAP).find(key => [key, LINEAGE_MAP[key], _PROMOTE_LIN_WOD[key]?.toLowerCase()].includes(label));
      character.lineage = LINEAGE_MAP[lineage] || (character.clan ? 'vampire' : 'mortal');
      const images = await moduleNpcImages(dir, city, chr, mod, slug);
      res.json({ ...character, slug, images, imageUrl: images.at(-1) || null });
    } catch (error) { serverError(res, error); }
  });

  router.post(`${npcResource}/upload-image`, express.json({ limit: '20mb' }), withNpcWrite(async (req, res, npc) => {
    try {
      const { base64, ext } = req.body || {};
      const validated = validateImageUpload(base64, ext);
      if (validated.error) return res.status(400).json({ error: validated.error });
      if (await readModuleNpcCard(npc) === null)
        return res.status(404).json({ error: 'Карточка модульного НПС не найдена' });
      const { dir, city, chr, mod, slug } = npc;
      const { filename } = await saveCharacterArt(dir, slug, validated.buffer, validated.ext);
      const images = await moduleNpcImages(dir, city, chr, mod, slug);
      res.json({ ok: true, filename, images, imageUrl: images.find(url => url.endsWith('/' + encodeURIComponent(filename))) });
    } catch (error) { serverError(res, error); }
  }));

  router.post('/api/chronicles/:chr/modules/:mod/npc', express.json(), async (req, res) => {
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ error: 'Недопустимое имя' });

      const { name, group = 'modular', initOnly = false } = req.body || {};

      const modDir = path.join(chroniclesDir(city), chr, 'modules', mod);
      if (!await fs.stat(modDir).catch(() => null))
        return res.status(404).json({ error: 'Модуль не найден' });

      const npcMdPath = path.join(modDir, 'npc.md');

      // initOnly: create skeleton npc.md without adding any NPC line
      if (initOnly) {
        if (!await fs.stat(npcMdPath).catch(() => null)) {
          const mainTxt2  = await fs.readFile(path.join(modDir, `${mod}.md`), 'utf-8').catch(() => '');
          const titleM2   = mainTxt2.match(/^#\s+(.+)$/m);
          const modTitle2 = titleM2 ? titleM2[1].replace(/[*[\]]/g, '').trim() : mod;
          const skeleton = [
            `# НПС модуля: ${modTitle2}`, ``,
            `## 🎭 Игровые персонажи (ПК)`, ``,
            `## 📚 Каноничные НПС`, ``,
            `## 🆕 Модульные НПС`, ``,
          ].join('\n');
          await writeFileAtomic(npcMdPath, skeleton, 'utf-8');
        }
        invalidateChars(city);
        return res.json({ ok: true, initOnly: true });
      }

      if (!name?.trim()) return res.status(400).json({ error: 'Укажи имя' });
      if (_hasTraversal(name)) return res.status(400).json({ error: 'Недопустимое имя' });

      // sanitizeInlineText: a '\n' in the name would otherwise leave a line looking
      // like a heading/bullet inside npc.md (FIX-2, doc/audit/2026-07-28-fix-plan.md).
      // Also escape markdown special chars to prevent markdown injection in npc.md bullet list.
      const nm     = sanitizeInlineText(name).replace(/[*_`\[\]]/g, '\\$&');
      const mainTxt  = await fs.readFile(path.join(modDir, `${mod}.md`), 'utf-8').catch(() => '');
      const titleM   = mainTxt.match(/^#\s+(.+)$/m);
      const modTitle = titleM ? titleM[1].replace(/[*[\]]/g, '').trim() : mod;

      const allChars = await getAllCharacters(city);

      let cardHref = '';
      let createdCard = false;

      if (group === 'modular') {
        const npcSlug = slugify(nm);
        if (!npcSlug) return res.status(400).json({ error: 'Не удалось сформировать slug из имени' });
        const npcDir  = path.join(modDir, 'npc', npcSlug);
        const npcFile = path.join(npcDir, `${npcSlug}.md`);
        if (!await fs.stat(npcFile).catch(() => null)) {
          await fs.mkdir(npcDir, { recursive: true });
          const stub = [
            `# 🎭 ${nm}`,
            ``,
            `> 🔗 [Модуль](../../${mod}.md)`,
            ``,
            `- **Слаг:** ${npcSlug}`,
            `- **Родной город:** ${await getCityDisplayName(city)}`,
            `- **Линейка WoD:** ${_PROMOTE_LIN_WOD.mortals}`,
            `- **Статус:** 🔵 Активен`,
            `- **Принадлежность:** Эпизодический персонаж`,
            // Не «Неизвестно»: по инварианту 8 card_schema.md это значение — только осознанная
            // неопределимость пола, а не заглушка. «⚠️ Не указан» — принятая пометка незаполненного поля (Б20).
            `- **Пол:** ⚠️ Не указан`,
            ``,
            `## 🖼️ Изображения`,
            `- ⏳ Изображение не предоставлено`,
          ].join('\n');
          await writeFileAtomic(npcFile, stub + '\n', 'utf-8');
          createdCard = true;
        }
        cardHref = `npc/${npcSlug}/${npcSlug}.md`;

      } else if (group === 'canon' || group === 'pc') {
        const ch = allChars.find(c => _nameMatch(nm, c.name));
        if (ch) cardHref = `../../../../characters/${ch.lineageFolder}/${ch.slug}/${ch.slug}.md`;
      }

      // Read current npc.md (create skeleton if missing)
      let npcRaw = await fs.readFile(npcMdPath, 'utf-8').catch(() => '');
      if (!npcRaw) {
        npcRaw = [
          `# НПС модуля: ${modTitle}`,
          ``,
          `## 🎭 Игровые персонажи (ПК)`,
          ``,
          `## 📚 Каноничные НПС`,
          ``,
          `## 🆕 Модульные НПС`,
          ``,
        ].join('\n');
      }

      // Prevent duplicate entries
      if (npcRaw.includes(`- ${nm} —`)) {
        return res.status(409).json({ ok: false, error: 'НПС уже добавлен', name: nm });
      }

      // Build new line
      const line = cardHref
        ? `- ${nm} — ${group === 'pc' ? 'Персонаж игрока' : 'НПС'} → 🔗 [Карточка](${cardHref})`
        : `- ${nm} — ${group === 'pc' ? 'Персонаж игрока' : 'НПС'}`;

      // Insert line under the appropriate section heading
      const headings = {
        pc:      /^## 🎭 Игровые персонажи/m,
        canon:   /^## 📚 Каноничные НПС/m,
        modular: /^## 🆕 Модульные НПС/m,
      };
      const re = headings[group];
      if (re && re.test(npcRaw)) {
        npcRaw = npcRaw.replace(re, (heading) => `${heading}\n${line}`);
      } else {
        npcRaw += `\n${line}\n`;
      }

      await writeFileAtomic(npcMdPath, npcRaw, 'utf-8');
      invalidateChars(city);
      console.log(`[mod-npc-add] ${city}/${chr}/${mod} → ${nm} (${group})`);
      res.json({ ok: true, name: nm, group, createdCard, cardHref });
    } catch (e) {
      console.error('[mod-npc-add]', e.message);
      serverError(res, e);
    }
  });

  // ── Remove one НПС/ПК entry from npc.md («НПС» tab) ───────────────────────────
  // Only drops the reference line for canon/pc entries (the roster character is
  // never touched). Modular (неканоничные) entries also lose their own card
  // folder — npc/<slug>/ only ever existed for this module's npc.md.
  router.delete('/api/chronicles/:chr/modules/:mod/npc', express.json(), async (req, res) => {
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ error: 'Недопустимое имя' });

      const { name, group } = req.body || {};
      if (!name?.trim()) return res.status(400).json({ error: 'Укажи имя' });
      if (!['pc', 'canon', 'modular'].includes(group))
        return res.status(400).json({ error: 'Недопустимая группа' });
      const nm = name.trim();

      const modDir = path.join(chroniclesDir(city), chr, 'modules', mod);
      if (!await fs.stat(modDir).catch(() => null))
        return res.status(404).json({ error: 'Модуль не найден' });

      const npcMdPath = path.join(modDir, 'npc.md');
      const rawFile = await fs.readFile(npcMdPath, 'utf-8').catch(() => null);
      if (rawFile == null) return res.status(404).json({ error: 'npc.md отсутствует' });
      const bom = rawFile.charCodeAt(0) === 0xFEFF;
      const text = (bom ? rawFile.slice(1) : rawFile).replace(/\r\n/g, '\n');

      // Один kind может быть разбит на несколько `## ` секций (напр. «Ключевые НПС» +
      // «Ранее существующие НПС» — обе canon), поэтому перебираем все и удаляем из той,
      // где реально нашлась запись.
      const sections = _findNpcMdSections(text, group);
      if (!sections.length) return res.status(404).json({ ok: false, error: 'Раздел не найден в npc.md' });

      let newText = null, removedChunk = null;
      for (const section of sections) {
        const body = text.slice(section.bodyStart, section.end);
        const r = _removeNpcEntry(body, nm);
        if (r.removedChunk) {
          removedChunk = r.removedChunk;
          newText = text.slice(0, section.bodyStart) + r.body + text.slice(section.end);
          break;
        }
      }
      if (!removedChunk) return res.status(404).json({ ok: false, error: 'НПС не найден в списке' });

      await writeFileAtomic(npcMdPath, (bom ? '﻿' : '') + newText, 'utf-8');

      let cardDeleted = false;
      if (group === 'modular') {
        const hrefM = removedChunk.match(/npc\/([^/]+)\//);
        const slug  = hrefM ? hrefM[1] : slugify(nm);
        const npcDir = path.join(modDir, 'npc', slug);
        if (await fs.stat(npcDir).catch(() => null)) {
          await rmdir(npcDir);
          cardDeleted = true;
        }
      }

      invalidateChars(city);
      console.log(`[mod-npc-rm] ${city}/${chr}/${mod} → ${nm} (${group})${cardDeleted ? ' + карточка npc/' : ''}`);
      res.json({ ok: true, name: nm, group, cardDeleted });
    } catch (e) {
      console.error('[mod-npc-rm]', e.message);
      serverError(res, e);
    }
  });

  // ── Delete-preview for module ─────────────────────────────────────────────────


  router.get('/api/chronicles/:chr/modules/:mod/npc/:slug/sheet', async (req, res) => {
    try {
      const { chr, mod, slug } = req.params;
      const p = _npcSheetPaths(reqCity(req), chr, mod, decodeURIComponent(slug));
      if (!p) return res.status(400).json({ error: 'Недопустимое имя' });
      const content = await fs.readFile(p.sheet, 'utf-8').catch(() => null);
      res.json({ exists: content !== null, content: content || '' });
    } catch (e) { serverError(res, e); }
  });

  router.post('/api/chronicles/:chr/modules/:mod/npc/:slug/sheet/generate', aiRateLimit, express.json(), async (req, res) => {
    try {
      const { chr, mod, slug } = req.params;
      const p = _npcSheetPaths(reqCity(req), chr, mod, decodeURIComponent(slug));
      if (!p) return res.status(400).json({ ok: false, error: 'Недопустимое имя' });
      // Добор данных из Библиотеки / неполные данные (spec generation-retry-preflight L1) — до чтения карточки,
      // чтобы добранные дисциплины попали в промт листа.
      if (!(await genPreflight(req, res, reqCity(req), null, [await moduleNpcTarget(p.card, decodeURIComponent(slug))])).proceed) return;
      const card = await fs.readFile(p.card, 'utf-8').catch(() => '');
      if (!card) return res.status(404).json({ ok: false, error: 'Карточка НПС не найдена' });
      const displayName = (card.match(/^#{1,6}\s+(.+)$/m)?.[1] || slug)
        .replace(/^[^\p{L}]+/u, '').replace(/^карточка\s+нпс\s*:?\s*/i, '').split(/\s*[—–]\s*/)[0].trim();
      const gen  = await makeGenerationClient(req.body?.source || null, req.body?.model || null);
      const text = await generateV20Sheet({ card, displayName, gen });
      if (!text) return res.status(500).json({ ok: false, error: 'ИИ вернул пустой лист' });
      await writeFileAtomic(p.sheet, text + '\n', 'utf-8');
      await ensureSheetLink(p.card, `${decodeURIComponent(slug)}-sheet.md`);
      res.json({ ok: true, content: text });
    } catch (e) { sendError(res, e, { ...aiCtx(req), extra: /^(?:INVALID_LINEAGE_SHEET|UNKNOWN_SHEET_)/.test(e?.code || '') ? { code: e.code, ...e.details } : {} }); }
  });

  router.put('/api/chronicles/:chr/modules/:mod/npc/:slug/sheet', express.json(), async (req, res) => {
    try {
      const { chr, mod, slug } = req.params;
      const content = String(req.body?.content || '');
      if (!content.trim()) return res.status(400).json({ ok: false, error: 'Пустой лист' });
      const p = _npcSheetPaths(reqCity(req), chr, mod, decodeURIComponent(slug));
      if (!p) return res.status(400).json({ ok: false, error: 'Недопустимое имя' });
      if (!await fs.stat(p.dir).catch(() => null)) return res.status(404).json({ ok: false, error: 'Папка НПС не найдена' });
      await writeFileAtomic(p.sheet, content.replace(/\s*$/, '') + '\n', 'utf-8');
      res.json({ ok: true });
    } catch (e) { serverError(res, e); }
  });

  // GET /api/chronicles/:chr/modules/:mod/npc/:slug/promote-check
  router.get('/api/chronicles/:chr/modules/:mod/npc/:slug/promote-check', async (req, res) => {
    try {
      const city    = reqCity(req);
      const { chr, mod, slug } = req.params;
      const npcSlug = decodeURIComponent(slug);
      if (_hasTraversal(chr, mod, npcSlug))
        return res.status(400).json({ ok: false, error: 'Недопустимое имя' });
      const modDir  = path.join(chroniclesDir(city), chr, 'modules', mod);
      if (!await fs.stat(path.join(modDir, 'npc', npcSlug)).catch(() => null))
        return res.status(404).json({ ok: false, error: 'Модульный НПС не найден' });
      const conditions = await _checkNpcPromotion(city, chr, mod, npcSlug);
      const canPromote = conditions.survived && conditions.inFinale && conditions.inMultipleModules;
      res.json({ ok: true, canPromote, conditions });
    } catch (e) { serverError(res, e); }
  });

  // POST /api/chronicles/:chr/modules/:mod/npc/:slug/promote
  // Moves modular NPC into the city's canonical characters folder.
  router.post(`${npcResource}/promote`, express.json(), withNpcWrite(async (req, res, npc) => {
    try {
      const { city, chr, mod, slug: npcSlug, dir: npcDir } = npc;
      const { lineage = 'vampires', force = false } = req.body || {};

      const modDir  = path.join(chroniclesDir(city), chr, 'modules', mod);
      const cardContent = await readModuleNpcCard(npc);
      if (cardContent === null)
        return res.status(404).json({ ok: false, error: 'Карточка модульного НПС не найдена' });

      // Check promotion conditions unless force=true
      if (!force) {
        const cond = await _checkNpcPromotion(city, chr, mod, npcSlug);
        if (!cond.survived || !cond.inFinale || !cond.inMultipleModules)
          return res.status(422).json({ ok: false, error: 'Условия продвижения не выполнены', conditions: cond });
      }

      const validLineages = Object.keys(LINEAGE_MAP);
      if (!validLineages.includes(lineage))
        return res.status(400).json({ ok: false, error: `Неверная линейка: ${lineage}` });

      const targetDir = path.join(charsDir(city), lineage, npcSlug);
      if ((await getAllCharacters(city)).some(ch => ch.slug === npcSlug) || await fs.stat(targetDir).catch(() => null))
        return res.status(409).json({ ok: false, error: 'Персонаж с таким слагом уже существует в каноне' });

      // Patch the card: update city field if it has a placeholder
      let patched = cardContent.replace(
        /(\*\*Родной\s+город\*\*[^|\n]*\|\s*)(⚠️[^|\n]*|—)(\s*\|)/i,
        (_, pre, _old, post) => `${pre}${city.charAt(0).toUpperCase() + city.slice(1)}${post}`
      );
      // FIX-14 (doc/audit/2026-07-28-fix-plan.md): the modular-NPC stub always
      // hardcodes "- **Линейка WoD:** mortals" (npc.js create route above) and a
      // generic 🎭 emoji, regardless of the lineage chosen HERE at promotion — the
      // card ends up physically in characters/<lineage>/ while still describing
      // itself as mortals, exactly the folder/field mismatch validate_cards.js
      // (system/schema/validate_cards.js) flags as an error.
      const wodLabel = _PROMOTE_LIN_WOD[lineage] || lineage;
      patched = patched.replace(/^(- \*\*Линейка WoD:\*\*\s*).*$/m, `$1${wodLabel}`);
      const emoji = _PROMOTE_LIN_EMOJI[lineage];
      if (emoji) patched = patched.replace(/^(#\s+)[^\s]+(\s+.+)$/m, `$1${emoji}$2`);
      patched = patched.replace(/^(- \*\*Принадлежность:\*\*[ \t]*)Эпизодический персонаж[ \t]*(?=\r?$)/m, '$1Персонаж мастера');
      patched = patched.replaceAll(`[Модуль](../../${mod}.md)`,
        `[Модуль](../../../chronicles/${chr}/modules/${mod}/${mod}.md)`);

      const idxPath = path.join(archiveDir(city), 'characters_index.md');
      const idxRaw  = await fs.readFile(idxPath, 'utf-8').catch(() => '');
      const name    = parseCharacter(cardContent, npcSlug, LINEAGE_MAP[lineage]).name;
      const idxLine = `- [${name}](../characters/${lineage}/${npcSlug}/${npcSlug}.md) — продвинут из модуля ${mod}\n`;
      const npcMd = path.join(modDir, 'npc.md');
      const raw = await fs.readFile(npcMd, 'utf-8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      const href = `npc/${npcSlug}/${npcSlug}.md`;
      const canonicalHref = `../../../../characters/${lineage}/${npcSlug}/${npcSlug}.md`;
      let updated = (raw || '# НПС модуля\n').replace(/\r\n?/g, '\n');
      let entry = `- ${name} — НПС → 🔗 [Карточка](${canonicalHref})`;
      const rosterEntries = _findNpcMdSections(updated, 'modular').flatMap(section => {
        const body = updated.slice(section.bodyStart, section.end);
        return _parseNpcEntries(body).map(participant => ({ section, body, participant }));
      });
      const rosterEntry = rosterEntries.find(({ participant }) => participant.cardHref === href)
        || rosterEntries.find(({ participant }) => !participant.cardHref && _nameMatch(participant.name, name))
        || rosterEntries.find(({ participant }) => participant.cardHref.startsWith('npc/') && _nameMatch(participant.name, name));
      if (rosterEntry) {
        const { section, body, participant } = rosterEntry;
        const { body: remaining, removedChunk } = _removeNpcEntry(body, participant.name, participant.cardHref);
        if (removedChunk) {
          const originalHref = participant.cardHref;
          if (originalHref && removedChunk.includes(originalHref)) {
            entry = removedChunk.trim().replace(originalHref, canonicalHref);
          } else {
            const separator = /^#{3,4}\s/m.test(removedChunk) ? '\n\n' : ' → ';
            entry = removedChunk.trim() + separator + `🔗 [Карточка](${canonicalHref})`;
          }
          updated = updated.slice(0, section.bodyStart) + remaining + updated.slice(section.end);
        }
      }
      const canon = _findNpcMdSection(updated, 'canon');
      updated = canon
        ? updated.slice(0, canon.bodyStart) + '\n\n' + entry + '\n' + updated.slice(canon.bodyStart)
        : updated.trimEnd() + '\n\n## 📚 Каноничные НПС\n\n' + entry + '\n';

      await fs.mkdir(path.dirname(targetDir), { recursive: true });
      await fs.rename(npcDir, targetDir);
      const targetCard = path.join(targetDir, `${npcSlug}.md`);
      let moduleWritten = false;
      try {
        if (patched !== cardContent) await writeFileAtomic(targetCard, patched, 'utf-8');
        await writeFileAtomic(npcMd, updated, 'utf-8');
        moduleWritten = true;
        if (idxRaw && !idxRaw.includes(npcSlug))
          await writeFileAtomic(idxPath, idxRaw.trimEnd() + '\n' + idxLine, 'utf-8');
      } catch (error) {
        const rollback = [writeFileAtomic(targetCard, cardContent, 'utf-8')];
        if (moduleWritten) rollback.push(raw === null ? fs.unlink(npcMd) : writeFileAtomic(npcMd, raw, 'utf-8'));
        const results = await Promise.allSettled(rollback);
        await fs.rename(targetDir, npcDir);
        for (const result of results) if (result.status === 'rejected') console.error('[npc-promotion rollback]', result.reason);
        throw error;
      }

      // Invalidate character cache so the new canonical char is visible immediately
      invalidateChars(city);

      res.json({ ok: true, slug: npcSlug, lineage, name });
    } catch (e) { serverError(res, e); }
  }));

  return router;
};
