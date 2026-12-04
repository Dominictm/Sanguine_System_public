// ═══════════════════════════════════════════════════════════════
// Раздел «Настройки → 🧾 Журнал»
// spec doc/design/archive/error-log-2026-11-26, FR2/FR3
// ═══════════════════════════════════════════════════════════════
// Журнал пишет wrapper.js (суточные файлы web/logs/server-*.log); здесь — просмотр хвоста
// выбранного дня, фильтр «только ошибки» и выгрузка архивом. Без wrapper.js файла нет вовсе —
// раздел обязан сказать это прямо, иначе пустой экран ничем не объясняется.

let _logsState = null;   // ответ GET /api/logs
let _logsDay = '';

function _logsEls() {
  return {
    sub:   document.getElementById('logs-sub'),
    state: document.getElementById('logs-state'),
    day:   document.getElementById('logs-day'),
    view:  document.getElementById('logs-view'),
    dl:    document.getElementById('logs-download'),
    depth: document.getElementById('logs-depth'),
  };
}

const _logsErrorsOnly = () =>
  (document.querySelector('#logs-filter input[name="logs-filter"]:checked')?.value || 'errors') === 'errors';

function _logsFmtSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} МБ`
    : bytes >= 1024 ? `${Math.round(bytes / 1024)} КБ` : `${bytes} Б`;
}

async function loadLogsTab() {
  const el = _logsEls();
  if (!el.view) return;
  el.view.textContent = t('ui.loading');
  try {
    // Проверка r.ok обязательна: по сети гость получает 403 (REMOTE_DENY_GET), тело без
    // `wrapper` — и страница врала «сервер без wrapper.js» вместо ошибки доступа (код-ревью).
    _logsState = await fetch('/api/logs').then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
  } catch {
    el.state.className = 'ais-status err';
    el.state.textContent = t('logs.loadError');
    el.view.textContent = '';
    return;
  }

  const files = _logsState.files || [];
  // Журнал не пишется — кнопки скачивания бессмысленны, и причину надо назвать.
  if (!_logsState.wrapper) {
    el.state.className = 'ais-status err';
    el.state.textContent = t('logs.noWrapper');
  } else if (!files.length) {
    el.state.className = 'ais-status';
    el.state.textContent = t('logs.empty');
  } else {
    el.state.className = 'ais-status ok';
    el.state.textContent = t('logs.state', { files: files.length, size: _logsFmtSize(files[0].size) });
  }
  if (el.dl) el.dl.disabled = !_logsState.wrapper || !files.length;
  if (el.sub) el.sub.textContent = files.length ? t('logs.sub', { n: files.length }) : '';

  el.day.innerHTML = files.map(f => `<option value="${escAttr(f.date)}">${escHtml(f.date)} · ${escHtml(_logsFmtSize(f.size))}</option>`).join('');
  if (!files.length) { el.view.textContent = t('logs.empty'); return; }
  _logsDay = files.some(f => f.date === _logsDay) ? _logsDay : files[0].date;
  el.day.value = _logsDay;
  await _logsShowDay();
}

async function _logsShowDay() {
  const el = _logsEls();
  if (!el.view || !_logsDay) return;
  el.view.textContent = t('ui.loading');
  const qs = `?tail=200${_logsErrorsOnly() ? '&errorsOnly=1' : ''}`;
  try {
    const d = await fetch(`/api/logs/${encodeURIComponent(_logsDay)}${qs}`).then(r => r.json());
    if (!d.ok) { el.view.textContent = `⚠ ${d.error || t('ui.err')}`; return; }
    const head = d.truncated ? t('logs.tailNote') + '\n\n' : '';
    el.view.textContent = d.lines.length ? head + d.lines.join('\n') : t('logs.dayEmpty');
    el.view.scrollTop = el.view.scrollHeight;
  } catch {
    el.view.textContent = t('logs.loadError');
  }
}

document.getElementById('logs-day')?.addEventListener('change', e => {
  _logsDay = e.target.value;
  _logsShowDay();
});
document.getElementById('logs-filter')?.addEventListener('change', () => _logsShowDay());
document.getElementById('logs-download')?.addEventListener('click', () => {
  const days = Number(document.getElementById('logs-depth')?.value) || 7;
  // Скачивание — обычный переход по ссылке: ответ отдаётся как attachment.
  window.location.href = `/api/logs/export?days=${days}`;
});
