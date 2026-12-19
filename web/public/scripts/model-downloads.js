'use strict';

(() => {
  const endpoint = '/api/model-downloads';
  const cards = new Map();
  const busyPhases = new Set(['preparing', 'downloading', 'verifying', 'publishing']);
  let timer, request, queued = false;

  function bytes(value) {
    if (value < 1024) return value.toLocaleString() + ' B';
    const unit = value >= 1024 ** 3 ? 3 : value >= 1024 ** 2 ? 2 : 1;
    return (value / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][unit];
  }

  async function api(suffix = '', body) {
    const opts = body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    };
    let response, result;
    try {
      response = await fetch(endpoint + suffix, opts);
      result = await response.json();
    } catch { throw new Error('NETWORK_ERROR'); }
    if (!response.ok) throw new Error(result.code || 'NETWORK_ERROR');
    return result;
  }

  function render(card, model, blocked) {
    const { root, nodes } = card;
    const job = model.job;
    card.model = model;
    card.blocked = blocked;
    const busy = busyPhases.has(job?.state);
    root.hidden = false;
    nodes.title.textContent = model.name;
    nodes.info.textContent = [model.publisher, model.format, bytes(model.size)].join(' · ');
    nodes.license.textContent = model.license;
    nodes.license.href = model.licenseUrl;
    if (card.modelId && model.manualUrl) {
      nodes.manual.href = model.manualUrl;
      nodes.manual.hidden = false;
    }
    nodes.path.textContent = model.destination || t('modelDownload.manualOnly');
    nodes.progress.hidden = !busy;
    nodes.progress.max = model.size;
    nodes.progress.value = job?.receivedBytes || 0;
    nodes.count.textContent = busy ? bytes(nodes.progress.value) + ' / ' + bytes(model.size) : '';
    const key = job?.destinationChanged ? 'error.DESTINATION_CHANGED' : job?.errorCode ? 'error.' + job.errorCode : model.unavailableCode ? 'error.' + model.unavailableCode
      : job?.state === 'installed' && job.detection ? 'detection.' + job.detection : job?.state ? 'state.' + job.state : null;
    const status = key ? t('modelDownload.' + key) : '';
    if (nodes.status.textContent !== status) nodes.status.textContent = status;
    const action = busy && job.state !== 'publishing' ? 'cancel'
      : job?.state === 'installed' && !job.destinationChanged && !job.fileMissing ? (job.detection === 'ready' ? 'select' : 'check') : 'start';
    nodes.action.textContent = t('modelDownload.' + action);
    nodes.action.dataset.action = action;
    nodes.action.hidden = !model.canDownload && action === 'start';
    nodes.action.disabled = card.pending || (action === 'start' && (blocked || busy));
  }

  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const card = cards.get(target);
      if (card) card.visible = isIntersecting;
    }
    refresh();
  });

  function refresh() {
    clearTimeout(timer);
    for (const [node] of cards) if (!node.isConnected) {
      observer.unobserve(node);
      cards.delete(node);
    }
    if (![...cards.values()].some(card => card.visible)) return;
    if (request) { queued = true; return; }
    request = api().then(result => {
      const active = result.models.find(model => busyPhases.has(model.job?.state));
      for (const card of [...cards.values()]) {
        const entries = result.models.filter(entry => entry.engine === card.engine);
        if (!card.modelId) {
          for (const extra of entries.slice(1)) {
            if (![...cards.values()].some(item => item.host === card.host && item.modelId === extra.modelId))
              mount(card.host, card.engine, extra.modelId);
          }
        }
        const model = card.modelId ? entries.find(entry => entry.modelId === card.modelId) : entries[0];
        if (model) render(card, model, !!active && active !== model);
      }
      if (active) timer = setTimeout(refresh, 1000);
    }).catch(error => {
      if (error.message === 'LOCAL_ONLY') return;
      for (const card of cards.values()) {
        if (!card.visible) continue;
        card.root.hidden = false;
        card.nodes.status.textContent = t('modelDownload.error.NETWORK_ERROR');
      }
      timer = setTimeout(refresh, 1000);
    }).finally(() => {
      request = null;
      if (queued) { queued = false; refresh(); }
    });
  }

  function mount(host, engine, modelId = null) {
    if (!host) return;
    const root = document.createElement('div');
    root.className = 'ais-field';
    root.innerHTML = '<div class="ais-label" data-title></div><div class="ais-field-hint" data-info></div>' +
      '<a class="llama-link" data-license target="_blank" rel="noopener noreferrer"></a>' +
      '<a class="llama-link" data-manual target="_blank" rel="noopener noreferrer" hidden></a>' +
      '<div class="ais-field-hint llama-path" data-path></div><progress data-progress hidden></progress>' +
      '<div class="ais-field-hint" data-count></div><div role="status" aria-live="polite" data-status></div>' +
      '<button class="llama-btn" type="button" data-action hidden></button>';
    host.append(root);
    const nodes = Object.fromEntries(['title', 'info', 'license', 'manual', 'path', 'progress', 'count', 'status', 'action']
      .map(key => [key, root.querySelector('[data-' + key + ']')]));
    const card = { root, host, engine, modelId, nodes, visible: false, pending: false, model: null };
    nodes.manual.textContent = t(engine === 'llamacpp' ? 'llama.downloadModel' : 'comfy.downloadModel');
    cards.set(root, card);
    observer.observe(root);
    nodes.progress.setAttribute('aria-label', t('modelDownload.progress'));
    nodes.action.addEventListener('click', async () => {
      const action = nodes.action.dataset.action;
      if (action === 'select') { runAiErrorAction('open-ai-features'); return; }
      if (!card.model || card.pending) return;
      card.pending = true;
      nodes.action.setAttribute('aria-busy', 'true');
      let failure;
      try {
        if (action === 'start') await api('', { modelId: card.model.modelId });
        else await api('/' + encodeURIComponent(card.model.job.id) + '/' + (action === 'check' ? 'recheck' : 'cancel'), {});
      } catch (error) { failure = error.message; }
      finally {
        card.pending = false;
        nodes.action.removeAttribute('aria-busy');
        if (failure) {
          render(card, card.model, card.blocked);
          nodes.status.textContent = t('modelDownload.error.' + failure);
        }
        else refresh();
      }
    });
  }
  window.ModelDownloads = { mount, refresh };
})();
