'use strict';
const { sendError, aiCtx } = require('../../lib/ai/errors');
const express = require('express');
const { genPreflight, charsMentioned } = require('../../lib/generation-preflight');
const { spawn } = require('child_process');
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
  _writeSessionsFile, _patchModuleMain, _claudeOnlyModel, _logAiCall, _logAiFail, _hasTraversal,
  isBogusGeneration, moduleKind, FREE_SCENARIO_FILE,
} = require('./shared');
const { updateTextFile } = require('../../lib/db');
const { buildThreatClocks } = require('../../lib/context_builder');
const { moveToTrash, KIND: TRASH_KIND } = require('../../lib/trash');

function rewriteModuleLinks(text, file, oldDir, newDir) {
  return text.replace(/\[([^\]\n]*)\]\(([^()\n]+)\)/g, (link, label, href) => {
    const [raw, fragment] = href.split('#', 2);
    const target = path.resolve(path.dirname(file), raw);
    const subpath = path.relative(oldDir, target);
    if (subpath === '..' || subpath.startsWith('..' + path.sep) || path.isAbsolute(subpath)) return link;
    if (!newDir) return label;
    const relative = path.relative(path.dirname(file), path.join(newDir, subpath)).split(path.sep).join('/');
    return `[${label}](${relative}${fragment ? '#' + fragment : ''})`;
  });
}

module.exports = function lifecycleRouter({ makeGenerationClient, genTextWithRetry }) {
  const router = express.Router();

  router.get('/api/chronicles/:chr/modules/:mod/delete-preview', async (req, res) => {
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ error: 'Недопустимое имя' });

      const modDir = path.join(chroniclesDir(city), chr, 'modules', mod);
      if (!await fs.stat(modDir).catch(() => null))
        return res.status(404).json({ error: 'Модуль не найден' });

      // Count MD files
      const allEntries = await fs.readdir(modDir, { recursive: true }).catch(() => []);
      const fileCount  = allEntries.filter(e => String(e).endsWith('.md')).length;

      // Count modular NPCs (subdirectories of npc/)
      let modularNpcs = [];
      try {
        const npcEntries = await fs.readdir(path.join(modDir, 'npc'), { withFileTypes: true });
        modularNpcs = npcEntries.filter(e => e.isDirectory()).map(e => e.name);
      } catch {}

      // Count events in chronicle events.md referencing this module
      const eventFile = path.join(chroniclesDir(city), chr, 'events.md');
      const evTxt = await fs.readFile(eventFile, 'utf-8').catch(() => '');
      const eventCount = evTxt.split(/\n(?=###\s*📅)/)
        .filter(block => rewriteModuleLinks(block, eventFile, modDir) !== block).length;

      // Find canonical chars whose journal entries mention this module
      const chars = await getAllCharacters(city).catch(() => []);
      const affectedChars = [];

      for (const ch of chars) {
        const jDir = path.join(charsDir(city), ch.lineageFolder, ch.slug, 'journal');
        const jFiles = await fs.readdir(jDir).catch(() => []);
        for (const f of jFiles) {
          if (!f.endsWith('.md')) continue;
          const txt = await fs.readFile(path.join(jDir, f), 'utf-8').catch(() => '');
          if (rewriteModuleLinks(txt, path.join(jDir, f), modDir) !== txt) { affectedChars.push(ch.name); break; }
        }
      }

      res.json({ ok: true, fileCount, modularNpcs, eventCount, affectedChars });
    } catch (e) {
      console.error('[mod-delete-preview]', e.message);
      serverError(res, e);
    }
  });

  // ── Delete module ─────────────────────────────────────────────────────────────

  router.delete('/api/chronicles/:chr/modules/:mod', express.json(), async (req, res) => {
    try {
      const city   = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ error: 'Недопустимое имя' });
      const modDir = path.join(chroniclesDir(city), chr, 'modules', mod);

      if (!await fs.stat(modDir).catch(() => null))
        return res.status(404).json({ error: 'Модуль не найден' });

      // 1. Find episodic NPCs from npc.md in module
      const npcMd = await fs.readFile(path.join(modDir, 'npc.md'), 'utf-8').catch(() => '');
      // Names referenced in npc/ subfolder (module-local cards)
      let npcSubEntries = [];
      try { npcSubEntries = await fs.readdir(path.join(modDir, 'npc'), { withFileTypes: true }); } catch {}
      const episodicSlugs = npcSubEntries.filter(e => e.isDirectory()).map(e => e.name);

      // 2. Find canonical chars referenced in module (for cleanup of module mentions)
      const chars = await getAllCharacters(city);

      // 3. Clean up diary/journal entries that mention this module in canonical chars
      const cleanedChars = [];
      for (const ch of chars) {
        const journalDir = path.join(charsDir(city), ch.lineageFolder, ch.slug, 'journal');
        let files; try { files = await fs.readdir(journalDir); } catch { continue; }
        for (const f of files) {
          if (!f.endsWith('.md')) continue;
          const fp  = path.join(journalDir, f);
          const txt = await fs.readFile(fp, 'utf-8').catch(() => null);
          if (!txt) continue;
          const cleaned = rewriteModuleLinks(txt, fp, modDir);
          if (cleaned !== txt) {
            await writeFileAtomic(fp, cleaned, 'utf-8');
            cleanedChars.push(`${ch.name}/${f}`);
          }
        }
      }

      // 4. Remove WHOLE event blocks referencing this module from chronicle events.md
      let removedEvents = 0;
      const evPath = path.join(chroniclesDir(city), chr, 'events.md');
      const evTxt  = await fs.readFile(evPath, 'utf-8').catch(() => null);
      if (evTxt) {
        const nl        = evTxt.replace(/\r\n/g, '\n');
        const parts     = nl.split(/\n(?=###\s*📅)/);          // header + per-event blocks
        const kept      = parts.filter((seg, i) => {
          if (i === 0 && !/^###\s*📅/.test(seg.trim())) return true;   // file header
          if (rewriteModuleLinks(seg, evPath, modDir) !== seg) { removedEvents++; return false; }      // this module's event
          return true;
        });
        const cleaned = kept.join('\n').replace(/\n{3,}/g, '\n\n');
        if (cleaned !== nl) await writeFileAtomic(evPath, cleaned, 'utf-8');
      }

      // 5. Soft-delete: move module dir to chronicles/_deleted/<chr>__<mod>_<ts>
      //    + запись происхождения в _registry.json (вкладка «Удалённые», D3).
      await moveToTrash({
        src: modDir,
        kind: TRASH_KIND.MODULE,
        city,
        slug: mod,
        extra: { chr, mod },
        storedName: `${chr}__${mod}_${Date.now()}`,
      });
      await syncChronicleModuleLinks(city, chr);

      // 6. Rebuild the city's aggregate event index (archive/events.md)
      if (removedEvents) {
        await new Promise(resolve => {
          const ps = spawn('node', [path.join(ROOT, 'tools', 'build_city_events.js'), city], { cwd: ROOT });
          ps.on('close', () => resolve()); ps.on('error', () => resolve());
        });
      }
      console.log(`[delete-module] ${city}/${chr}/modules/${mod} | events: ${removedEvents} | diaries: ${cleanedChars.join(', ') || '—'} | npcs: ${episodicSlugs.join(', ') || '—'}`);

      invalidateChars(city);
      res.json({ ok: true, mod, removedEvents, cleanedChars, episodicSlugs });
    } catch (e) {
      console.error('[delete-module]', e.message);
      serverError(res, e);
    }
  });

  // ── Move module to another chronicle ────────────────────────────────────────
  // Moves the whole module directory; events.md entries stay with the ORIGINAL
  // chronicle (they're written at session-log time and reference that chronicle's
  // own timeline) — only the module folder + both chronicles' "## 🔗 Модули" link
  // lists move/update.
  router.put('/api/chronicles/:chr/modules/:mod/move', express.json(), async (req, res) => {
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      const toChronicle = (req.body?.toChronicle || '').trim();
      if (_hasTraversal(chr, mod, toChronicle))
        return res.status(400).json({ error: 'Недопустимое имя' });
      if (!toChronicle) return res.status(400).json({ error: 'Укажи целевую хронику' });
      if (toChronicle === chr) return res.json({ ok: true, mod, chronicle: chr });

      const modDir = path.join(chroniclesDir(city), chr, 'modules', mod);
      if (!await fs.stat(modDir).catch(() => null))
        return res.status(404).json({ error: 'Модуль не найден' });

      const toChrDir = path.join(chroniclesDir(city), toChronicle);
      if (!await fs.stat(toChrDir).catch(() => null))
        return res.status(404).json({ error: `Хроника «${toChronicle}» не найдена` });

      const newModDir = path.join(toChrDir, 'modules', mod);
      if (await fs.stat(newModDir).catch(() => null))
        return res.status(409).json({ error: `В хронике «${toChronicle}» уже есть модуль «${mod}»` });

      await fs.mkdir(path.join(toChrDir, 'modules'), { recursive: true });
      const chronicles = await fs.readdir(chroniclesDir(city), { withFileTypes: true });
      const files = chronicles.filter(entry => entry.isDirectory() && !entry.name.startsWith('_'))
        .map(entry => path.join(chroniclesDir(city), entry.name, 'events.md'));
      for (const ch of await getAllCharacters(city)) {
        const dir = path.join(charsDir(city), ch.lineageFolder, ch.slug, 'journal');
        const names = await fs.readdir(dir).catch(error => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        files.push(...names.filter(n => n.endsWith('.md')).map(n => path.join(dir, n)));
      }
      const edits = [];
      for (const file of files) {
        const before = await fs.readFile(file, 'utf-8').catch(error => {
          if (error.code === 'ENOENT') return '';
          throw error;
        });
        const after = rewriteModuleLinks(before, file, modDir, newModDir);
        if (after !== before) edits.push({ file, before, after });
      }
      await fs.rename(modDir, newModDir);
      const written = [];
      try {
        for (const edit of edits) {
          await writeFileAtomic(edit.file, edit.after, 'utf-8');
          written.push(edit);
        }
      } catch (error) {
        for (const edit of written.reverse()) await writeFileAtomic(edit.file, edit.before, 'utf-8');
        await fs.rename(newModDir, modDir);
        throw error;
      }

      await syncChronicleModuleLinks(city, chr);
      await syncChronicleModuleLinks(city, toChronicle);

      invalidateChars(city);
      console.log(`[move-module] ${city}: ${chr}/modules/${mod} → ${toChronicle}/modules/${mod}`);
      res.json({ ok: true, mod, chronicle: toChronicle });
    } catch (e) {
      console.error('[move-module]', e.message);
      serverError(res, e);
    }
  });

  // ── Close module (Phase C — MODULE-close rules, not chronicle-close) ────────────

  router.post('/api/chronicles/:chr/modules/:mod/close', aiRateLimit, express.json(), async (req, res) => {
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ ok: false, error: 'Недопустимое имя' });
      const modDir = path.join(chroniclesDir(city), chr, 'modules', mod);
      if (!await fs.stat(modDir).catch(() => null))
        return res.status(404).json({ ok: false, error: 'Модуль не найден' });

      const mainTxt     = await fs.readFile(path.join(modDir, `${mod}.md`), 'utf-8').catch(() => '');
      const scenario    = await fs.readFile(path.join(modDir, moduleKind(mainTxt) === 'free' ? FREE_SCENARIO_FILE : 'scenario.md'), 'utf-8').catch(() => '');
      const sessionsRaw = await fs.readFile(path.join(modDir, 'sessions.md'), 'utf-8').catch(() => '');
      const npcMd       = await fs.readFile(path.join(modDir, 'npc.md'), 'utf-8').catch(() => '');
      const moduleRules = await fs.readFile(path.join(ROOT, 'system', 'rules', 'module_rules.md'), 'utf-8').catch(() => '');
      const cityMd      = await fs.readFile(path.join(cityDir(city), 'city.md'), 'utf-8').catch(() => '');

      const titleM   = mainTxt.match(/^#\s+(.+)$/m);
      const modTitle = titleM ? titleM[1].replace(/[*[\]]/g, '').trim() : mod;
      const sessions = _parseSessions(sessionsRaw);
      const playLog  = sessions.map(s => `• ${s.title}${s.scenes ? ` [сцены: ${s.scenes}]` : ''}: ${s.body || ''}`).join('\n')
                    || '(сессии не зафиксированы — опирайся на сценарий)';

      // Добор данных из Библиотеки / неполные данные (spec generation-retry-preflight L1).
      // Персонажи промта закрытия — упомянутые по имени в файле модуля, сценарии, сессиях и НПС.
      if (!(await genPreflight(req, res, city, chars => charsMentioned(chars, [mainTxt, scenario, sessionsRaw, npcMd].join('\n')))).proceed) return;
      const gen = await makeGenerationClient(req.body?.source || null, req.body?.model || null).catch(e => e);
      // Настоящая причина (истёкший вход Claude, нет ключа, Vertex не настроен), а не общее «нет провайдера».
      if (gen instanceof Error) return sendError(res, gen, aiCtx(req));
      _logAiCall(`close/${chr}/${mod}`, gen);

      // Phase-C rules slice as context (MODULE-close, NOT chronicle-close)
      // Take the full "Фаза C" section until the next major heading (not limited to 700 chars).
      const phaseCMatch = moduleRules.match(/Фаза C[\s\S]*?(?=\n# |\n## [А-Я]|$)/);
      const phaseC = phaseCMatch ? phaseCMatch[0].trim() : '';
      const baseCtx = `Ты — Рассказчик Vampire: The Masquerade V20. Закрываешь МОДУЛЬ по правилам Фазы C из system/rules/module_rules.md — это НЕ закрытие хроники.

  # СЕТТИНГ ГОРОДА
  ${cityMd.slice(0, 1500)}

  # ПРАВИЛА ЗАКРЫТИЯ МОДУЛЯ (Фаза C)
  ${phaseC}`;

      // Кодревью 2026-08-11 (F2): непустой, но бессмысленный ответ (модерационный
      // отказ/утечка рассуждений) раньше проходил как успех — реальный инцидент:
      // Claude OAuth вернул отказ на криминальный модуль, запись ушла в finale.md/
      // events.md поверх данных пользователя. Бросок здесь — тот же путь, что и
      // сетевая ошибка ниже: вызывающий код уже оборачивает runGen() в .catch(() => '')
      // и проверяет `if (text) {...}` перед записью, так что это не требует правок
      // на местах вызова — просто ничего не запишется, как при реальном сбое сети.
      const runGen = async (system, user, maxTokens, minLength = 200) => {
        try {
          const out = await genTextWithRetry(gen, { system, user, maxTokens, model: _claudeOnlyModel(gen, 'claude-opus-5') });
          const text = out.text.trim();
          if (isBogusGeneration(text, minLength)) {
            throw new Error('bogus/refusal output: ' + text.slice(0, 200));
          }
          return text;
        } catch (e) {
          _logAiFail(`close/${chr}/${mod}`, e, gen);
          throw e;
        }
      };

      // 1. finale.md — literary finale by what actually happened in play
      const finalePath = path.join(modDir, 'finale.md');
      let finale = Boolean(await fs.readFile(finalePath, 'utf-8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      }));
      const threatClocks = buildThreatClocks(city);
      const finaleText = finale ? null : await runGen(baseCtx,
  `Напиши литературный финал (finale.md) модуля «${modTitle}».

  Сценарий (план):
  ${scenario.slice(0, 2500)}

  Что реально произошло в игре (журнал сессий):
  ${playLog}

  ${threatClocks}

  Напиши цельный литературный финал ПО ФАКТАм ИГРЫ (если игра отступила от сценария — следуй игре). Русский, готический нуар. Верни только текст финала, без метаданов.${threatClocks ? '\n\n  В самом конце финала добавь короткий служебный блок «> ⏱ Часы: …» — одной-двумя строками предложи, какие из часов угроз города продвинулись из-за событий модуля (только предложение Рассказчику; сами часы он тикает вручную на вкладке «Состояние мира»).' : ''}`, 2500).catch(() => '');
      if (finaleText) {
        const header = `# ${modTitle} — Литературный финал\n\n> 🔗 [Модуль](${mod}.md) | [Хроника](../../events.md)\n\n---\n\n`;
        await writeFileAtomic(path.join(modDir, 'finale.md'), header + finaleText + '\n', 'utf-8');
        finale = true;
      }

      // 2. Canonical event entry → chronicles/<chr>/events.md (transfer from sessions)
      const trackInChronology = !/\|\s*\*\*Учитывать в хронологии\*\*\s*\|\s*нет\s*\|/i.test(mainTxt);
      if (!finale) return res.status(502).json({ error: 'Не удалось создать финал модуля', finale, event: false });
      let event = false;
      const eventBlock = !trackInChronology ? null : await runGen(baseCtx,
  `Собери КАНОНИЧНУЮ запись события для хроники по итогам сыгранного модуля «${modTitle}».

  НПС/участники модуля:
  ${npcMd.slice(0, 1200)}

  Журнал сессий (источник истины):
  ${playLog}

  Формат записи СТРОГО:
  ### 📅 <дата/время> — <краткое название>.

  - **📍 Локация:** <…>
  - **👥 Участники:**
    - <Имя> — <роль>
  - **📋 События:**
    <связный пересказ по фактам игры>
  - **⚖️ Последствия:**
    - <…>

  Верни ТОЛЬКО блок записи, без пояснений. Русский.`, 2000).catch(() => '');

      if (eventBlock && /###\s*📅/.test(eventBlock) && trackInChronology) {
        const evPath     = path.join(chroniclesDir(city), chr, 'events.md');
        const finaleLink = finale ? ` | [Литературный финал](modules/${mod}/finale.md)` : '';
        const block      = eventBlock.trim() + `\n\n> 🔗 [Модуль](modules/${mod}/${mod}.md)${finaleLink}\n`;
        const marker = `<!-- closed-module: ${chr}/${mod} -->`;
        await updateTextFile(evPath, before => before.includes(marker) ? before
          : before.trimEnd() + '\n\n' + block + marker + '\n', { allowMissing: true });
        event = true;
      }

      if (trackInChronology && !event) return res.status(502).json({
        error: 'Финал сохранён. Повторите закрытие для записи события.', finale, event,
      });
      // 3. Mark the module status as closed in the main file
      const today = new Date().toISOString().slice(0, 10);
      await updateTextFile(path.join(modDir, `${mod}.md`), current => {
        let main = current.replace(/^﻿/, '');
        if (/^-\s*\*\*Статус(?: модуля)?:\*\*/m.test(main))
          main = main.replace(/^(-\s*\*\*Статус(?: модуля)?:\*\*\s*).*$/m, `$1🟢 Закрыт (${today})`);
        else if (/^>\s*🔗\s*\[Хроника\][^\n]*$/m.test(main))
          main = main.replace(/^(>\s*🔗\s*\[Хроника\][^\n]*)$/m, `$1\n\n- **Статус модуля:** 🟢 Закрыт (${today})`);
        else
          // Fallback: append status at end of file if neither marker exists
          main = main.trimEnd() + `\n\n- **Статус модуля:** 🟢 Закрыт (${today})`;
        return main;
      });

      // 4. Rebuild the aggregate event index
      if (event) {
        await new Promise(resolve => {
          const ps = spawn('node', [path.join(ROOT, 'tools', 'build_city_events.js'), city], { cwd: ROOT });
          ps.on('close', () => resolve()); ps.on('error', () => resolve());
        });
      }
      invalidateChars(city);

      // 5. Remaining Phase-C steps needing per-character / manual attention
      const reminders = [
        'Дневники участников (journal/) — сгенерировать на вкладке персонажа',
        'Открытые нити (open_threads.md) — внести новые',
        'Статусы персонажей (торпор/гибель и т.п.) — обновить вручную на карточке',
        'Модульные НПС — проверить условия продвижения в каноничные (module_rules.md)',
        'tools/validate_links.ps1',
      ];
      console.log(`[close-module] ${city}/${chr}/${mod} | finale=${finale} event=${event}`);
      res.json({ ok: true, finale, event, reminders });
    } catch (e) {
      console.error('[close-module]', e.message);
      if (e.status === 409) return res.status(409).json({ error: e.message });
      serverError(res, e);
    }
  });


  return router;
};
