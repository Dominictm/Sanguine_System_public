'use strict';
const { AI_ERR, sendError, aiCtx } = require('../../lib/ai/errors');
const express = require('express');
const { trackModuleGeneration } = require('./progress');
const { genPreflight, charsByNames } = require('../../lib/generation-preflight');
const {
  path, fs, serverError, aiRateLimit,
  ROOT, cityDir, charsDir, locsDir, chroniclesDir, archiveDir,
  reqCity, writeFileAtomic, invalidateChars,
  getAllCharacters, getAllLocations, listModules, tableCell, LINEAGE_MAP,
  _nameMatch, rmdir, getChronicleDisplay,
  slugify, parseEvent, parseScenarioSections, replaceScenarioSection, replaceScenarioSections,
  splitH3Body, serializeScenarioSections, findScenarioSectionIndex, checkScenarioStructure,
  normalizeScenarioHeadings,
  insertScenarioScene, hasManualSceneMarker, clearManualSceneMarker, isFinaleHeading,
  MOD_AUX, syncChronicleModuleLinks, getCityDisplayName, _npcSheetPaths, _checkNpcPromotion,
  _cleanLocName, _locType, _extractMetaList, _extractLocNamesFromScenario, _extractNpcNamesFromScenario,
  _renderModuleNpcMd, _charTimelineDigest, _extractScenarioSection, _SCENE_HEADING_RE,
  _parseScenarioScenesDirect, _parseScenarioScenesLegacy, _parseScenarioScenes, _parseScenarioLocations,
  _parseModuleLocSlugs, _writeModuleLocSlugs, _parseSessions, _cleanNpcName, _npcCardHref,
  _parseNpcEntries, _findNpcMdSection, _removeNpcEntry, _parseNpcMdGroups, _renderSessionBlock,
  _writeSessionsFile, _patchModuleMain, _claudeOnlyModel, _logAiCall, _logAiFail, _hasTraversal,
  getGenerationMode, genModeVersioned, genModeJson, readScenario, scenarioConflict, withScenarioLock,
} = require('./shared');
const { extractJson, validateRegenJson, regenContractText, retryAddition } = require('../../lib/json_contract');

function findScenarioBlock(sections, heading) {
  const index = sections.findIndex(section => section.level === 2 && section.heading === heading);
  if (index === -1) return null;
  let end = index + 1;
  while (end < sections.length && sections[end].level === 3 && sections[end].parent === heading) end++;
  return { index, end, parts: sections.slice(index, end) };
}

module.exports = function scenarioRouter({ makeGenerationClient, genTextWithRetry }) {
  const router = express.Router();

  router.put('/api/chronicles/:chr/modules/:mod/scenario/section', express.json(), async (req, res) => {
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ ok: false, error: 'Недопустимое имя' });
      const { heading, content, parent } = req.body || {};
      if (!heading) return res.status(400).json({ ok: false, error: 'Не указан раздел' });

      const scenarioPath = path.join(chroniclesDir(city), chr, 'modules', mod, 'scenario.md');
      return await withScenarioLock(scenarioPath, async () => {
        const raw = await fs.readFile(scenarioPath, 'utf-8').catch(() => null);
        if (raw == null) return res.status(404).json({ ok: false, error: 'Сценарий не найден' });

        const { sections } = parseScenarioSections(raw);
        const index = findScenarioSectionIndex(sections, heading, parent);
        if (index === -1)
          return res.status(404).json({ ok: false, error: `Раздел «${heading}» не найден` });

        if (req.body.original !== undefined && req.body.original !== sections[index].body)
          return res.status(409).json({ error: 'Раздел изменился после открытия. Скопируйте черновик и обновите страницу.' });

        const updated = replaceScenarioSection(raw, heading, content || '', parent);
        await writeFileAtomic(scenarioPath, updated, 'utf-8');
        invalidateChars(city);
        console.log(`[scenario-section] ${city}/${chr}/${mod} → «${heading}» отредактирован вручную`);
        res.json({ ok: true, scenario: updated });
      });
    } catch (e) { serverError(res, e); }
  });

  // ── Scenario, block: batch-save all fields at once («Сохранить всё» в режиме
  // редактирования блока) — один parse/serialize проход вместо N отдельных
  // PUT /scenario/section запросов. ──────────────────────────────────────────
  router.put('/api/chronicles/:chr/modules/:mod/scenario/block/fields', express.json(), async (req, res) => {
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ ok: false, error: 'Недопустимое имя' });
      const fields = Array.isArray(req.body?.fields) ? req.body.fields : [];
      if (!fields.length) return res.status(400).json({ ok: false, error: 'Не переданы поля' });

      const scenarioPath = path.join(chroniclesDir(city), chr, 'modules', mod, 'scenario.md');
      return await withScenarioLock(scenarioPath, async () => {
        const raw = await fs.readFile(scenarioPath, 'utf-8').catch(() => null);
        if (raw == null) return res.status(404).json({ ok: false, error: 'Сценарий не найден' });

        const { sections } = parseScenarioSections(raw);
        const stale = fields.some(field => field.original !== undefined &&
          sections[findScenarioSectionIndex(sections, field.heading, field.parent)]?.body !== field.original);
        if (stale) return res.status(409).json({ error: 'Поля сценария изменились. Скопируйте черновик и обновите страницу.' });
        const replacements = fields.map(f => ({ heading: f.heading, parent: f.parent, body: f.content }));
        const { text, skipped } = replaceScenarioSections(raw, replacements);
        if (skipped.length === fields.length)
          return res.status(404).json({ ok: false, error: 'Ни одно из переданных полей не найдено', skipped });

        await writeFileAtomic(scenarioPath, text, 'utf-8');
        invalidateChars(city);
        console.log(`[scenario-block-fields] ${city}/${chr}/${mod} → сохранено ${fields.length - skipped.length}/${fields.length}`);
        res.json({ ok: true, scenario: text, skipped });
      });
    } catch (e) { serverError(res, e); }
  });

  // ── Scenario: add an empty manual scene before «Финал» (без ИИ) ────────────────
  router.post('/api/chronicles/:chr/modules/:mod/scenario/scene', express.json(), async (req, res) => {
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ ok: false, error: 'Недопустимое имя' });
      const title = String(req.body?.title || '').trim();

      const scenarioPath = path.join(chroniclesDir(city), chr, 'modules', mod, 'scenario.md');
      return await withScenarioLock(scenarioPath, async () => {
        const raw = await fs.readFile(scenarioPath, 'utf-8').catch(() => null);
        if (raw == null) return res.status(404).json({ ok: false, error: 'Сценарий не найден' });

        const { text, heading } = insertScenarioScene(raw, title);
        await writeFileAtomic(scenarioPath, text, 'utf-8');
        invalidateChars(city);
        console.log(`[scenario-scene] ${city}/${chr}/${mod} → добавлена «${heading}»`);
        res.json({ ok: true, scenario: text, heading });
      });
    } catch (e) {
      console.error('[scenario-scene]', e.message);
      serverError(res, e);
    }
  });

  // ── Scenario, per-section: AI regeneration (учитывает остальной сценарий) ──────
  router.post('/api/chronicles/:chr/modules/:mod/scenario/section/regenerate', aiRateLimit, express.json(), async (req, res) => {
    const generate = trackModuleGeneration(req, res, genTextWithRetry);
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ ok: false, error: 'Недопустимое имя' });
      const { heading, parent, pcs = [], npcs = [] } = req.body || {};
      if (!heading) return res.status(400).json({ ok: false, error: 'Не указан раздел' });
      // Добор данных из Библиотеки / неполные данные (spec generation-retry-preflight L1).
      if (!(await genPreflight(req, res, city, chars => charsByNames(chars, [...pcs, ...npcs]))).proceed) return;

      const genMode = getGenerationMode(); // snapshot at handler entry
      const warnings = [];
      const isJsonMode = genModeJson(genMode);

      const modDir       = path.join(chroniclesDir(city), chr, 'modules', mod);
      const scenarioPath = path.join(modDir, 'scenario.md');
      const raw = await fs.readFile(scenarioPath, 'utf-8').catch(() => null);
      if (raw == null) return res.status(404).json({ ok: false, error: 'Сценарий не найден' });

      const { sections } = parseScenarioSections(raw);
      const targetIdx = findScenarioSectionIndex(sections, heading, parent);
      const target = targetIdx === -1 ? null : sections[targetIdx];
      if (!target) return res.status(404).json({ ok: false, error: `Раздел «${heading}» не найден` });

      const moduleRules = await fs.readFile(path.join(ROOT, 'system', 'rules', 'module_rules.md'), 'utf-8').catch(() => '');
      const scenarioTemplate = await fs.readFile(path.join(ROOT, 'system', 'rules', 'scenario_template.md'), 'utf-8').catch(() => '');
      const cityMd      = await fs.readFile(path.join(cityDir(city), 'city.md'), 'utf-8').catch(() => '');
      const chars       = await getAllCharacters(city);
      const charCards   = [];
      for (const name of [...pcs, ...npcs]) {
        const ch = chars.find(c => c.name === name || c.name.toLowerCase() === name.toLowerCase());
        if (!ch) continue;
        const cardPath = path.join(charsDir(city), ch.lineageFolder, ch.slug, `${ch.slug}.md`);
        const card = await fs.readFile(cardPath, 'utf-8').catch(() => null);
        if (!card) continue;
        const kind = pcs.includes(name) ? 'ПК' : 'НПС';
        charCards.push(`### ${ch.name} (${kind})\n${card.slice(0, 2000)}`);
      }

      const mainTxt = await fs.readFile(path.join(modDir, `${mod}.md`), 'utf-8').catch(() => '');
      const titleM  = mainTxt.match(/^#\s+(.+)$/m);
      const modTitle = titleM ? titleM[1].replace(/[*[\]]/g, '').trim() : mod;

      const systemPrompt = `Ты — Мастер (Рассказчик) в Vampire: The Masquerade V20. Переписываешь ОДИН раздел уже существующего сценария модуля — остальные разделы менять нельзя, только использовать их как контекст для согласованности.
${isJsonMode ? `\n${regenContractText('section')}\n` : ''}
# ПРАВИЛА МОДУЛЕЙ
${moduleRules.slice(0, 3000)}

# ЭТАЛОН СТРУКТУРЫ СЦЕНАРИЯ [[SCENARIO_TEMPLATE]]
${scenarioTemplate}

# СЕТТИНГ ГОРОДА
${cityMd.slice(0, 2000)}

# УЧАСТНИКИ МОДУЛЯ
${charCards.join('\n\n') || '(не указаны)'}`;

      const userPrompt = `Полный текущий сценарий модуля «${modTitle}» (для контекста и согласованности — НЕ переписывать целиком):

${raw}

---

Перепиши ТОЛЬКО раздел «${heading}». Его текущее содержание:

${target.body}

Требования:
- Учитывай события, имена, локации и факты из ОСТАЛЬНЫХ разделов сценария — новая версия должна оставаться с ними согласованной, не противоречить уже упомянутому за пределами этого раздела.
- Стиль — тот же, что у остального сценария: готический нуар, VtM атмосфера, русский язык.
- Верни ТОЛЬКО новый текст раздела — без строки заголовка «## ${heading}» и без обрамляющих markdown-разделителей «---».${isJsonMode ? '\n\nФОРМАТ ОТВЕТА (режим D): не текст раздела, а СТРОГО JSON по контракту из системного промта. Никакой прозы вокруг JSON.' : ''}`;

      const gen = await makeGenerationClient(req.body?.preferSource || null, req.body?.orModel || null).catch(e => e);
      // Настоящая причина (истёкший вход Claude, нет ключа, Vertex не настроен), а не общее «нет провайдера».
      if (gen instanceof Error) return sendError(res, gen, aiCtx(req));
      _logAiCall(`scenario/${chr}/${mod}: раздел «${heading}»`, gen);
      let newBody;
      let retried = false;
      try {
        if (isJsonMode) {
          // ── Mode D: строгий JSON-контракт (спека generation-mode-d-v2) ──
          const resolveJson = (raw) => {
            const ex = extractJson(raw);
            if (!ex.ok) return { ok: false, errors: [ex.error] };
            return validateRegenJson(ex.value, 'section');
          };
          const attempt = async (user) => (await generate(gen, {
            system: systemPrompt, user, maxTokens: 2500, model: _claudeOnlyModel(gen, 'claude-opus-5'),
          })).text.trim();
          let raw = await attempt(userPrompt);
          if (!raw) return res.status(500).json({ ok: false, ...AI_ERR.EMPTY, error: 'AI вернул пустой ответ.' });
          let check = resolveJson(raw);
          if (!check.ok) {
            // Решение В3 (v1): ровно 1 корректирующий ретрай с дословными ошибками.
            raw = await attempt(`${userPrompt}\n\n${retryAddition(check.errors)}`).catch(() => '');
            retried = true;
            if (raw) check = resolveJson(raw);
          }
          if (!check.ok) {
            return res.status(502).json({ ok: false, ...AI_ERR.INVALID_OUTPUT,
              error: 'Ответ ИИ не прошёл проверку JSON-схемы — сценарий не изменён. Попробуй перегенерировать или сменить модель.',
              validationErrors: check.errors, genMode, retried });
          }
          newBody = check.body;
        } else {
          newBody = (await generate(gen, {
            system: systemPrompt, user: userPrompt, maxTokens: 2500, model: _claudeOnlyModel(gen, 'claude-opus-5'),
          })).text.trim();
        }
      } catch (e) {
        _logAiFail(`scenario/${chr}/${mod}: раздел «${heading}»`, e, gen);
        throw e;
      }
      if (!newBody) return res.status(500).json({ ok: false, ...AI_ERR.EMPTY, error: 'AI вернул пустой ответ.' });

      return await withScenarioLock(scenarioPath, async () => {
        const latest = await readScenario(scenarioPath);
        if (latest === null) return scenarioConflict(res);
        const { sections: latestSections } = parseScenarioSections(latest);
        const latestTarget = latestSections[findScenarioSectionIndex(latestSections, heading, parent)];
        if (JSON.stringify(latestTarget) !== JSON.stringify(target)) return scenarioConflict(res);

        // ── Mode C/D: versioning — save previous version ────────────────────
        if (genModeVersioned(genMode)) {
          try {
            const prevPath = path.join(modDir, 'scenario.prev.md');
            await writeFileAtomic(prevPath, latest, 'utf-8');
          } catch (vErr) {
            console.warn('[scenario-section-regen] versioning error:', vErr.message);
          }
        }

        const sectionUpdated = replaceScenarioSection(latest, heading, newBody, parent);
        const updated = normalizeScenarioHeadings(sectionUpdated);
        await writeFileAtomic(scenarioPath, updated, 'utf-8');
        invalidateChars(city);
        console.log(`[scenario-section] ${city}/${chr}/${mod} → «${heading}» перегенерирован`);
        res.json({ ok: true, scenario: updated, genMode, warnings, ...(isJsonMode ? { retried } : {}) });
      });
    } catch (e) {
      console.error('[scenario-section-regen]', e.message);
      serverError(res, e);
    }
  });

  // ── Scenario, whole block: AI regeneration (GM-справка / Пролог / Сцена N / Финал
  // целиком — родительский `## ` + все его `### `-поля одним вызовом, с учётом уже
  // имеющегося содержимого блока; остальной сценарий — неизменяемый контекст) ──────
  router.post('/api/chronicles/:chr/modules/:mod/scenario/block/regenerate', aiRateLimit, express.json(), async (req, res) => {
    const generate = trackModuleGeneration(req, res, genTextWithRetry);
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ ok: false, error: 'Недопустимое имя' });
      const { heading, pcs = [], npcs = [] } = req.body || {};
      if (!heading) return res.status(400).json({ ok: false, error: 'Не указан блок' });
      // Добор данных из Библиотеки / неполные данные (spec generation-retry-preflight L1).
      if (!(await genPreflight(req, res, city, chars => charsByNames(chars, [...pcs, ...npcs]))).proceed) return;

      const genMode = getGenerationMode(); // snapshot at handler entry
      const warnings = [];
      const isJsonMode = genModeJson(genMode);

      const modDir       = path.join(chroniclesDir(city), chr, 'modules', mod);
      const scenarioPath = path.join(modDir, 'scenario.md');
      const raw = await fs.readFile(scenarioPath, 'utf-8').catch(() => null);
      if (raw == null) return res.status(404).json({ ok: false, error: 'Сценарий не найден' });

      const { sections } = parseScenarioSections(raw);
      const block = findScenarioBlock(sections, heading);
      if (!block) return res.status(404).json({ ok: false, error: `Блок «${heading}» не найден` });
      const [blockHeading, ...children] = block.parts;

      // Текущее содержимое блока в исходном markdown-виде — то же, что видит игрок/ГМ,
      // без строки заголовка «## ...» (её AI переписывать не должен: на неё ссылается
      // подбор сцен во вкладке «Сессии»).
      const currentBlockMd = (blockHeading.body ? blockHeading.body + '\n\n' : '')
        + children.map(c => `### ${c.heading}\n\n${c.body}`).join('\n\n');

      const moduleRules = await fs.readFile(path.join(ROOT, 'system', 'rules', 'module_rules.md'), 'utf-8').catch(() => '');
      const scenarioTemplate = await fs.readFile(path.join(ROOT, 'system', 'rules', 'scenario_template.md'), 'utf-8').catch(() => '');
      const cityMd      = await fs.readFile(path.join(cityDir(city), 'city.md'), 'utf-8').catch(() => '');
      const chars       = await getAllCharacters(city);
      const charCards   = [];
      for (const name of [...pcs, ...npcs]) {
        const ch = chars.find(c => c.name === name || c.name.toLowerCase() === name.toLowerCase());
        if (!ch) continue;
        const cardPath = path.join(charsDir(city), ch.lineageFolder, ch.slug, `${ch.slug}.md`);
        const card = await fs.readFile(cardPath, 'utf-8').catch(() => null);
        if (!card) continue;
        const kind = pcs.includes(name) ? 'ПК' : 'НПС';
        charCards.push(`### ${ch.name} (${kind})\n${card.slice(0, 2000)}`);
      }

      const mainTxt = await fs.readFile(path.join(modDir, `${mod}.md`), 'utf-8').catch(() => '');
      const titleM  = mainTxt.match(/^#\s+(.+)$/m);
      const modTitle = titleM ? titleM[1].replace(/[*[\]]/g, '').trim() : mod;

      const systemPrompt = `Ты — Мастер (Рассказчик) в Vampire: The Masquerade V20. Переписываешь ОДИН смысловой блок уже существующего сценария модуля целиком (заголовок «## ${heading}» со всеми его подразделами «### »)  — остальные блоки менять нельзя, только использовать их как контекст для согласованности.${isJsonMode ? `\n\n${regenContractText('block')}` : ''}

# ПРАВИЛА МОДУЛЕЙ
${moduleRules.slice(0, 3000)}

# ЭТАЛОН СТРУКТУРЫ СЦЕНАРИЯ [[SCENARIO_TEMPLATE]]
${scenarioTemplate}

# СЕТТИНГ ГОРОДА
${cityMd.slice(0, 2000)}

# УЧАСТНИКИ МОДУЛЯ
${charCards.join('\n\n') || '(не указаны)'}`;

      const userPrompt = `Полный текущий сценарий модуля «${modTitle}» (для контекста и согласованности — НЕ переписывать целиком):

${raw}

---

Перепиши блок «${heading}» целиком, с учётом уже имеющейся информации в нём. Его текущее содержание:

${currentBlockMd}

Требования:
- Учитывай события, имена, локации и факты из ОСТАЛЬНЫХ блоков сценария — новая версия должна оставаться с ними согласованной.
- Можешь свободно менять набор и содержание подразделов «### » внутри блока (добавлять/убирать/переписывать), но не переписывай саму строку заголовка «## ${heading}» — на неё ссылается вкладка «Сессии».
- Если блок — сцена, ОБЯЗАТЕЛЬНО сохрани (или добавь, если не было) подраздел «### Колорит» с 2-3 деталями места/времени, которые нельзя перепутать с другим городом.
- Стиль — тот же, что у остального сценария: готический нуар, VtM атмосфера, русский язык.
- Верни ТОЛЬКО новый текст блока начиная СРАЗУ с первого «### » (без строки заголовка «## ${heading}», без обрамляющих markdown-разделителей «---»). Если нужен вводный текст перед первым «### » — начни с него.${isJsonMode ? '\n\nФОРМАТ ОТВЕТА (режим D): не текст блока, а СТРОГО JSON по контракту из системного промта. Никакой прозы вокруг JSON.' : ''}`;

      const gen = await makeGenerationClient(req.body?.preferSource || null, req.body?.orModel || null).catch(e => e);
      // Настоящая причина (истёкший вход Claude, нет ключа, Vertex не настроен), а не общее «нет провайдера».
      if (gen instanceof Error) return sendError(res, gen, aiCtx(req));
      _logAiCall(`scenario/${chr}/${mod}: блок «${heading}»`, gen);
      let newBlockText;
      let retried = false;
      try {
        if (isJsonMode) {
          // ── Mode D: строгий JSON-контракт (спека generation-mode-d-v2) ──
          const needColorit = heading.startsWith('Сцена');
          const resolveJson = (raw) => {
            const ex = extractJson(raw);
            if (!ex.ok) return { ok: false, errors: [ex.error] };
            return validateRegenJson(ex.value, 'block', { requireColorit: needColorit });
          };
          const attempt = async (user) => (await generate(gen, {
            system: systemPrompt, user, maxTokens: 3000, model: _claudeOnlyModel(gen, 'claude-opus-5'),
          })).text.trim();
          let raw = await attempt(userPrompt);
          if (!raw) return res.status(500).json({ ok: false, ...AI_ERR.EMPTY, error: 'AI вернул пустой ответ.' });
          let check = resolveJson(raw);
          if (!check.ok) {
            // Решение В3 (v1): ровно 1 корректирующий ретрай с дословными ошибками.
            raw = await attempt(`${userPrompt}\n\n${retryAddition(check.errors)}`).catch(() => '');
            retried = true;
            if (raw) check = resolveJson(raw);
          }
          if (!check.ok) {
            return res.status(502).json({ ok: false, ...AI_ERR.INVALID_OUTPUT,
              error: 'Ответ ИИ не прошёл проверку JSON-схемы — сценарий не изменён. Попробуй перегенерировать или сменить модель.',
              validationErrors: check.errors, genMode, retried });
          }
          newBlockText = check.body;
        } else {
          newBlockText = (await generate(gen, {
            system: systemPrompt, user: userPrompt, maxTokens: 3000, model: _claudeOnlyModel(gen, 'claude-opus-5'),
          })).text.trim();
        }
      } catch (e) {
        _logAiFail(`scenario/${chr}/${mod}: блок «${heading}»`, e, gen);
        throw e;
      }
      if (!newBlockText) return res.status(500).json({ ok: false, ...AI_ERR.EMPTY, error: 'AI вернул пустой ответ.' });

      return await withScenarioLock(scenarioPath, async () => {
        const latest = await readScenario(scenarioPath);
        if (latest === null) return scenarioConflict(res);
        const { sections: latestSections, preamble: latestPreamble } = parseScenarioSections(latest);
        const latestBlock = findScenarioBlock(latestSections, heading);
        if (!latestBlock || JSON.stringify(latestBlock.parts) !== JSON.stringify(block.parts))
          return scenarioConflict(res);

        // ── Mode C/D: versioning — save previous version ────────────────────
        if (genModeVersioned(genMode)) {
          try {
            const prevPath = path.join(modDir, 'scenario.prev.md');
            await writeFileAtomic(prevPath, latest, 'utf-8');
          } catch (vErr) {
            console.warn('[scenario-block-regen] versioning error:', vErr.message);
          }
        }

        const { intro, children: newChildren } = splitH3Body(newBlockText);
        const newSections = [
          ...latestSections.slice(0, latestBlock.index),
          { heading, body: intro, level: 2, parent: null },
          ...newChildren.map(c => ({ heading: c.heading, body: c.body, level: 3, parent: heading })),
          ...latestSections.slice(latestBlock.end),
        ];
        let updated = serializeScenarioSections(latestPreamble, newSections);
        if (isFinaleHeading(heading) && hasManualSceneMarker(updated)) updated = clearManualSceneMarker(updated);
        updated = normalizeScenarioHeadings(updated);
        await writeFileAtomic(scenarioPath, updated, 'utf-8');
        invalidateChars(city);
        console.log(`[scenario-block] ${city}/${chr}/${mod} → блок «${heading}» перегенерирован`);
        res.json({ ok: true, scenario: updated, genMode, warnings, ...(isJsonMode ? { retried } : {}) });
      });
    } catch (e) {
      console.error('[scenario-block-regen]', e.message);
      serverError(res, e);
    }
  });

  // ── Append in-play session entry (Phase B) ─────────────────────────────────────


  router.put('/api/chronicles/:chr/modules/:mod/scenario', express.json(), async (req, res) => {
    try {
      const city = reqCity(req);
      const { chr, mod } = req.params;
      if (_hasTraversal(chr, mod))
        return res.status(400).json({ error: 'Недопустимое имя' });
      const content = (req.body?.content || '').trim();
      if (!content) return res.status(400).json({ error: 'Пустой сценарий' });

      const modDir      = path.join(chroniclesDir(city), chr, 'modules', mod);
      const scenarioPath = path.join(modDir, 'scenario.md');

      if (!await fs.stat(modDir).catch(() => null))
        return res.status(404).json({ error: 'Модуль не найден' });

      await withScenarioLock(scenarioPath, () => writeFileAtomic(scenarioPath, content.endsWith('\n') ? content : content + '\n', 'utf-8'));
      invalidateChars(city);
      console.log(`[mod-scenario] ${city}/${chr}/${mod} scenario.md rewritten`);
      res.json({ ok: true });
    } catch (e) {
      console.error('[mod-scenario]', e.message);
      serverError(res, e);
    }
  });


  return router;
};
