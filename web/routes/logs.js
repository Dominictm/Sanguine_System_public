'use strict';
// Журнал ошибок: список суточных файлов, чтение хвоста, выгрузка архивом и приём ошибок
// браузера (spec doc/design/archive/error-log-2026-11-26).
//
// Сам журнал пишет НЕ этот модуль: весь stdout/stderr сервера дублирует в
// web/logs/server-ГГГГ-ММ-ДД.log процесс-наблюдатель wrapper.js (суточная ротация, хранение
// 30 дней, ANSI вырезается). Здесь — доступ к этим файлам из интерфейса и один новый источник
// записей: ошибки, случившиеся в браузере (их раньше не ловил никто, и они оставались только
// в DevTools).

const express = require('express');
const path    = require('path');
const fs      = require('fs').promises;
const { serverError, logError } = require('../lib/http');
const { createZip } = require('../lib/zip');

const LOG_DIR  = process.env.VTM_TEST_LOG_DIR || path.join(__dirname, '..', 'logs');
const FILE_RE  = /^server-(\d{4}-\d{2}-\d{2})\.log$/;
const DATE_RE  = /^\d{4}-\d{2}-\d{2}$/;
const TAIL_MAX = 2000;            // строк за один запрос
const TAIL_BYTES = 512 * 1024;    // сколько хвоста файла читаем (журнал бывает мегабайтным)
const EXPORT_MAX_DAYS = 30;       // столько дней и хранит wrapper.js

// Ограничитель приёма клиентских ошибок: роняющий рендер-цикл в браузере способен дать
// тысячи записей в секунду, и журнал нужно защитить от затопления.
const CLIENT_WINDOW_MS = 10_000;
const CLIENT_MAX_IN_WINDOW = 40;
let _clientWindowAt = 0;
let _clientInWindow = 0;
let _clientLimitLogged = false;

const logFileName = date => `server-${date}.log`;

// «2026-13-40» проходит маску, но такого дня нет: сверяем с календарём.
function isRealDate(date) {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

async function listLogFiles() {
  const names = await fs.readdir(LOG_DIR).catch(() => null);
  if (names === null) return null;                     // папки нет — журнал ещё не писался
  const out = [];
  for (const name of names) {
    const m = name.match(FILE_RE);
    if (!m) continue;
    const st = await fs.stat(path.join(LOG_DIR, name)).catch(() => null);
    if (st) out.push({ date: m[1], size: st.size, mtime: st.mtimeMs });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

// Хвост файла без чтения его целиком. Первую строку отбрасываем: она почти наверняка
// обрезана посередине, а показывать «рваную» строку хуже, чем не показывать.
async function readTail(file, bytes = TAIL_BYTES) {
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const from = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - from);
    // Читаем по `bytesRead`, а не по длине буфера: суточный журнал может быть ротирован
    // (а значит — стать короче) между stat и read, и тогда хвост буфера остался бы нулями,
    // которые уехали бы в интерфейс NUL-символами (код-ревью 2026-11-29).
    let got = 0;
    if (buf.length) ({ bytesRead: got } = await fh.read(buf, 0, buf.length, from));
    let text = buf.subarray(0, got).toString('utf-8');
    if (from > 0) text = text.slice(text.indexOf('\n') + 1);
    return { text: text.replace(/^﻿/, ''), truncated: from > 0, size };
  } finally {
    await fh.close();
  }
}

// Строка-ошибка журнала: то, что пишет logError, плюс прежние префиксы, оставшиеся в коде.
const ERROR_LINE_RE = /\[(?:err|error|unhandled|client-error|ai-fail|ai-error)\]/;

// Фильтр «только ошибки» идёт по ВСЕМУ файлу, а не по хвосту: день на несколько мегабайт
// с утренними ошибками отвечал «ошибок не было», потому что в хвосте их уже не было
// (код-ревью 2026-11-28). Файл читается потоком, в памяти — максимум `max` последних
// подходящих строк; `total` говорит, сколько их всего, чтобы отметить обрезку.
async function readErrorLines(file, max) {
  const stream = require('fs').createReadStream(file, { encoding: 'utf-8' });
  const out = [];
  let rest = '';
  let total = 0;
  let first = true;
  const take = line => {
    if (!line.trim() || !ERROR_LINE_RE.test(line)) return;
    total++;
    if (max > 0) {
      out.push(line);
      if (out.length > max) out.shift();
    }
  };
  for await (const chunk of stream) {
    let piece = chunk;
    if (first) { piece = piece.replace(/^﻿/, ''); first = false; }
    const parts = (rest + piece).split('\n');
    rest = parts.pop();
    for (const l of parts) take(l);
  }
  take(rest);
  return { lines: out, total };
}

module.exports = function logsRouter({ isSupervised = () => false } = {}) {
  const router = express.Router();

  // ── Список доступных дней ───────────────────────────────────────────────────
  router.get('/api/logs', async (req, res) => {
    try {
      const files = await listLogFiles();
      const today = new Date().toISOString().slice(0, 10);
      const active = !!files?.some(f => f.date === today);
      const todayErrors = active ? (await readErrorLines(path.join(LOG_DIR, logFileName(today)), 0)).total : 0;
      res.json({
        ok: true,
        wrapper: !!isSupervised(),            // без wrapper.js файл не пишется вообще
        dir: 'web/logs',
        files: files || [],
        active, todayErrors,
      });
    } catch (e) { serverError(res, e); }
  });

  // ── Выгрузка архивом ────────────────────────────────────────────────────────
  router.get('/api/logs/export', async (req, res) => {
    try {
      const raw = req.query.days;
      const days = raw === undefined ? 7 : Number(raw);
      if (!Number.isInteger(days) || days < 1 || days > EXPORT_MAX_DAYS)
        return res.status(400).json({ ok: false, error: `days: целое от 1 до ${EXPORT_MAX_DAYS}` });

      const files = (await listLogFiles()) || [];
      const picked = files.slice(0, days);
      const entries = [];
      for (const f of picked) {
        const data = await fs.readFile(path.join(LOG_DIR, logFileName(f.date))).catch(() => null);
        if (data) entries.push({ name: logFileName(f.date), data });
      }
      entries.push({ name: 'environment.txt', data: await environmentReport({ isSupervised, files }) });

      const zip = createZip(entries);
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="sanguine-logs-${stamp}.zip"`);
      res.send(zip);
    } catch (e) { serverError(res, e); }
  });

  // ── Хвост одного дня ────────────────────────────────────────────────────────
  // Объявлен ПОСЛЕ /api/logs/export — иначе «export» читался бы как дата (та же
  // ловушка, что у /api/locations/control-options).
  router.get('/api/logs/:date', async (req, res) => {
    try {
      const { date } = req.params;
      // Имя файла собирается из ПРОВЕРЕННОЙ даты, а не из параметра — путь наружу не выйдет.
      // Формат И существование даты: «2026-13-40» синтаксически подходит под маску, но
      // такого дня нет — отвечаем 400, а не идём за файлом.
      if (!DATE_RE.test(date) || !isRealDate(date)) return res.status(400).json({ ok: false, error: 'Дата: ГГГГ-ММ-ДД' });
      const rawTail = req.query.tail;
      let tail = rawTail === undefined ? 200 : Number(rawTail);
      if (!Number.isInteger(tail) || tail < 1) return res.status(400).json({ ok: false, error: `tail: целое от 1 до ${TAIL_MAX}` });
      tail = Math.min(tail, TAIL_MAX);

      const file = path.join(LOG_DIR, logFileName(date));
      const st = await fs.stat(file).catch(() => null);
      if (!st) return res.status(404).json({ ok: false, error: 'Журнала за этот день нет' });

      if (req.query.errorsOnly === '1') {
        const { lines, total } = await readErrorLines(file, tail);
        return res.json({ ok: true, date, size: st.size, truncated: total > lines.length, lines, total });
      }
      const { text, truncated, size } = await readTail(file);
      const lines = text.split('\n').filter(l => l.trim());
      const cut = lines.length > tail;
      res.json({ ok: true, date, size, truncated: truncated || cut, lines: lines.slice(-tail) });
    } catch (e) { serverError(res, e); }
  });

  // ── Приём ошибок браузера ───────────────────────────────────────────────────
  // Пишем через logError — тот же префикс «[err]», по которому раздел отбирает строки.
  // В журнал попадают только разобранные поля, каждое обрезано: тело запроса целиком не
  // логируем (в нём может оказаться что угодно со страницы).
  router.post('/api/log/client', express.json({ limit: '256kb' }), (req, res) => {
    const items = Array.isArray(req.body?.items) ? req.body.items : null;
    if (!items) return res.status(400).json({ ok: false, error: 'items: массив записей' });

    const now = Date.now();
    if (now - _clientWindowAt > CLIENT_WINDOW_MS) { _clientWindowAt = now; _clientInWindow = 0; _clientLimitLogged = false; }

    let written = 0, dropped = Math.max(0, items.length - CLIENT_MAX_IN_WINDOW);
    for (const it of items.slice(0, CLIENT_MAX_IN_WINDOW)) {
      if (_clientInWindow >= CLIENT_MAX_IN_WINDOW) { dropped++; continue; }
      const message = String(it?.message || '').slice(0, 500).trim();
      if (!message) { dropped++; continue; }
      const kind  = String(it?.kind || 'error').slice(0, 20);
      const page  = String(it?.page || '').slice(0, 40);
      const url   = String(it?.url || '').slice(0, 300);
      const stack = String(it?.stack || '').slice(0, 2000);
      const count = Number(it?.count) > 1 ? ` ×${Math.min(Number(it.count), 9999)}` : '';
      const where = [page && `страница ${page}`, url && `url ${url}`].filter(Boolean).join(', ');
      logError('client', `${kind}${count}: ${message}${stack ? `\n${stack}` : ''}`, where);
      _clientInWindow++; written++;
    }
    if (dropped && !_clientLimitLogged) {
      _clientLimitLogged = true;
      logError('client', `поток ошибок браузера ограничен: отброшено ${dropped} записей за последние ${CLIENT_WINDOW_MS / 1000} с`);
    }
    res.json({ ok: true, written, dropped });
  });

  return router;
};

// Короткая справка об окружении — то, что нужно для разбора журнала и чего в нём нет.
// Ключи провайдеров сюда не попадают: только факт «настроен / нет».
async function environmentReport({ isSupervised, files }) {
  const pkg = await fs.readFile(path.join(__dirname, '..', 'package.json'), 'utf-8')
    .then(JSON.parse).catch(() => ({}));
  const env = process.env;
  const provider = (label, ...keys) => `${label}: ${keys.some(k => String(env[k] || '').trim()) ? 'настроен' : 'нет'}`;
  return [
    `Sanguine System — справка об окружении`,
    `Снято: ${new Date().toISOString()}`,
    ``,
    `Версия приложения: ${pkg.version || '—'}`,
    `Node: ${process.version}`,
    `Платформа: ${process.platform} ${process.arch}`,
    `Запуск под wrapper.js: ${isSupervised() ? 'да (журнал пишется)' : 'нет (журнал в файл не пишется)'}`,
    `Время работы процесса: ${Math.round(process.uptime())} с`,
    `Режим генерации: ${env.GENERATION_MODE || '—'}`,
    `Город по умолчанию: ${env.CITY || '—'}`,
    ``,
    `Провайдеры:`,
    `  ${provider('OpenRouter', 'OPENROUTER_API_KEY')}`,
    `  ${provider('OpenAI', 'OPENAI_API_KEY')}`,
    `  ${provider('Claude', 'ANTHROPIC_API_KEY')}`,
    `  ${provider('Gemini', 'GEMINI_API_KEY', 'GOOGLE_API_KEY')}`,
    `  LM Studio: ${env.LMSTUDIO_URL || 'по умолчанию'}`,
    `  ComfyUI: ${env.COMFYUI_URL || 'по умолчанию'}`,
    ``,
    `Файлы журнала (${files.length}):`,
    ...files.map(f => `  ${logFileName(f.date)} — ${f.size} байт`),
    ``,
  ].join('\n');
}

module.exports.LOG_DIR = LOG_DIR;
module.exports.ERROR_LINE_RE = ERROR_LINE_RE;
module.exports.readTail = readTail;   // для теста обрезки хвоста по bytesRead
