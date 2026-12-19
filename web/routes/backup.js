'use strict';
// Роутер «Инструменты → Бэкап»: архивация города(ов) в zip (фоновая задача, без
// 30-секундного таймаута соседних /api/tool и /api/run-tool — Compress-Archive на
// Париже, ~198 МБ, в этот бюджет не укладывается), отдельный маленький архив настроек
// (.env/ключи), и восстановление из zip в два шага (inspect → commit), где inspect
// ничего не трогает на диске проекта, только распаковывает во временную папку и
// проверяет структуру — реальная замена происходит только в commit, после того как
// пользователь увидел точную сводку. Планы: doc/design/archive/2026-08-13-backup-tab-workplan.md,
// doc/design/archive/2026-08-13-backup-tab-techspec.md.

const express = require('express');
const path    = require('path');
const os      = require('os');
const fs      = require('fs').promises;
const crypto  = require('crypto');
const { spawn } = require('child_process');
const { serverError, validateImageUpload } = require('../lib/http');
const libraryArt = require('../lib/library-art');
const { validateZipBeforeExtract, extractZipToDir, extractBackupFile } = require('../lib/zip');
const { isLocalRequest } = require('../lib/access');
const { validateTerritoryArchive, withTerritoryLock } = require('../lib/territory-archive');
const {
  ROOT, CITIES_DIR, cityDir, listCities, dirSize,
  invalidateChars, invalidateLocs, writeFileAtomic,
} = require('../lib/db');
const { parseCityMd } = require('../lib/parsers');

// Слаг не может НАЧИНАТЬСЯ с '_' — slugify() (lib/parsers/shared.js) обрезает ведущие/
// хвостовые '_' у любого настоящего сгенерированного слага, так что реальный город
// под таким именем невозможен в принципе. Важно не только для формы (POST
// /api/backup/city — там и так есть проверка через listCities()), но и для
// restore/inspect, где имя папки берётся из чужого архива БЕЗ сверки со списком
// существующих городов: голый /^[a-z0-9_]+$/ пропустил бы папку "_deleted" или
// "_restore_tmp" — служебные имена, зарезервированные под мягкое удаление/временную
// распаковку самим сервером (см. cities.js DELETE, CITIES_DIR/_restore_tmp ниже).
const CITY_SLUG_RE = /^[a-z0-9][a-z0-9_]*$/;

// Задачи живут в памяти процесса, не на диске — рестарт сервера прерывает
// незавершённый бэкап, что приемлемо для редкой ручной операции.
const _backupJobs  = new Map(); // id → { status, filePath, fileName, error }
const _restoreJobs = new Map(); // id → { extractDir, tmpDir, summary }

// Задачи, за которыми никто не вернулся (скачивание/подтверждение), не должны
// копить временные файлы на диске бесконечно — подчищаем через час.
const BACKUP_UPLOAD_LIMIT = 2 * 1024 ** 3;
const BACKUP_EXPANDED_LIMIT = 4 * 1024 ** 3;
const JOB_TTL_MS = 60 * 60 * 1000;
function _scheduleJobCleanup(map, id, dirToRemove) {
  setTimeout(() => {
    if (!map.has(id)) return;
    map.delete(id);
    fs.rm(dirToRemove, { recursive: true, force: true }).catch(() => {});
  }, JOB_TTL_MS).unref();
}

// Таймер выше живёт в памяти процесса: рестарт сервера (и завершение тестового
// процесса раньше часа) оставляет cities/_restore_tmp/<inspectId>/ на диске навсегда,
// а tools/validate_links.ps1 и поиск потом видят в них «чужие» копии городов.
// Метка возраста — mtime папки: всё моложе TTL может принадлежать проверке, идущей
// в ДРУГОМ процессе (тестовый сервер на соседнем порту делит cities/ с dev-сервером),
// поэтому свежее не трогаем — только то, что заведомо пережило собственный таймер.
async function sweepStaleRestoreTmp(citiesDir = CITIES_DIR, maxAgeMs = JOB_TTL_MS) {
  const tmpRoot = path.join(citiesDir, '_restore_tmp');
  let entries;
  try { entries = await fs.readdir(tmpRoot, { withFileTypes: true }); }
  catch { return 0; }
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const e of entries) {
    // A commit can outlive the process. Never expire its recovery files as previews.
    if (!e.isDirectory() || /^commit-[a-f0-9]{16}$/.test(e.name)) continue;
    const dir = path.join(tmpRoot, e.name);
    try {
      const st = await fs.stat(dir);
      if (st.mtimeMs > cutoff) continue;
      await fs.rm(dir, { recursive: true, force: true });
      removed++;
    } catch { /* занято/исчезло — подберём при следующем старте */ }
  }
  return removed;
}

function runPowerShell(cmd) {
  return new Promise((resolve, reject) => {
    const full = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$OutputEncoding = [System.Text.Encoding]::UTF8',
      '$ErrorActionPreference = "Stop"',
      cmd,
    ].join('; ');
    const ps = spawn('powershell.exe',
      ['-ExecutionPolicy', 'Bypass', '-NoProfile', '-Command', full],
      { cwd: ROOT, env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: '1' } });
    let err = '';
    ps.stderr.on('data', d => { err += d.toString('utf8'); });
    ps.on('error', reject);
    ps.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(err.trim() || `PowerShell завершился с кодом ${code}`));
    });
  });
}

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;

// Пишем по одному блоку, чтобы скорость диска ограничивала чтение из сети.
async function receiveUploadToFile(req, uploadPath, maxBytes) {
  const tooLarge = () => new Error(`Файл слишком большой (предел ${maxBytes / 1024 ** 2} МиБ)`);
  if (Number(req.headers['content-length']) > maxBytes) {
    req.resume();
    throw tooLarge();
  }
  const file = await fs.open(uploadPath, 'wx');
  try {
    let uploaded = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      uploaded += chunk.length;
      if (uploaded > maxBytes) {
        req.resume();
        throw tooLarge();
      }
      await file.writeFile(chunk);
    }
  } finally {
    await file.close();
  }
}

async function displayNameFromDir(dir, fallback) {
  const raw = await fs.readFile(path.join(dir, 'city.md'), 'utf-8').catch(() => '');
  const parsed = raw ? parseCityMd(raw) : null;
  return (parsed && parsed.display) || fallback;
}

async function countFilesRecursive(dir) {
  let n = 0;
  for (const item of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) n += await countFilesRecursive(full);
    else n++;
  }
  return n;
}

// dirSize обходит fs.stat по каждому файлу дерева — для Парижа (~200 МБ, тысячи
// файлов арта) это заметная работа на КАЖДОЕ открытие вкладки. Кэш на минуту —
// вкладку открывают редко, а размер города между двумя открытиями за минуту
// меняется на копейки, не на что смотреть заново.
const _sizeCache = new Map(); // slug → { sizeMb, ts }
const SIZE_CACHE_TTL_MS = 60_000;
async function cachedDirSizeMb(slug) {
  const cached = _sizeCache.get(slug);
  if (cached && Date.now() - cached.ts < SIZE_CACHE_TTL_MS) return cached.sizeMb;
  const sizeMb = Math.round((await dirSize(cityDir(slug))) / 1024 / 1024);
  _sizeCache.set(slug, { sizeMb, ts: Date.now() });
  return sizeMb;
}

// GOOGLE_APPLICATION_CREDENTIALS в .env — АБСОЛЮТНЫЙ путь к service-account ключу
// (его пишет туда routes/tools.js при сохранении настроек). В архиве настроек путь
// приезжает с той машины, где делался бэкап, а сам ключ при восстановлении ложится
// рядом с локальным .env — поэтому значение переписываем на локальное. Иначе после
// переноса на другую машину/в другую папку (главный сценарий этого архива) ADC
// указывает в никуда, Vertex падает на каждой генерации, а restore отчитался «ok».
function retargetAdcPath(envText, localKeyPath) {
  return envText.replace(/^([ \t]*GOOGLE_APPLICATION_CREDENTIALS[ \t]*=).*$/gm,
    (_m, prefix) => prefix + localKeyPath);
}

module.exports = function backupRouterFactory({ envPath, invalidateGeminiClient, scheduleRestart, isSupervised }) {
  const vertexKeyPath = () => path.join(path.dirname(envPath()), '.gemini-vertex-key.json');
  const router = express.Router();
  router.use(['/api/backup/city', '/api/backup/job', '/api/backup/restore'], (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!isLocalRequest(req)) return res.status(403).json({ error: 'Архив города доступен на локальном компьютере.' });
    next();
  });

  sweepStaleRestoreTmp().then(n => {
    if (n) console.log(`[backup] удалено просроченных распаковок restore: ${n}`);
  }).catch(() => {});

  // ── Список городов с размером на диске ──────────────────────────────────────
  router.get('/api/backup/cities-info', async (req, res) => {
    try {
      const slugs = await listCities();
      const cities = await Promise.all(slugs.map(async slug => {
        const [sizeMb, display] = await Promise.all([
          cachedDirSizeMb(slug),
          displayNameFromDir(cityDir(slug), slug),
        ]);
        return { slug, display, sizeMb };
      }));
      res.json({ cities });
    } catch (e) { serverError(res, e); }
  });

  // ── Создание бэкапа одного/нескольких городов (фоновая задача) ─────────────
  router.post('/api/backup/city', express.json(), async (req, res) => {
    const slugs = Array.isArray(req.body?.slugs) ? req.body.slugs : [];
    if (!slugs.length) return res.status(400).json({ error: 'Не выбран ни один город' });
    const cities = await listCities();
    const bad = slugs.find(s => typeof s !== 'string' || !CITY_SLUG_RE.test(s) || !cities.includes(s));
    if (bad !== undefined) return res.status(400).json({ error: `Недопустимый город: ${bad}` });

    const id = crypto.randomBytes(8).toString('hex');
    _backupJobs.set(id, { status: 'running', filePath: null, fileName: null, error: null });
    res.json({ id });

    (async () => {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
      const fileName = slugs.length === 1
        ? `VTM-backup-${slugs[0]}-${timestamp}.zip`
        : `VTM-backup-${slugs.length}cities-${timestamp}.zip`;
      const jobDir  = path.join(os.tmpdir(), `vtm_web_backup_${id}`);
      const zipPath = path.join(jobDir, fileName);
      await fs.mkdir(jobDir, { recursive: true });

      // Compress-Archive с несколькими -Path кладёт содержимое каждой папки под её
      // собственным именем внутри архива (paris/…, balmont/…) — ровно та структура,
      // которую потом ожидает restore/inspect. Без промежуточной копии: архивируем
      // cities/<slug> напрямую, фильтровать внутри города нечего (весь архив = только
      // данные городов, ключи/настройки — отдельный, второй, эндпоинт).
      const pathsArg = slugs.map(s => psQuote(cityDir(s))).join(',');
      const cmd = `Compress-Archive -Path ${pathsArg} -DestinationPath ${psQuote(zipPath)} -CompressionLevel Optimal`;

      try {
        const roots = [...new Set(slugs)].sort().map(cityDir);
        await roots.reduceRight((run, root) => () => withTerritoryLock(root, run), async () => {
          for (const root of roots) await validateTerritoryArchive(root);
          await runPowerShell(cmd);
        })();
        _backupJobs.set(id, { status: 'done', filePath: zipPath, fileName, error: null });
        _scheduleJobCleanup(_backupJobs, id, jobDir);
      } catch (e) {
        _backupJobs.set(id, { status: 'error', filePath: null, fileName: null, error: e.message });
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      }
    })();
  });

  router.get('/api/backup/job/:id', (req, res) => {
    const job = _backupJobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Задача не найдена' });
    res.json({ status: job.status, fileName: job.fileName, error: job.error });
  });

  // Файл НЕ удаляется сразу после отдачи: пользователь может отменить системный
  // диалог «Сохранить как» уже после того, как ответ полностью пришёл в браузер
  // (fetch() отрабатывает независимо от диалога), и тогда повторный клик «Сохранить
  // файл» должен уметь скачать его ещё раз. Реальная уборка — только по TTL
  // (_scheduleJobCleanup, час с момента готовности), не по факту первого GET.
  router.get('/api/backup/job/:id/download', (req, res) => {
    const job = _backupJobs.get(req.params.id);
    if (!job || job.status !== 'done') return res.status(404).json({ error: 'Файл не готов' });
    res.download(job.filePath, job.fileName);
  });

  // ── Бэкап настроек (.env + service-account key + AI-feature-prefs с фронта) ──
  // Синхронно — это килобайты, не сотни мегабайт, фоновая задача не нужна.
  async function libraryArtFiles(root) {
    const entries = [];
    const dirs = await fs.readdir(root, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const dir of dirs) {
      if (!dir.isDirectory() || !libraryArt.validKey(dir.name, 'entry')) continue;
      const files = await fs.readdir(path.join(root, dir.name), { withFileTypes: true });
      for (const file of files) {
        const slug = file.name.slice(0, -4);
        if (file.isFile() && file.name.endsWith('.png') && libraryArt.validKey(dir.name, slug))
          entries.push({ section: dir.name, slug, file: path.join(root, dir.name, file.name) });
      }
    }
    return entries;
  }

  router.post('/api/backup/library-art', async (req, res) => {
    let tmpDir;
    try {
      const entries = await libraryArtFiles(libraryArt.userRoot);
      if (!entries.length) return res.status(404).json({ error: 'Нет пользовательских изображений Библиотеки' });
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vtm_library_art_'));
      const stage = path.join(tmpDir, 'images');
      for (const entry of entries) {
        const target = path.join(stage, entry.section);
        await fs.mkdir(target, { recursive: true });
        await fs.copyFile(entry.file, path.join(target, entry.slug + '.png'));
      }
      const archive = path.join(tmpDir, 'VTM-library-art.zip');
      await runPowerShell('Compress-Archive -Path ' + psQuote(path.join(stage, '*')) + ' -DestinationPath ' + psQuote(archive));
      res.download(archive, 'VTM-library-art.zip', async () => {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      });
    } catch (error) {
      if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      serverError(res, error);
    }
  });

  router.post('/api/backup/library-art/restore', async (req, res) => {
    let tmpDir;
    try {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vtm_library_restore_'));
      const upload = path.join(tmpDir, 'upload.zip');
      await receiveUploadToFile(req, upload, BACKUP_UPLOAD_LIMIT);
      const extracted = path.join(tmpDir, 'images');
      try {
        await extractBackupFile(upload, extracted, { maxTotalUncompressed: BACKUP_EXPANDED_LIMIT, maxEntries: 5000 });
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
      const entries = await libraryArtFiles(extracted);
      if (!entries.length) return res.status(400).json({ error: 'В архиве нет изображений Библиотеки' });
      for (const entry of entries) {
        const data = Buffer.alloc(8);
        const image = await fs.open(entry.file, 'r');
        try { await image.read(data, 0, data.length, 0); }
        finally { await image.close(); }
        if (!validateImageUpload(data.toString('base64'), 'png').ok)
          return res.status(400).json({ error: 'Повреждённое изображение: ' + entry.section + '/' + entry.slug });
      }
      let restored = 0;
      const conflicts = [];
      for (const entry of entries) {
        const target = path.join(libraryArt.userRoot, entry.section);
        await fs.mkdir(target, { recursive: true });
        try {
          await fs.copyFile(entry.file, path.join(target, entry.slug + '.png'), require('node:fs').constants.COPYFILE_EXCL);
          restored++;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          conflicts.push(entry.section + '/' + entry.slug);
        }
      }
      res.json({ ok: true, restored, conflicts });
    } catch (error) { serverError(res, error); }
    finally { if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {}); }
  });

  router.post('/api/backup/settings', express.json(), async (req, res) => {
    let tmpDir;
    try {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vtm_settings_backup_'));
      const stageDir = path.join(tmpDir, 'stage');
      await fs.mkdir(stageDir, { recursive: true });

      await fs.copyFile(envPath(), path.join(stageDir, '.env')).catch(() => {});
      await fs.copyFile(vertexKeyPath(), path.join(stageDir, '.gemini-vertex-key.json')).catch(() => {});
      if (req.body?.aiFeaturePrefs)
        await fs.writeFile(path.join(stageDir, 'ai-feature-prefs.json'), String(req.body.aiFeaturePrefs), 'utf-8');

      const staged = await fs.readdir(stageDir).catch(() => []);
      if (!staged.length) return res.status(404).json({ error: 'Нечего сохранять — настройки не найдены' });

      const fileName = `VTM-settings-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16)}.zip`;
      const zipPath  = path.join(tmpDir, fileName);
      await runPowerShell(`Compress-Archive -Path ${psQuote(path.join(stageDir, '*'))} -DestinationPath ${psQuote(zipPath)} -CompressionLevel Optimal`);

      res.download(zipPath, fileName, async () => {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      });
    } catch (e) {
      if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      serverError(res, e);
    }
  });

  // ── Восстановление настроек — синхронно, один POST (архив настроек — единицы
  // файлов, не сотни мегабайт городского архива; двухшаговый inspect→commit,
  // оправданный у городов размером и риском, здесь избыточен — подтверждение
  // происходит на клиенте до отправки файла). .env и vertex-key пишутся независимо
  // друг от друга (не транзакционно — это разные, не связанные артефакты), каждый
  // через writeFileAtomic. ai-feature-prefs физически не существует на сервере
  // (это localStorage браузера) — сервер только возвращает его клиенту, запись
  // делает сам клиент.
  router.post('/api/backup/settings/restore', async (req, res) => {
    let tmpDir;
    try {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vtm_settings_restore_'));
      const uploadPath = path.join(tmpDir, 'upload.zip');

      // 20 МБ — щедрый запас над реальным размером архива настроек (единицы
      // килобайт), но не 1 ГБ, как у городов: файлу из трёх текстовых/JSON
      // документов взяться большим неоткуда, разумный предел — просто барьер
      // от неограниченной записи на диск (см. тот же приём в restore/inspect
      // городов, тот же receiveUploadToFile с другим maxBytes).
      await receiveUploadToFile(req, uploadPath, 20 * 1024 * 1024);

      // ── Zip pre-validation (Code-review fixes Ф1) ───────────────────────────
      const zipBuf = await fs.readFile(uploadPath);
      const zipValidation = validateZipBeforeExtract(zipBuf, { maxTotalUncompressed: 50 * 1024 * 1024, maxEntries: 1000 });
      if (!zipValidation.ok) {
        return res.status(400).json({ error: zipValidation.error });
      }

      const extractDir = path.join(tmpDir, 'extracted');
      // Битый/не-zip файл — ошибка ВВОДА пользователя, а не сбой сервера: отвечаем
      // 400 с внятным текстом, как это делает restore/inspect у городов, а не
      // выпадаем в generic 500 через serverError. Распаковка — чистым Node'ом
      // (extractZipToDir), а не Expand-Archive: на части Windows-образов тот
      // падает перегрузкой ExtractToDirectory (падения CI).
      try {
        await extractZipToDir(zipBuf, extractDir);
      } catch (e) {
        return res.status(400).json({ error: 'Не удалось разобрать архив: ' + e.message });
      }

      const envSrc    = path.join(extractDir, '.env');
      const vertexSrc = path.join(extractDir, '.gemini-vertex-key.json');
      const prefsSrc  = path.join(extractDir, 'ai-feature-prefs.json');

      const hasEnv = await fs.stat(envSrc).then(() => true).catch(() => false);
      if (!hasEnv) return res.status(400).json({ error: 'В архиве нет .env — это не похоже на архив настроек' });

      // Откат прежней версии — один слот, перезаписывается при каждом восстановлении
      // (не растущая история, как cities/_deleted/: секреты не должны бесконтрольно
      // копиться на диске). web/.backups/ — директория целиком в .gitignore (не по
      // имени файла, как web/.env/web/.gemini-vertex-key.json сейчас) — иначе файл
      // отката с другим именем мог бы случайно уйти в git при широком git add.
      const backupDir = path.join(ROOT, 'web', '.backups', 'env');
      await fs.mkdir(backupDir, { recursive: true });

      const results = {};
      // Частичный сбой (.env лёг, а vertex-key/prefs — нет) не должен выглядеть как
      // полный успех: собираем warnings тем же приёмом, что уже используется на
      // других эндпоинтах (cities.js), клиент показывает их warning-тостами.
      const warnings = [];

      await fs.copyFile(envPath(), path.join(backupDir, '.env.previous')).catch(() => {});
      let envText = null;
      try {
        envText = retargetAdcPath(await fs.readFile(envSrc, 'utf-8'), vertexKeyPath());
        await writeFileAtomic(envPath(), envText, 'utf-8');
        results.env = 'ok';
      } catch (e) {
        console.error('[settings-restore] .env:', e.message);
        results.env = 'error: ' + e.message;
      }

      const hasVertex = await fs.stat(vertexSrc).then(() => true).catch(() => false);
      if (hasVertex) {
        await fs.copyFile(vertexKeyPath(), path.join(backupDir, '.gemini-vertex-key.json.previous')).catch(() => {});
        try {
          const vertexRaw = await fs.readFile(vertexSrc, 'utf-8');
          let parsed;
          try { parsed = JSON.parse(vertexRaw); }
          catch { throw new Error('не удалось разобрать JSON — файл в архиве повреждён или не является service-account ключом'); }
          if (!parsed || parsed.type !== 'service_account')
            throw new Error('ожидается ключ типа "service_account" (в архиве — не он)');
          // Канонический формат независимо от того, как файл был отформатирован в
          // архиве — то же самое уже делает ручное редактирование (tools.js), одним
          // способом записи ключа на диск меньше расхождений.
          await writeFileAtomic(vertexKeyPath(), JSON.stringify(parsed, null, 2), 'utf-8');
          results.vertexKey = 'ok';
        } catch (e) {
          console.error('[settings-restore] vertex-key:', e.message);
          results.vertexKey = 'error: ' + e.message;
          warnings.push('Ключ Vertex AI не восстановлен: ' + e.message);
        }
      }

      let aiFeaturePrefs = null;
      const prefsRaw = await fs.readFile(prefsSrc, 'utf-8').catch(() => null);
      if (prefsRaw !== null) {
        // Битый JSON не блокирует остальное, но и не проходит молча: «файла в архиве
        // не было» (старый архив/пустой localStorage — норма) и «файл был, но битый»
        // (сбой) раньше одинаково давали aiFeaturePrefs:null и не различались.
        try { JSON.parse(prefsRaw); aiFeaturePrefs = prefsRaw; }
        catch { warnings.push('Настройки моделей по функциям не восстановлены: ai-feature-prefs.json в архиве повреждён'); }
      }

      // Настройки требуют Vertex, а ключа на диске так и нет (в архиве его не было
      // или он не прошёл валидацию): .env применился, но генерация упадёт при первом
      // же обращении — предупреждаем сразу, а не оставляем «AI сломался без причины».
      if (results.env === 'ok' && /^[ \t]*GEMINI_AUTH_TYPE[ \t]*=[ \t]*vertex[ \t]*$/m.test(envText || '')) {
        const keyOnDisk = await fs.stat(vertexKeyPath()).then(() => true).catch(() => false);
        if (!keyOnDisk) warnings.push(
          'В настройках выбран Vertex AI, но файла service-account ключа нет — загрузи ключ заново в «Настройки → Подключение AI».');
      }

      // .env — единственный ОБЯЗАТЕЛЬНЫЙ артефакт архива; если именно его запись
      // не удалась, restart бессмыслен (ничего не изменилось для перезагрузки) и
      // клиент не должен получить впечатление успеха только по HTTP 200 — ok
      // отражает исход записи .env, а не просто «запрос обработан без 500».
      const envOk = results.env === 'ok';
      invalidateGeminiClient();
      res.json({
        ok: envOk, results, aiFeaturePrefs,
        ...(warnings.length ? { warnings } : {}),
        needsRestart: envOk, supervised: isSupervised(),
      });
      if (envOk) scheduleRestart('[settings-restore]');
    } catch (e) {
      serverError(res, e);
    } finally {
      if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // ── Восстановление, шаг 1: принять zip, распаковать, проверить — ничего в
  // cities/ на этом этапе не трогается. Приём — сырым потоком мимо express.json:
  // общий лимит тела (20mb, server.js) и сам факт, что body-parser метит req._body
  // при первом успешном парсинге (см. комментарий про /api/audio в server.js), делают
  // JSON/base64 непригодными для бинарника в сотни мегабайт. Content-Type должен
  // быть НЕ application/json — иначе общий express.json() выше по цепочке его съест.
  router.post('/api/backup/restore/inspect', (req, res) => {
    const inspectId = crypto.randomBytes(8).toString('hex');
    let extractDirForCleanup = null;
    (async () => {

      // Приём zip'а — во временную папку ОС (не переживается rename'ом, годится
      // любой диск). Распаковка — НЕ туда: commit ниже переносит папку города из
      // extractDir в cities/<slug> через fs.rename(), а Node's rename() кидает
      // EXDEV при переносе между разными физическими дисками (обычная раскладка
      // Windows — TEMP на системном диске, проект на другом). extractDir поэтому
      // живёт под cities/_restore_tmp/ — тот же диск, что и cities/<slug>, ровно
      // как cities/_deleted/ уже используется для мягкого удаления/отката.
      const uploadDir = path.join(os.tmpdir(), `vtm_restore_upload_${inspectId}`);
      await fs.mkdir(uploadDir, { recursive: true });
      const uploadPath = path.join(uploadDir, 'upload.zip');

      const extractDir = path.join(CITIES_DIR, '_restore_tmp', inspectId);
      extractDirForCleanup = extractDir;
      try {
        await receiveUploadToFile(req, uploadPath, BACKUP_UPLOAD_LIMIT);
        await fs.mkdir(extractDir, { recursive: true });
        await extractBackupFile(uploadPath, extractDir, { maxTotalUncompressed: BACKUP_EXPANDED_LIMIT, maxEntries: 10000 });
      } finally {
        await fs.rm(uploadDir, { recursive: true, force: true }).catch(() => {});
      }

      const entries = (await fs.readdir(extractDir, { withFileTypes: true })).filter(e => e.isDirectory());
      if (!entries.length) throw new Error('В архиве не найдено ни одной папки города');

      const cities = await listCities();
      const summary = [];
      for (const dirent of entries) {
        const slug = dirent.name;
        if (!CITY_SLUG_RE.test(slug)) throw new Error(`Недопустимое имя папки в архиве: ${slug}`);
        const candidatePath = path.join(extractDir, slug);
        const hasCityMd = await fs.stat(path.join(candidatePath, 'city.md')).then(stat => stat.isFile()).catch(() => false);
        if (!hasCityMd) throw new Error(`Папка «${slug}» в архиве не похожа на город (нет city.md)`);
        await validateTerritoryArchive(candidatePath);
        const [fileCount, sizeBytes, display] = await Promise.all([
          countFilesRecursive(candidatePath),
          dirSize(candidatePath),
          displayNameFromDir(candidatePath, slug),
        ]);
        summary.push({ slug, display, fileCount, sizeMb: Math.round(sizeBytes / 1024 / 1024), exists: cities.includes(slug) });
      }

      _restoreJobs.set(inspectId, { extractDir, tmpDir: extractDir, summary });
      _scheduleJobCleanup(_restoreJobs, inspectId, extractDir);
      res.json({ inspectId, summary });
    })().catch(async e => {
      if (extractDirForCleanup) await fs.rm(extractDirForCleanup, { recursive: true, force: true }).catch(() => {});
      res.status(400).json({ error: 'Не удалось разобрать архив: ' + e.message });
    });
  });

  // ── Восстановление, шаг 2: применить ранее проверенный inspect. Существующие
  // города откатываются в cities/_deleted/ (тот же механизм, что DELETE
  // /api/cities/:slug в cities.js) — восстановление не стирает, а замещает.
  router.post('/api/backup/restore/commit', express.json(), async (req, res) => {
    const inspectId = req.body?.inspectId;
    const job = _restoreJobs.get(inspectId);
    if (!job || job.claimed) return res.status(404).json({ error: 'Проверка архива истекла — загрузите файл заново' });
    // Reject duplicate requests immediately, but keep the expiry timer effective if staging fails.
    job.claimed = true;

    // Claim the preview before changing any city, including across a server restart.
    const recovery = path.join(CITIES_DIR, '_restore_tmp', 'commit-' + inspectId);
    try {
      await fs.rename(job.extractDir, recovery);
      _restoreJobs.delete(inspectId);
    } catch (error) {
      console.error('[restore-commit] staging failed', error);
      return res.status(500).json({ error: 'Не удалось подготовить восстановление. Города не изменены. Загрузите архив заново.' });
    }

    const results = [];
    let previousCityPath = null;
    try {
      for (const item of job.summary) {
        const src = path.join(recovery, item.slug);
        const root = cityDir(item.slug);
        await withTerritoryLock(root, async () => {
          const cityCard = await fs.stat(path.join(src, 'city.md'));
          if (!cityCard.isFile()) throw new Error('Ожидался файл city.md');
          await validateTerritoryArchive(src);
          let rollbackDest;
          if (await fs.stat(root).then(() => true, error => {
            if (error.code === 'ENOENT') return false;
            throw error;
          })) {
            const deletedDir = path.join(CITIES_DIR, '_deleted');
            await fs.mkdir(deletedDir, { recursive: true });
            rollbackDest = path.join(deletedDir, `${item.slug}__before_restore_${Date.now()}`);
            await fs.rename(root, rollbackDest);
          }
          try { await fs.rename(src, root); }
          catch (error) {
            if (rollbackDest) {
              previousCityPath = path.relative(ROOT, rollbackDest).replace(/\\/g, '/');
              await fs.rename(rollbackDest, root);
              previousCityPath = null;
            }
            throw error;
          }
          results.push({ slug: item.slug, rolledBackTo: rollbackDest ? path.relative(ROOT, rollbackDest).replace(/\\/g, '/') : null });
          invalidateChars(item.slug);
          invalidateLocs(item.slug);
        });
      }
      await fs.rm(recovery, { recursive: true, force: true }).catch(error => {
        console.warn('[restore-commit] cleanup failed', recovery, error);
      });
      res.json({ ok: true, results });
    } catch (e) {
      const failedSlug = job.summary[results.length].slug;
      const pending = job.summary.slice(results.length + 1).map(item => item.slug);
      const recoveryDir = path.relative(ROOT, recovery).replace(/\\/g, '/');
      console.error('[restore-commit]', failedSlug, e, recoveryDir, previousCityPath);
      res.status(500).json({
        ok: false, code: 'CITY_RESTORE_INTERRUPTED',
        error: `Сбой при восстановлении города «${failedSlug}». Восстановлено городов: ${results.length}. Оставшиеся файлы: ${recoveryDir}.`,
        results, failedSlug, pending, recoveryDir, previousCityPath,
      });
    }
  });

  return router;
};

module.exports.sweepStaleRestoreTmp = sweepStaleRestoreTmp;
