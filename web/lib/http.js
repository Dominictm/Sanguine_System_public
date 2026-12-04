'use strict';
// Общая HTTP-инфраструктура для server.js и доменных роутеров (routes/*.js):
// цвета терминала, унифицированный 500-ответ, rate-limit для AI-эндпоинтов.
// Вынесено из server.js (E1.2).

// ── Terminal colors ────────────────────────────────────────────────────────────
// Эмитим ANSI-коды только когда терминал реально поддерживает цвета:
// - NO_COLOR — отключает (стандарт no-color.org)
// - FORCE_COLOR — включает принудительно (обход для wrapper, CI)
// - hasColors() — нативная проверка Node.js (на Windows проверяет VT через
//   GetConsoleMode; на Linux/macOS — TERM и пр.). Если нет — fallback на isTTY.
// Если консоль не поддерживает VT, escape-коды не пишутся ни в терминал, ни
// в лог-файл (убирает мусор вида «␛[2m» при работе через PowerShell/cmd).
const _colorSupported = (() => {
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR === '1' || process.env.FORCE_COLOR === 'true') return true;
  if (typeof process.stdout.hasColors === 'function' && process.stdout.hasColors()) return true;
  return !!process.stdout.isTTY;
})();
function _c(code) { return _colorSupported ? `\x1b[${code}m` : ''; }
const C = {
  reset:  _c('0'),
  dim:    _c('2'),
  bold:   _c('1'),
  red:    _c('31'),
  green:  _c('32'),
  yellow: _c('33'),
  cyan:   _c('36'),
  magenta:_c('35'),
  gray:   _c('90'),
};

// Unified 500 response. Always logs the full error (many per-route catches previously
// returned e.message to the client WITHOUT logging it), and returns a stable envelope
// instead of leaking internal messages/paths/stacks. Intentional user-facing errors
// stay as their own explicit res.status(...).json({error: '…'}) calls.
// ── Единая запись ошибки в журнал (spec doc/design/archive/error-log-2026-11-26 FR4) ──
// Один префикс «[err]» и один формат — тег, причина, контекст. По этому префиксу раздел
// «Настройки → Журнал» отбирает строки-ошибки: иначе фильтр пришлось бы угадывать по
// 165 разным вызовам console.* в серверном коде.
function logError(tag, err, ctx = '') {
  const body = err?.stack || err?.message || String(err ?? '');
  console.error(`${C.red}[err]${C.reset} ${tag}${ctx ? ` ${ctx}` : ''} — ${body}`);
}

function serverError(res, e) {
  // Ошибка провайдера ИИ — уже читаемая (lib/ai/errors.js): отдаём конверт
  // целиком, а не безличное «Внутренняя ошибка сервера».
  if (e && e.isAiError) {
    console.error(`${C.red}[ai-error]${C.reset} ${e.code}: ${e.message}${e.details ? `\n  ${e.details.split('\n').join('\n  ')}` : ''}`);
    if (!res.headersSent) res.status(e.status).json(e.toJSON());
    return;
  }
  logError('http', e);
  if (!res.headersSent) res.status(500).json({ error: 'Внутренняя ошибка сервера — подробности в логе сервера.' });
}

// ── Валидация загружаемого изображения (арт персонажа/локации) ───────────────
// Клиентские accept="image/..." и поле ext — только подсказка UI, не защита:
// сервер обязан сам проверить и расширение (белый список), и то, что байты
// действительно начинаются с magic-number заявленного формата — иначе можно
// сохранить произвольный файл (html/svg/js) под безобидным на вид полем
// «Арт» и получить его назад через express.static с угадываемым Content-Type.
const IMAGE_EXT_WHITELIST = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
// Удаление файла из art/ по имени: расширение — из того же белого списка. Иначе ручной запрос
// к ручке «удалить изображение» дотягивается до соседей в той же папке — у района там лежит
// сайдкар промтов art/prompts.json, у всех — .gitkeep (bagReport 2026-11-20).
const isImageFilename = name => {
  const s = String(name || '');
  return s.includes('.') && IMAGE_EXT_WHITELIST.has(s.toLowerCase().split('.').pop());
};
function validateImageUpload(base64, ext) {
  const safeExt = String(ext || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!IMAGE_EXT_WHITELIST.has(safeExt))
    return { ok: false, error: 'Недопустимый формат файла (только jpg/jpeg/png/webp/gif)' };

  let buf;
  try { buf = Buffer.from(String(base64 || ''), 'base64'); } catch { buf = null; }
  if (!buf || buf.length === 0)
    return { ok: false, error: 'Некорректные данные изображения' };

  // Each check only requires as many bytes as its own signature — a short-but-genuine
  // PNG header shouldn't be rejected just because it's shorter than WEBP's 12-byte one.
  const isJpeg = buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
  const isPng  = buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
                 && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A;
  const isGif  = buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
                 && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61; // "GIF87a" / "GIF89a"
  const isWebp = buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
                 buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50; // "RIFF"...."WEBP"
  const matchesExt = { jpg: isJpeg, jpeg: isJpeg, png: isPng, gif: isGif, webp: isWebp }[safeExt];
  if (!matchesExt)
    return { ok: false, error: 'Содержимое файла не похоже на изображение заявленного формата' };

  return { ok: true, ext: safeExt, buffer: buf };
}

// ── Rate-limit для AI-генерации ───────────────────────────────────────────────
// Простой in-memory скользящий счётчик: 20 AI-вызовов в минуту с одного IP.
// Защищает бюджет провайдеров от случайного спама (двойные клики, зацикленный скрипт).
// AI_RATE_LIMIT в окружении поднимает потолок (нужен автотестам: весь сьют
// all.test.js идёт с одного IP в пределах минуты); в проде переменная не задана —
// действует дефолт 20. Сам лимитер тестами не покрыт (429 не ассертится).
const AI_RATE_WINDOW = 60_000;
const AI_RATE_LIMIT  = Number(process.env.AI_RATE_LIMIT) || 20;
const _aiCallLog = new Map(); // ip -> [timestamps]
function aiRateLimit(req, res, next) {
  const ip = req.ip || 'local';
  const now = Date.now();
  const log = (_aiCallLog.get(ip) || []).filter(t => now - t < AI_RATE_WINDOW);
  if (log.length >= AI_RATE_LIMIT) {
    return res.status(429).json({ ok: false, error: 'Слишком много запросов к AI. Подождите минуту.' });
  }
  log.push(now);
  _aiCallLog.set(ip, log);
  next();
}
// Запрос завершился без вызова модели (409 GEN_PREFLIGHT — ждём решения пользователя) —
// возвращаем его слот, иначе диалоги добора съедают лимит (spec generation-retry-preflight).
function refundAiRate(req) {
  const log = _aiCallLog.get(req.ip || 'local');
  if (log && log.length) log.pop();
}
setInterval(() => {
  const cutoff = Date.now() - AI_RATE_WINDOW * 2;
  for (const [ip, log] of _aiCallLog) {
    const fresh = log.filter(t => t > cutoff);
    if (fresh.length === 0) _aiCallLog.delete(ip);
    else _aiCallLog.set(ip, fresh);
  }
}, 300_000).unref();

// ── Retry-on-429 для прямых вызовов Anthropic SDK ─────────────────────────────
// Ветка OpenRouter/OpenAI у каждого AI-эндпоинта сама перебирает модели и
// пережидает 429 (см. routes/generation.js и др.) — но прямой вызов
// client.messages.create() (claude-login OAuth / ANTHROPIC_API_KEY) этого не
// делал: единичный временный rate-limit от Claude.ai сразу проваливал запрос.
// Повторяет с бэкоффом (учитывая Retry-After, если он есть), затем сдаётся с
// тем же {rateLimited:true}, что и OA-ветки.
async function callAnthropicWithRetry(client, params, { attempts = 3, label = 'generation' } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await client.messages.create(params);
    } catch (e) {
      if (e.status !== 429) throw e;
      lastErr = e;
      if (i === attempts - 1) break;
      const retryAfterSec = Number(e.headers?.['retry-after']) || 0;
      const waitMs = retryAfterSec > 0 ? retryAfterSec * 1000 : 1000 * Math.pow(2, i);
      console.warn(`[${label}] 429 от Anthropic, повтор через ${waitMs}мс (попытка ${i + 1}/${attempts})...`);
      await new Promise(r => setTimeout(r, waitMs));
    }
  }
  const err = new Error('Превышен лимит запросов Claude. Подождите минуту и попробуйте снова.');
  err.status = 429;
  err.rateLimited = true;
  throw err;
}

// ── AI-вызовы: провайдер/модель на успехе, статус+сообщение на ошибке ────────
// До этого большинство `catch` вокруг генерации (fill.js, lifecycle.js,
// scenario.js, locations.js и др.) логировали только `err.message` одной
// строкой — не видно было, какой именно эндпойнт/шаг упал и через какого
// провайдера. Из-за этого баг с захардкоженным Claude-ID модели, уходившим в
// OpenRouter (см. коммит с исправлением _claudeOnlyModel), был совершенно
// не виден в консоли сервера — просто пустой список локаций в ответе.
function _logAiCall(label, gen) {
  console.log(`${C.dim}[ai]${C.reset} ${label} → ${C.cyan}${gen?.source || '?'}${C.reset}${gen?.model ? ` (${gen.model})` : ''}`);
}
function _logAiFail(label, err, gen) {
  const status = err?.status ?? err?.statusCode ?? '?';
  // Текст прежний (глаз к нему привык, прежние журналы читаются так же), но строка идёт
  // через logError — чтобы попадать в фильтр «только ошибки» раздела «Журнал».
  logError('ai', err?.message || err, `${label} — ${gen?.source || '?'}${gen?.model ? ` (${gen.model})` : ''} — ${status}`);
}

// ── Валидация загружаемого аудио (звук саундборда) ────────────────────────────
// Тот же риск, что закрывал validateImageUpload (FIX-1) для картинок, был открыт
// для звука (FIX-18, doc/audit/2026-07-28-fix-plan.md): расширение бралось из
// клиентского mimetype без проверки байт — подтверждено live загрузкой
// <script>alert(1)</script> под видом .mp3, отданной обратно express.static().
const AUDIO_EXT_WHITELIST = new Set(['mp3', 'ogg', 'wav']);
function validateAudioUpload(base64, ext) {
  // [^a-z0-9] (not [^a-z]) — unlike image extensions, 'mp3' has a digit that
  // a letters-only strip would silently eat, turning it into 'mp' and always
  // failing the whitelist check below.
  const safeExt = String(ext || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!AUDIO_EXT_WHITELIST.has(safeExt))
    return { ok: false, error: 'Недопустимый формат файла (только mp3/ogg/wav)' };

  let buf;
  try { buf = Buffer.from(String(base64 || ''), 'base64'); } catch { buf = null; }
  if (!buf || buf.length === 0)
    return { ok: false, error: 'Некорректные данные аудио' };

  const isMp3 = buf.length >= 3 &&
    ((buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) || // "ID3"
     (buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0));            // MPEG frame sync
  const isOgg = buf.length >= 4 && buf[0] === 0x4F && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53; // "OggS"
  const isWav = buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
                buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45; // "RIFF"...."WAVE"
  const matchesExt = { mp3: isMp3, ogg: isOgg, wav: isWav }[safeExt];
  if (!matchesExt)
    return { ok: false, error: 'Содержимое файла не похоже на аудио заявленного формата' };

  return { ok: true, ext: safeExt, buffer: buf };
}

// ── Валидация импортируемых файлов (персонажи/города) — whitelist расширений + magic bytes ──────
// Предотвращает загрузку .svg/.html/.js под видом разрешенных форматов (XSS через express.static).
const IMPORT_EXT_WHITELIST = new Set(['md', 'json', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'mp3', 'ogg', 'wav', 'txt', 'yaml', 'yml']);
const IMPORT_MAGIC_BYTES = {
  // Images
  png:  [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
  jpg:  [0xFF, 0xD8, 0xFF],
  jpeg: [0xFF, 0xD8, 0xFF],
  webp: [0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50], // RIFF....WEBP
  gif:  [0x47, 0x49, 0x46, 0x38], // GIF87a/GIF89a
  // Audio
  mp3:  [[0x49, 0x44, 0x33], [0xFF, 0xE0]], // ID3 or MPEG frame sync
  ogg:  [0x4F, 0x67, 0x67, 0x53], // OggS
  wav:  [0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45], // RIFF....WAVE
  // Text-based (no magic bytes required, but extension checked)
  md:   null,
  json: null,
  txt:  null,
  yaml: null,
  yml:  null,
};

function validateImportUpload(base64, ext) {
  const safeExt = String(ext || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!IMPORT_EXT_WHITELIST.has(safeExt)) {
    return { ok: false, error: `Недопустимый формат файла (разрешены: ${[...IMPORT_EXT_WHITELIST].join(', ')})` };
  }

  let buf;
  try { buf = Buffer.from(String(base64 || ''), 'base64'); } catch { buf = null; }
  if (!buf || buf.length === 0) {
    return { ok: false, error: 'Некорректные данные файла' };
  }

  // Check magic bytes if defined for this extension
  const magic = IMPORT_MAGIC_BYTES[safeExt];
  if (magic !== null) {
    const patterns = Array.isArray(magic[0]) ? magic : [magic]; // Support multiple patterns for mp3
    let matched = false;
    for (const pattern of patterns) {
      if (buf.length >= pattern.length) {
        let ok = true;
        for (let i = 0; i < pattern.length; i++) {
          if (buf[i] !== pattern[i]) { ok = false; break; }
        }
        if (ok) { matched = true; break; }
      }
    }
    if (!matched) {
      return { ok: false, error: 'Содержимое файла не похоже на заявленный формат' };
    }
  }

  return { ok: true, ext: safeExt, buffer: buf };
}

module.exports = { C, logError, serverError, aiRateLimit, refundAiRate, callAnthropicWithRetry, _logAiCall, _logAiFail, validateImageUpload, validateAudioUpload, validateImportUpload, isImageFilename };
