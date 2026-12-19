// ═══════════════════════════════════════════════════════════════
// Сбор ошибок браузера в журнал сервера
// spec doc/design/archive/error-log-2026-11-26, FR1
// ═══════════════════════════════════════════════════════════════
// До этого ошибки интерфейса не попадали никуда: window.onerror и unhandledrejection не
// слушал никто, и упавший рендер оставался только в DevTools — в суточный журнал
// web/logs/server-*.log шёл лишь серверный stdout. Этот модуль отправляет их на
// POST /api/log/client, откуда они пишутся в тот же файл с префиксом «[err] client».
//
// Подключается ПЕРВЫМ из скриптов страницы: иначе не поймает ошибки загрузки остальных.
// Патч fetch (?city=) ставится позже в scripts.js и к нашему сбору не относится — сбои
// запросов ловим своим обработчиком ниже, не вмешиваясь в его цепочку.
//
// Правила, которые здесь важнее краткости:
//   • сборщик не имеет права ломать страницу — любой его сбой проглатывается;
//   • свои собственные ошибки он не логирует (иначе рекурсия на отказе сети);
//   • поток ошибок (роняющий цикл перерисовки) ограничен: дедупликация, пачки, лимит на
//     сессию страницы. Сервер ограничивает повторно — он не доверяет клиенту.
(function () {
  'use strict';

  var ENDPOINT = '/api/log/client';
  var FLUSH_MS = 5000;          // не чаще одной отправки в 5 с
  var BATCH_MAX = 20;           // столько записей — отправляем не дожидаясь таймера
  var SESSION_MAX = 100;        // больше за одну сессию страницы не отправляем
  var DEDUP_MS = 60000;         // одинаковая ошибка в этом окне не повторяется

  var queue = [];
  var seen = Object.create(null);   // ключ → { at, item }
  var sent = 0;
  var timer = null;
  var stopped = false;
  var sending = false;

  function pageNow() {
    try {
      var active = document.querySelector('.page.active');
      return active ? String(active.id || '').replace(/^page-/, '') : '';
    } catch (e) { return ''; }
  }

  function push(kind, message, stack, extra) {
    if (stopped) return;
    try {
      message = String(message || '').slice(0, 500);
      if (!message) return;
      stack = String(stack || '').slice(0, 2000);
      // Адрес и код ответа входят в ключ: у сбоев загрузки ресурса и недошедших запросов
      // сообщение одно и то же («не загрузился ресурс»), а стека нет вовсе — без них все
      // адреса схлопывались в одну запись, и за минуту в журнал уезжал только первый
      // сломавшийся URL (код-ревью 2026-11-29).
      var key = kind + '|' + message + '|' + stack.split('\n')[0]
        + '|' + ((extra && extra.url) || '') + '|' + ((extra && extra.status) || '');
      var now = Date.now();
      var hit = seen[key];
      if (hit && now - hit.at < DEDUP_MS) { hit.item.count = (hit.item.count || 1) + 1; return; }

      if (sent + queue.length >= SESSION_MAX) {
        if (!stopped) {
          stopped = true;
          queue.push({ kind: 'limit', message: 'достигнут предел записей за сессию страницы — дальше ошибки не отправляются', page: pageNow() });
          flush();
        }
        return;
      }

      var item = { kind: kind, message: message, stack: stack, page: pageNow(), ts: new Date().toISOString() };
      if (extra && extra.url) item.url = String(extra.url).slice(0, 300);
      if (extra && extra.status) item.status = extra.status;
      seen[key] = { at: now, item: item };
      queue.push(item);

      if (queue.length >= BATCH_MAX) flush();
      else if (!timer) timer = setTimeout(flush, FLUSH_MS);
    } catch (e) { /* сборщик не ломает страницу */ }
  }

  // Остаток очереди (больше BATCH_MAX записей) и отправку «во время отправки» нужно
  // переспросить таймером: иначе хвост не уходил никогда — flush() гасил таймер и
  // выходил по early-return, а перепланировать было некому (код-ревью 2026-11-27).
  function later() {
    if (!timer && queue.length) timer = setTimeout(flush, FLUSH_MS);
  }

  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!queue.length) return;
    if (sending) { later(); return; }
    var items = queue.splice(0, BATCH_MAX);
    sent += items.length;
    sending = true;
    // Свой fetch, в обход патча ?city= и нашего же перехвата сбоев: город журналу не нужен,
    // а ошибка отправки не должна породить новую запись.
    // keepalive — чтобы отправка на pagehide не отменялась вместе со страницей.
    var done = function () { sending = false; later(); };
    try {
      window.fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: items }),
        keepalive: true,
      }).then(done, done);
    } catch (e) { done(); }
  }

  window.addEventListener('error', function (e) {
    // Ошибка загрузки ресурса (img/script/link) приходит без message, зато с target.src
    if (e && e.target && e.target !== window && (e.target.src || e.target.href)) {
      push('resource', 'не загрузился ресурс', '', { url: e.target.src || e.target.href });
      return;
    }
    var err = e && e.error;
    push('error', (e && e.message) || (err && err.message) || 'неизвестная ошибка',
      err && err.stack, { url: e && e.filename ? e.filename + ':' + e.lineno : '' });
  }, true);

  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    push('rejection', (r && (r.message || r)) || 'промис отклонён без причины', r && r.stack);
  });

  // Сбой сети у запроса к своему API: сервер об этом не узнает — запрос до него не дошёл.
  // Ответы 5xx сервер пишет сам (middleware ошибок), дублировать их с клиента не нужно.
  var _fetch = window.fetch.bind(window);
  window.fetch = function (url, opts) {
    var p = _fetch(url, opts);
    try {
      if (!opts?.expectedOffline && typeof url === 'string' && url.indexOf('/api/') === 0 && url.indexOf(ENDPOINT) !== 0) {
        p.catch(function (err) {
          push('fetch', 'запрос не дошёл: ' + ((err && err.message) || err), err && err.stack, { url: url });
        });
      }
    } catch (e) { /* не мешаем запросу */ }
    return p;
  };

  // Накопленное отправляем при уходе со страницы — иначе последняя пачка теряется.
  // На уходе со страницы fetch может не успеть даже с keepalive — sendBeacon ставит
  // запрос в очередь браузера и доживает до отправки; fetch остаётся фолбэком.
  window.addEventListener('pagehide', function () {
    try {
      if (queue.length && navigator.sendBeacon) {
        var items = queue.splice(0, BATCH_MAX);
        sent += items.length;
        var blob = new Blob([JSON.stringify({ items: items })], { type: 'application/json' });
        if (navigator.sendBeacon(ENDPOINT, blob)) return;
        // Не принят — возвращаем записи обратно и пробуем обычным путём.
        queue = items.concat(queue);
        sent -= items.length;
      }
    } catch (e) { /* сборщик не ломает уход со страницы */ }
    flush();
  });

  window.ErrorReport = { push: push, flush: flush, _state: function () { return { sent: sent, queued: queue.length, stopped: stopped }; } };
})();
