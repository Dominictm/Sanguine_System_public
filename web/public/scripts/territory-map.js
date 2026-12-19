'use strict';

const territoryPanel = document.getElementById('territory-map-panel');
let territorySession;
let leafletReady;

function loadTerritoryLeaflet() {
  if (leafletReady) return leafletReady;
  const load = (tag, attributes) => new Promise((resolve, reject) => {
    const element = Object.assign(document.createElement(tag), attributes);
    element.onload = resolve;
    element.onerror = () => { element.remove(); reject(new Error('asset')); };
    document.head.append(element);
  });
  leafletReady = Promise.all([
    load('link', { rel: 'stylesheet', href: 'vendor/leaflet/leaflet.css' }),
    load('script', { src: 'vendor/leaflet/leaflet.js' }),
  ]).catch(error => { leafletReady = null; throw error; });
  return leafletReady;
}

function closeTerritoryMap() {
  if (!territorySession) return;
  territorySession.abort.abort();
  territorySession.map?.remove();
  territorySession = null;
}

async function confirmTerritoryLeave() {
  const session = territorySession;
  if (!session?.dirty?.()) return true;
  if (!await showConfirm(t('territory.discardDraft'))) return false;
  if (territorySession === session) session.discard?.();
  return true;
}

async function openTerritoryMap() {
  closeTerritoryMap();
  const session = {
    abort: new AbortController(),
    base: `/api/territory-map/${encodeURIComponent(CITY)}`,
    city: CITY,
  };
  territorySession = session;
  window.addEventListener('beforeunload', event => {
    if (!session.dirty?.()) return;
    event.preventDefault();
    event.returnValue = true;
  }, { signal: session.abort.signal });
  territoryPanel.innerHTML = `
    <div class="territory-toolbar">
      <button type="button" class="btn-submit btn-secondary" data-map-home>${escHtml(t('territory.home'))}</button>
      <button type="button" class="btn-submit btn-secondary" data-map-fullscreen>${escHtml(t('territory.fullscreen'))}</button>
      <label>${escHtml(t('territory.historyDate'))} <input type="date" data-map-date></label>
      <button type="button" class="btn-submit btn-secondary" data-map-current>${escHtml(t('territory.current'))}</button>
      <button type="button" class="btn-submit btn-secondary" data-map-retry hidden>${escHtml(t('territory.retry'))}</button>
    </div>
    <p data-map-status role="status" aria-live="polite"></p>
    <div data-map-political-controls hidden></div>
    <div class="territory-workspace" data-map-workspace hidden>
      <div class="territory-canvas" aria-label="${escAttr(t('territory.tab'))}"></div>
      <div class="territory-list">
        <section data-map-markers hidden>
          <h2>${escHtml(t('territory.markers'))}</h2>
          <label><input type="checkbox" data-map-marker-visible checked> ${escHtml(t('territory.markerShow'))}</label>
          <button type="button" class="btn-submit btn-secondary" data-map-marker-add hidden>${escHtml(t('territory.markerAdd'))}</button>
          <ul data-map-marker-list></ul>
        </section>
        <section data-map-boundary hidden>
          <h2>${escHtml(t('territory.cityBoundary'))}</h2>
          <p data-map-boundary-source></p>
          <button type="button" class="btn-submit btn-secondary" data-map-boundary-edit hidden>${escHtml(t('territory.boundaryEdit'))}</button>
        </section>
        <h2>${escHtml(t('territory.boundaries'))}</h2>
        <ul data-map-list></ul>
        <section data-map-domains hidden>
          <h2>${escHtml(t('territory.domains'))}</h2>
          <ul data-map-domain-list></ul>
          <button type="button" class="btn-submit btn-secondary" data-map-domain-add hidden>${escHtml(t('territory.domainAdd'))}</button>
        </section>
      </div>
      <aside data-map-political-details hidden></aside>
    </div>
    <form class="territory-editor" data-map-editor hidden>
      <label data-map-domain-name>${escHtml(t('territory.domainName'))} <input name="name" maxlength="120" required></label>
      <label data-map-marker-picker hidden>${escHtml(t('territory.markerLocation'))} <select name="location"></select></label>
      <label>${escHtml(t('territory.historyDate'))} <input name="date" type="date" required></label>
      <label class="territory-coordinates"><span data-map-coordinate-label>${escHtml(t('territory.vertices'))}</span>
        <span id="territory-coordinate-help"></span>
        <textarea name="vertices" rows="5" aria-describedby="territory-coordinate-help" spellcheck="false" required></textarea>
      </label>
      <button type="button" class="btn-submit btn-secondary" data-map-boundary-part hidden>${escHtml(t('territory.boundaryPart'))}</button>
      <button type="button" class="btn-submit btn-secondary" data-map-boundary-hole hidden>${escHtml(t('territory.boundaryHole'))}</button>
      <details data-map-politics hidden><summary>${escHtml(t('territory.politics'))}</summary><div data-map-politics-fields></div></details>
      <button type="submit" class="btn-submit btn-secondary">${escHtml(t('territory.preview'))}</button>
      <button type="button" class="btn-submit" data-map-domain-save disabled>${escHtml(t('territory.domainSave'))}</button>
      <button type="button" class="btn-submit btn-secondary" data-map-domain-delete>${escHtml(t('territory.domainDelete'))}</button>
      <button type="button" class="btn-submit btn-secondary" data-map-domain-refresh hidden>${escHtml(t('territory.domainRefresh'))}</button>
      <button type="button" class="btn-submit btn-secondary" data-map-domain-cancel>${escHtml(t('ui.btn.cancel'))}</button>
      <output data-map-domain-status role="status" aria-live="polite"></output>
      <ul data-map-boundary-impact hidden></ul>
    </form>
    <section data-map-analytics hidden></section>
    <details class="territory-import" data-map-import hidden>
      <summary>${escHtml(t('territory.setup'))}</summary>
      <div class="territory-toolbar">
        <label>${escHtml(t('territory.catalog'))} <input type="search" data-map-query value="${escAttr(document.getElementById('city-switch-name')?.textContent?.trim() || CITY)}"></label>
        <button type="button" class="btn-submit btn-secondary" data-map-search>${escHtml(t('territory.find'))}</button>
        <div data-map-results role="status"></div>
      </div>
      <form>
        <label>${escHtml(t('territory.file'))} <input name="geojson" type="file" accept=".json,.geojson,application/geo+json,application/json"></label>
        <label>${escHtml(t('territory.imageFile'))} <input name="image" type="file" accept="image/png,image/jpeg,image/webp"></label>
        <label>${escHtml(t('territory.source'))} <input name="source" maxlength="500" required></label>
        <label>${escHtml(t('territory.license'))} <input name="license" maxlength="240" required></label>
        <label>${escHtml(t('territory.attribution'))} <input name="attribution" maxlength="500" required></label>
        <details data-map-period><summary>${escHtml(t('territory.period'))}</summary>
          <label>${escHtml(t('territory.datasetDate'))} <input type="date" name="datasetDate"></label>
          <label>${escHtml(t('territory.validFrom'))} <input type="date" name="validFrom"></label>
          <label>${escHtml(t('territory.validTo'))} <input type="date" name="validTo"></label>
        </details>
        <label>${escHtml(t('territory.gameDate'))} <input name="date" type="date" required></label>
        <details data-map-district-matches hidden><summary>${escHtml(t('territory.districtMatches'))}</summary><div></div></details>
        <label data-map-keep-image hidden><input name="keepCoordinates" type="checkbox"> ${escHtml(t('territory.keepCoordinates'))}</label>
        <button type="button" class="btn-submit btn-secondary" data-map-preview>${escHtml(t('territory.preview'))}</button>
        <button type="submit" class="btn-submit" disabled>${escHtml(t('territory.install'))}</button>
        <span data-map-import-status role="status" aria-live="polite"></span>
      </form>
    </details>`;

  const form = territoryPanel.querySelector('[data-map-import] form');
  const install = form.querySelector('[type="submit"]');
  const preview = form.querySelector('[data-map-preview]');
  const importStatus = form.querySelector('[data-map-import-status]');
  const districtMatches = form.querySelector('[data-map-district-matches]');
  const keepImage = form.querySelector('[data-map-keep-image]');
  const period = form.querySelector('[data-map-period]');
  const date = territoryPanel.querySelector('[data-map-date]');
  const retry = territoryPanel.querySelector('[data-map-retry]');
  const active = () => territorySession === session && CITY === session.city;
  const status = (key, params) => { territoryPanel.querySelector('[data-map-status]').textContent = t(key, params); };
  const get = async (suffix, data) => {
    const response = await fetch(session.base + suffix, {
      signal: session.abort.signal,
      ...(data && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => ({}));
      const error = new Error(t('territory.error.general'));
      error.code = response.status === 403 ? 'local_only' : problem.code;
      throw error;
    }
    return response.json();
  };
  const errorText = error => {
    const key = `territory.error.${error.code || ''}`;
    return error.code && t(key) !== key ? t(key) : error.message || t('territory.error.general');
  };
  const editor = bindTerritoryEditor(session, { active, get, draw: (at, revision) => draw(at, revision), errorText });
  session.dirty = editor.dirty;
  session.discard = editor.discard;
  const setPreview = async result => {
    if (editor.editing()) return;
    session.preview = {
      type: 'installGeography',
      geojson: result.geography,
      revision: session.revision,
      previewToken: result.previewToken,
      packageId: result.metadata?.id ?? null,
    };
    keepImage.hidden = true;
    period.hidden = false;
    form.elements.keepCoordinates.checked = false;
    const mappings = districtMatches.querySelector('div');
    mappings.replaceChildren();
    districtMatches.hidden = !Object.keys(result.matches?.proposed ?? {}).length;
    for (const feature of result.geography.features.filter(item => item.properties.role === 'district')) {
      const row = document.createElement('label');
      row.textContent = feature.properties.name || feature.id;
      const select = document.createElement('select');
      select.dataset.featureId = feature.id;
      select.add(new Option(t('territory.unmatchedDistrict'), ''));
      for (const district of result.matches?.districts ?? []) select.add(new Option(district.name, district.slug));
      select.value = result.matches?.proposed?.[feature.id] ?? '';
      row.append(select);
      mappings.append(row);
    }
    for (const field of ['source', 'license', 'attribution']) {
      if (result.metadata) form.elements[field].value = result.metadata[field];
      form.elements[field].readOnly = Boolean(result.metadata);
      form.elements[field].required = true;
    }
    install.disabled = false;
    importStatus.textContent = t('territory.previewResult', { features: result.featureCount, vertices: result.vertexCount });
    const candidate = session.preview;
    await loadTerritoryLeaflet();
    if (!active() || session.preview !== candidate || date.value || editor.editing()) return;
    ++drawSequence;
    editor.clear();
    territoryPanel.querySelector('[data-map-workspace]').hidden = false;
    session.layer?.remove();
    renderTerritoryGeography(session, result.geography, result.metadata || { attribution: '', license: '' });
    status('territory.preview');
  };
  const search = territoryPanel.querySelector('[data-map-search]');
  const results = territoryPanel.querySelector('[data-map-results]');
  const query = territoryPanel.querySelector('[data-map-query]');
  search.addEventListener('click', async () => {
    search.disabled = true;
    results.replaceChildren();
    try {
      const { packages } = await get(`/catalog?q=${encodeURIComponent(query.value)}`);
      if (!active()) return;
      if (!packages.length) results.textContent = t('territory.noPackage');
      for (const item of packages) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-submit btn-secondary';
        button.textContent = [item.name, item.region, item.country, item.datasetDate,
          item.hasDistricts ? '' : t('territory.noPackageDistricts')].filter(Boolean).join(' · ');
        button.addEventListener('click', async () => {
          button.disabled = true;
          try {
            const result = await get('/imports/preview', { packageId: item.id });
            if (active()) {
              form.elements.geojson.value = '';
              form.elements.image.value = '';
              await setPreview(result);
            }
          } catch (error) {
            if (active()) importStatus.textContent = errorText(error);
          } finally { button.disabled = false; }
        });
        results.append(button);
      }
    } catch (error) {
      if (active()) results.textContent = errorText(error);
    } finally { search.disabled = false; }
  });
  query.addEventListener('keydown', event => {
    if (event.key === 'Enter') search.click();
  });

  let drawSequence = 0;
  async function draw(at = '', revision = null) {
    const sequence = ++drawSequence;
    session.historyDate = at;
    retry.hidden = true;
    session.cameraKey = null;
    editor.clear();
    status('ui.loading');
    try {
      const state = await get(revision ? `?revision=${revision}` : at ? `?at=${encodeURIComponent(at)}` : '');
      if (!active() || sequence !== drawSequence) return;
      if (!at) {
        session.revision = state.revision;
        session.hasBase = Boolean(state.geography || state.image);
        session.view = state;
      }
      const workspace = territoryPanel.querySelector('[data-map-workspace]');
      const importer = territoryPanel.querySelector('[data-map-import]');
      importer.hidden = Boolean(at);
      session.layer?.remove();
      workspace.hidden = !state.geography && !state.image;
      if (!state.geography && !state.image) {
        session.setStreetLayer?.(false);
        importer.open = !at;
        status(at ? 'territory.noHistory' : 'territory.empty');
        return;
      }
      const [geography] = await Promise.all([
        state.geography ? get(`/geography/${state.geography.version}`) : null,
        loadTerritoryLeaflet(),
      ]);
      if (!active() || sequence !== drawSequence) return;
      if (state.image) {
        renderTerritoryImage(session, state.image, `${session.base}/images/${state.image.version}`);
      } else {
        renderTerritoryGeography(session, geography, state.geography, state.districtInsights);
      }
      editor.render(state, !at && !session.preview);
      const version = (state.image || state.geography).version;
      const cameraKey = `territory-camera:${session.city}:${version}`;
      let restored = false;
      if (!at && !session.initialCamera) {
        try {
          const saved = JSON.parse(localStorage.getItem(cameraKey));
          if (saved?.center?.length === 2 && saved.center.every(Number.isFinite) && Number.isFinite(saved.zoom)) {
            session.map.setView(saved.center, saved.zoom, { animate: false });
            restored = true;
          }
        } catch {}
      }
      if (!restored) fitTerritoryOverview(session);
      session.initialCamera = true;
      if (!at) session.cameraKey = cameraKey;
      status(at ? 'territory.historyRevision' : 'territory.revision', { n: state.revision });
      if (state.geography) {
        const metadata = state.geography;
        const gameDay = at || state.date;
        const out = (metadata.validFrom && gameDay < metadata.validFrom) || (metadata.validTo && gameDay > metadata.validTo);
        const warning = out ? t('territory.dateOutside')
          : !metadata.validFrom && !metadata.validTo ? t('territory.dateUnknown') : '';
        const source = [metadata.datasetDate ? t('territory.dateModern', { date: metadata.datasetDate }) : '', warning]
          .filter(Boolean).join(' ');
        if (source) territoryPanel.querySelector('[data-map-status]').textContent += ` · ${source}`;
      }
    } catch (error) {
      if (!active() || sequence !== drawSequence) return;
      territoryPanel.querySelector('[data-map-status]').textContent = errorText(error);
      retry.hidden = false;
      retry.onclick = () => draw(at, revision);
    }
  }

  function resetPreview() {
    if (session.preview?.packageId) {
      for (const field of ['source', 'license', 'attribution']) form.elements[field].value = '';
    }
    session.preview = null;
    keepImage.hidden = true;
    districtMatches.hidden = true;
    period.hidden = Boolean(form.elements.image.files.length);
    form.elements.keepCoordinates.checked = false;
    for (const field of ['source', 'license', 'attribution']) {
      form.elements[field].readOnly = false;
      form.elements[field].required = !form.elements.image.files.length;
    }
    install.disabled = true;
    importStatus.textContent = '';
    draw(date.value);
  }
  form.elements.geojson.addEventListener('change', () => {
    form.elements.image.value = '';
    resetPreview();
  });
  form.elements.image.addEventListener('change', () => {
    form.elements.geojson.value = '';
    resetPreview();
  });
  preview.addEventListener('click', async () => {
    const raster = form.elements.image.files[0];
    const file = form.elements.geojson.files[0];
    if (!file && !raster) { importStatus.textContent = t('territory.selectFile'); return; }
    preview.disabled = true;
    try {
      if (raster) {
        importStatus.textContent = t('territory.preparingImage');
        const { url, originalWidth, originalHeight } = await territoryRasterDataUrl(raster);
        if (!active() || form.elements.image.files[0] !== raster || date.value || editor.editing()) return;
        const normalized = url.slice(url.indexOf(',') + 1);
        const [result] = await Promise.all([get('/images/preview', { image: normalized }), loadTerritoryLeaflet()]);
        if (!active() || form.elements.image.files[0] !== raster || date.value || editor.editing()) return;
        ++drawSequence;
        editor.clear();
        session.preview = {
          type: 'installImage', image: normalized, revision: session.revision, previewToken: result.previewToken,
          imageInfo: { width: result.width, height: result.height },
        };
        districtMatches.hidden = true;
        period.hidden = true;
        const previous = session.view?.image;
        keepImage.hidden = !previous || previous.width * result.height !== previous.height * result.width;
        form.elements.keepCoordinates.checked = false;
        territoryPanel.querySelector('[data-map-workspace]').hidden = false;
        session.layer?.remove();
        renderTerritoryImage(session, { width: result.width, height: result.height }, url);
        install.disabled = false;
        const resized = originalWidth !== result.width || originalHeight !== result.height;
        importStatus.textContent = t(resized ? 'territory.imageResized' : 'territory.imagePreview', {
          originalWidth, originalHeight, width: result.width, height: result.height,
        });
        status('territory.preview');
        return;
      }
      if (file.size > 4 * 1024 * 1024) throw new Error(t('territory.error.fileSize'));
      let geojson;
      try { geojson = JSON.parse(await file.text()); }
      catch { throw new Error(t('territory.error.invalid_collection')); }
      const result = await get('/imports/preview', { geojson });
      if (!active() || form.elements.geojson.files[0] !== file) return;
      await setPreview(result);
    } catch (error) {
      if (active()) importStatus.textContent = errorText(error);
    } finally { preview.disabled = false; }
  });
  form.elements.keepCoordinates.addEventListener('change', () => {
    const candidate = session.preview;
    if (candidate?.type !== 'installImage' || !session.view?.image || keepImage.hidden) return;
    editor.clear();
    if (form.elements.keepCoordinates.checked) {
      editor.render({ ...session.view, image: candidate.imageInfo }, false);
      fitTerritoryOverview(session);
    }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!session.preview || install.disabled) return;
    const candidate = session.preview;
    const fields = new FormData(form);
    const payload = {
      type: session.preview.type, baseRevision: session.preview.revision,
      date: fields.get('date'), source: fields.get('source'), license: fields.get('license'),
      attribution: fields.get('attribution'), geojson: session.preview.geojson,
      image: session.preview.image,
      previewToken: session.preview.previewToken, packageId: session.preview.packageId,
    };
    if (candidate.type === 'installImage') payload.keepCoordinates = !keepImage.hidden && form.elements.keepCoordinates.checked;
    else {
      for (const field of ['datasetDate', 'validFrom', 'validTo']) {
        if (fields.get(field)) payload[field] = fields.get(field);
      }
      if (!districtMatches.hidden) payload.districtLinks = Object.fromEntries([...districtMatches.querySelectorAll('select')]
        .filter(select => select.value).map(select => [select.dataset.featureId, select.value]));
    }
    install.disabled = true;
    const count = (session.view?.domains.length ?? 0) + (session.view?.markers.length ?? 0);
    const changeMessage = t(payload.keepCoordinates ? 'territory.keepCoordinatesConfirm' : 'territory.replace');
    const confirmation = !payload.keepCoordinates && count ? `${changeMessage} ${t('territory.replaceObjects', { count })}` : changeMessage;
    if (session.hasBase && !await showConfirm(confirmation, { confirmText: t('territory.install') })) {
      if (active() && session.preview === candidate) install.disabled = false;
      return;
    }
    if (!active() || session.preview !== candidate || date.value) return;
    const signature = JSON.stringify(payload);
    if (session.pending?.signature !== signature) session.pending = { signature, id: crypto.randomUUID() };
    try {
      await get('/commands', { ...payload, operationId: session.pending.id });
      if (!active()) return;
      session.preview = null;
      form.reset();
      importStatus.textContent = t('territory.installed');
      await draw();
    } catch (error) {
      if (!active()) return;
      importStatus.textContent = errorText(error);
      if (error.code === 'revision_conflict' || error.code === 'invalid_preview') {
        session.preview = null;
        await draw();
      } else install.disabled = false;
    }
  });
  date.addEventListener('change', async () => {
    if (session.dirty?.() && !await confirmTerritoryLeave()) {
      date.value = session.historyDate ?? '';
      return;
    }
    session.historyDate = date.value;
    draw(date.value);
  });
  territoryPanel.querySelector('[data-map-current]').addEventListener('click', async () => {
    if (session.dirty?.() && !await confirmTerritoryLeave()) return;
    date.value = '';
    session.historyDate = '';
    if (session.preview) resetPreview();
    else draw();
  });
  territoryPanel.querySelector('[data-map-home]').addEventListener('click', () => {
    fitTerritoryOverview(session);
  });
  territoryPanel.querySelector('[data-map-fullscreen]').addEventListener('click', async () => {
    try {
      if (document.fullscreenElement === territoryPanel) await document.exitFullscreen();
      else await territoryPanel.requestFullscreen();
      session.map?.invalidateSize();
    } catch { status('territory.error.general'); }
  });
  await draw();
}

async function territoryRasterDataUrl(file) {
  if (file.size > 12 * 1024 * 1024) throw new Error(t('territory.error.rasterFileSize'));
  let bitmap;
  try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { throw new Error(t('territory.error.invalid_image')); }
  try {
    const { width: originalWidth, height: originalHeight } = bitmap;
    const maxSide = 4096;
    const maxPixels = 4_194_304;
    const maxBytes = 3 * 1024 * 1024;
    let divisor = originalWidth;
    for (let remainder = originalHeight; remainder;) [divisor, remainder] = [remainder, divisor % remainder];
    let scale = Math.min(1, maxSide / originalWidth, maxSide / originalHeight,
      Math.sqrt(maxPixels / (originalWidth * originalHeight)));
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error(t('territory.error.invalid_image'));
    for (;;) {
      // An exact ratio keeps resized replacements compatible with existing schematic coordinates.
      const exactScale = Math.floor(divisor * scale) / divisor;
      if (exactScale >= scale * 0.99) scale = exactScale;
      canvas.width = Math.max(1, Math.floor(originalWidth * scale + 1e-9));
      canvas.height = Math.max(1, Math.floor(originalHeight * scale + 1e-9));
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!png) throw new Error(t('territory.error.invalid_image'));
      if (png.size <= maxBytes) {
        const url = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error(t('territory.error.invalid_image')));
          reader.readAsDataURL(png);
        });
        return { url, originalWidth, originalHeight };
      }
      if (canvas.width === 1 && canvas.height === 1) throw new Error(t('territory.error.invalid_image'));
      scale *= Math.min(0.9, 0.97 * Math.sqrt(maxBytes / png.size));
    }
  } finally { bitmap.close(); }
}

function bindTerritoryEditor(session, { active, get, draw, errorText }) {
  const section = territoryPanel.querySelector('[data-map-domains]');
  const list = section.querySelector('[data-map-domain-list]');
  const add = section.querySelector('[data-map-domain-add]');
  const markers = territoryPanel.querySelector('[data-map-markers]');
  const markerList = markers.querySelector('[data-map-marker-list]');
  const markerAdd = markers.querySelector('[data-map-marker-add]');
  const markerVisible = markers.querySelector('[data-map-marker-visible]');
  try { markerVisible.checked = localStorage.getItem(`territory-markers:${session.city}`) !== 'off'; } catch {}
  const boundarySection = territoryPanel.querySelector('[data-map-boundary]');
  const boundaryEdit = boundarySection.querySelector('[data-map-boundary-edit]');
  const form = territoryPanel.querySelector('[data-map-editor]');
  const fields = form.elements;
  const save = form.querySelector('[data-map-domain-save]');
  const remove = form.querySelector('[data-map-domain-delete]');
  const refresh = form.querySelector('[data-map-domain-refresh]');
  const cancel = form.querySelector('[data-map-domain-cancel]');
  const preview = form.querySelector('[type="submit"]');
  const part = form.querySelector('[data-map-boundary-part]');
  const hole = form.querySelector('[data-map-boundary-hole]');
  const impacts = form.querySelector('[data-map-boundary-impact]');
  const feedback = form.querySelector('output');
  const importer = territoryPanel.querySelector('[data-map-import]');
  const history = territoryPanel.querySelectorAll('[data-map-date], [data-map-current]');
  let layer;
  let markerLayer;
  let visibleMarkers;
  let sketch;
  let state;
  let draft;
  const percent = new Intl.NumberFormat(document.documentElement.lang || 'ru', { style: 'percent', maximumFractionDigits: 2 });
  const decimal = new Intl.NumberFormat(document.documentElement.lang || 'ru', { maximumFractionDigits: 2 });
  const political = bindTerritoryPolitics({ session, active, get, draw, errorText, toLatLng, toPoint,
    edit: (domain, trigger) => start(domain, trigger), canEdit: () => !draft });

  function toLatLng([x, y]) {
    return state.image ? [-y * state.image.height, x * state.image.width] : [y, x];
  }

  function toPoint({ lat, lng }) {
    return (state.image ? [lng / state.image.width, -lat / state.image.height] : [lng, lat])
      .map(value => Number(value.toFixed(8)));
  }

  function vertices(text) {
    return text.trim().split(/\n/).filter(line => line.trim()).map(line => {
      const parts = line.split(',').map(part => part.trim());
      return parts.length === 2 && parts.every(part => /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(part))
        ? parts.map(Number) : null;
    });
  }

  function readPolygons() {
    const text = fields.vertices.value;
    if (draft.marker) return [[vertices(text)]];
    return text.replace(/\r/g, '').split(/^[ \t]*---[ \t]*$/m).map(polygon =>
      polygon.replace(/^[\n \t]+/, '').split(/\n[ \t]*\n/).map(vertices));
  }

  function writePolygons(polygons) {
    fields.vertices.value = polygons.map(polygon =>
      polygon.map(ring => ring.map(point => point.join(', ')).join('\n')).join('\n\n')).join('\n---\n');
  }

  function boundaryPolygons(boundary) {
    const { geometry } = boundary;
    return geometry.polygons ?? (geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates);
  }

  function validPoint(point) {
    return point?.every((value, i) => Number.isFinite(value)
      && (state.image ? value >= 0 && value <= 1 : Math.abs(value) <= (i === 0 ? 180 : 90)));
  }

  function invalidate() {
    draft.candidate = null;
    save.disabled = true;
    save.textContent = t(draft.marker ? 'territory.markerSave' : draft.boundary ? 'territory.boundarySave' : 'territory.domainSave');
    feedback.textContent = '';
    impacts.hidden = true;
    impacts.replaceChildren();
  }

  function drawSketch() {
    sketch?.remove();
    sketch = L.layerGroup().addTo(session.map);
    const polygons = readPolygons();
    const points = polygons.flat(2);
    if (!points.length || points.length > 50_000 || !points.every(validPoint)) return;
    const options = { interactive: false, color: 'var(--accent-strong)', dashArray: '6 4', fillOpacity: draft.boundary ? 0 : 0.22 };
    for (const polygon of polygons) {
      const paths = polygon.map(ring => ring.map(toLatLng));
      const closed = paths.filter(path => path.length >= 3);
      if (closed.length) L.polygon(closed, options).addTo(sketch);
      paths.filter(path => path.length > 0 && path.length < 3).forEach(path => L.polyline(path, options).addTo(sketch));
    }
    if (points.length > 400 && !draft.marker) return;
    for (const ring of polygons.flat()) {
      ring.forEach((point, index) => {
        const icon = L.divIcon({ className: 'territory-vertex', iconSize: [16, 16] });
        L.marker(toLatLng(point), { icon, draggable: true, keyboard: false, autoPan: true })
          .on('dragend', event => {
            if (draft.busy) { drawSketch(); return; }
            const updated = toPoint(event.target.getLatLng());
            if (validPoint(updated)) {
              ring[index] = updated;
              writePolygons(polygons);
              draft.dirty = true;
              invalidate();
            }
            drawSketch();
          }).on('contextmenu', event => {
            if (draft.busy || draft.marker) return;
            L.DomEvent.stop(event.originalEvent);
            ring.splice(index, 1);
            writePolygons(polygons);
            draft.dirty = true;
            invalidate();
            drawSketch();
          }).addTo(sketch);
      });
    }
  }

  function addPoint(event) {
    if (!draft || draft.busy) return;
    const polygons = readPolygons();
    const points = polygons.flat(2);
    const point = toPoint(event.latlng);
    if (!validPoint(point)) return;
    if (draft.marker) {
      fields.vertices.value = point.join(', ');
    } else {
      if (!points.every(validPoint) || points.length >= 49_999) return;
      polygons.at(-1).at(-1).push(point);
      writePolygons(polygons);
    }
    invalidate();
    draft.dirty = true;
    drawSketch();
  }

  function end() {
    if (!draft) return;
    draft = null;
    session.map.off('click', addPoint);
    session.map.getContainer().classList.remove('territory-drawing');
    sketch?.remove();
    sketch = null;
    form.hidden = true;
    importer.hidden = false;
    history.forEach(control => { control.disabled = false; });
    add.disabled = false;
    boundaryEdit.disabled = false;
    markerAdd.disabled = false;
    markerVisible.disabled = false;
    toggleMarkers();
    list.querySelectorAll('button').forEach(button => { button.disabled = false; });
  }

  function updateMarkerPicker(selected) {
    fields.location.replaceChildren(new Option(t('territory.markerChoose'), ''));
    for (const location of [...(state.locations ?? [])].sort((a, b) => a.title.localeCompare(b.title))) {
      fields.location.add(new Option(location.title, location.slug));
    }
    fields.location.value = selected;
  }

  async function start(entity, trigger, { boundary = false, marker = false } = {}) {
    if (draft || session.preview) return;
    if (political.dirty() && !await political.leavePanel(false)) return;
    if (!state || draft || session.preview) return;
    draft = { id: boundary || marker ? undefined : entity?.id ?? crypto.randomUUID(), trigger, boundary, marker,
      slug: marker ? entity?.slug ?? '' : undefined };
    form.reset();
    fields.name.value = entity?.name ?? '';
    fields.date.min = state.date ?? '';
    fields.date.value = state.date ?? '';
    if (boundary && state.boundary) {
      writePolygons(boundaryPolygons(state.boundary).map(polygon => polygon.map(ring => ring.slice(0, -1))));
    } else if (marker) {
      updateMarkerPicker(entity?.slug ?? '');
      fields.vertices.value = entity?.point.join(', ') ?? '';
    } else if (entity) {
      const geometry = entity.geometry;
      const polygons = geometry.ring ? [[geometry.ring]] : boundaryPolygons(entity);
      writePolygons(polygons.map(polygon => polygon.map(ring => ring.slice(0, -1))));
    }
    const coordinatesHelp = t(state.image ? 'territory.imageCoordinates' : 'territory.geographyCoordinates');
    form.querySelector('#territory-coordinate-help').textContent =
      marker ? t(state.image ? 'territory.markerCoordinatesImage' : 'territory.markerCoordinatesWgs')
        : `${coordinatesHelp} ${t('territory.boundaryCoordinates')}`;
    form.querySelector('[data-map-coordinate-label]').textContent = t(marker ? 'territory.markerPoint' : 'territory.vertices');
    fields.location.closest('label').hidden = !marker;
    fields.location.required = marker;
    fields.name.closest('label').hidden = boundary || marker;
    fields.name.required = !boundary && !marker;
    remove.hidden = boundary ? state.boundary?.source !== 'custom' : !entity;
    remove.textContent = t(marker ? 'territory.markerRemove' : boundary ? 'territory.boundaryReset' : 'territory.domainDelete');
    part.hidden = marker;
    hole.hidden = marker;
    political.form(state, entity, !boundary && !marker);
    refresh.hidden = true;
    form.hidden = false;
    importer.hidden = true;
    history.forEach(control => { control.disabled = true; });
    add.disabled = true;
    boundaryEdit.disabled = true;
    markerAdd.disabled = true;
    markerVisible.disabled = true;
    session.map.closePopup();
    toggleMarkers();
    list.querySelectorAll('button').forEach(button => { button.disabled = true; });
    session.map.getContainer().classList.add('territory-drawing');
    session.map.on('click', addPoint);
    invalidate();
    setBusy(false);
    drawSketch();
    (marker ? fields.location : boundary ? fields.vertices : fields.name).focus({ preventScroll: true });
  }

  function clear() {
    end();
    political.clear();
    layer?.remove();
    layer = null;
    markerLayer?.remove();
    markerLayer = null;
    visibleMarkers?.remove();
    visibleMarkers = null;
    session.map?.off('zoomend', toggleMarkers);
    session.markerBounds = null;
    markers.hidden = true;
    markerList.replaceChildren();
    state = null;
    session.boundaryBounds = null;
    boundarySection.hidden = true;
    section.hidden = true;
    list.replaceChildren();
  }

  function render(view, editable) {
    state = view;
    section.hidden = !editable && !view.domains.length;
    add.hidden = !editable;
    boundarySection.hidden = false;
    boundaryEdit.hidden = !editable;
    boundarySection.querySelector('[data-map-boundary-source]').textContent =
      t(`territory.boundarySource.${view.boundary?.source ?? 'none'}`);
    layer?.remove();
    list.replaceChildren();
    layer = L.layerGroup().addTo(session.map);
    session.boundaryBounds = null;
    if (view.boundary) {
      const outline = drawBoundary(view.boundary, layer, false);
      session.boundaryBounds = outline.getBounds();
    }
    renderMarkers(view, editable);
    const domainLayers = [];
    for (const domain of view.domains) {
      const polygons = domain.geometry.ring ? [[domain.geometry.ring]] : boundaryPolygons(domain);
      const description = domain.coverage?.outside ? `${domain.name} · ${t('territory.outsideBoundary')}` : domain.name;
      const shape = L.polygon(polygons.map(polygon => polygon.map(ring => ring.map(toLatLng))), {
        color: 'var(--accent-strong)', weight: 3, fillColor: 'var(--accent)', fillOpacity: 0.38,
      }).bindTooltip(escHtml(description));
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.disabled = Boolean(draft);
      button.textContent = description;
      const select = async () => {
        if (draft) return;
        if (!await political.details([domain], button) || state !== view) return;
        session.map.fitBounds(shape.getBounds(), { padding: [24, 24] });
        if (editable) start(domain, button);
      };
      button.addEventListener('click', select);
      shape.on('click', event => {
        if (draft) return;
        if (political.traceCut(event.latlng)) {
          L.DomEvent.stopPropagation(event.originalEvent);
          return;
        }
        L.DomEvent.stopPropagation(event.originalEvent);
        political.pick(event.latlng, domain, button);
      });
      item.append(button);
      list.append(item);
      domainLayers.push({ domain, shape, item });
    }
    political.render(view, editable, domainLayers, layer);
  }

  function toggleMarkers() {
    if (!markerLayer) return;
    visibleMarkers?.remove();
    visibleMarkers = L.layerGroup();
    session.markerBounds = null;
    if (markerVisible.checked) {
      const bounds = markerLayer.getBounds();
      if (bounds.isValid()) session.markerBounds = bounds;
      const groups = new Map();
      markerLayer.eachLayer(pin => {
        const point = session.map.project(pin.getLatLng());
        const key = `${Math.floor(point.x / 44)},${Math.floor(point.y / 44)}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(pin);
      });
      visibleMarkers.addTo(session.map);
      for (const pins of groups.values()) {
        if (pins.length === 1 || draft) {
          for (const pin of pins) {
            pin.addTo(visibleMarkers);
            pin.getElement().tabIndex = draft ? -1 : 0;
          }
          continue;
        }
        const clusterBounds = L.latLngBounds(pins.map(pin => pin.getLatLng()));
        const icon = L.divIcon({ className: 'territory-marker-cluster', iconSize: [32, 32], html: String(pins.length) });
        const cluster = L.marker(clusterBounds.getCenter(), {
          icon, title: t('territory.cluster', { count: pins.length }),
        }).addTo(visibleMarkers);
        cluster.on('click', () => {
          const next = session.map.getBoundsZoom(clusterBounds, false, L.point(40, 40));
          if (Number.isFinite(next) && next > session.map.getZoom() && session.map.getZoom() < 19) {
            session.map.setView(clusterBounds.getCenter(), Math.min(next, session.map.getZoom() + 2, 19));
            return;
          }
          const list = document.createElement('div');
          for (const pin of pins) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = pin.options.title;
            button.addEventListener('click', () => pin.getPopup().setLatLng(pin.getLatLng()).openOn(session.map));
            list.append(button);
          }
          cluster.bindPopup(list).openPopup();
        });
      }
    }
    markerList.hidden = !markerVisible.checked;
    markerList.querySelectorAll('button').forEach(button => { button.disabled = Boolean(draft); });
  }

  function renderMarkers(view, editable) {
    markers.hidden = !editable && !view.markers.length;
    markerAdd.hidden = !editable || !view.locations?.length;
    markerLayer?.remove();
    markerLayer = L.featureGroup();
    session.map.off('zoomend', toggleMarkers).on('zoomend', toggleMarkers);
    markerList.replaceChildren();
    for (const location of view.markers) {
      const assignment = view.assignments.find(item => item.slug === location.slug);
      const important = assignment?.weight >= 4;
      const label = [location.title, location.highRisk ? t('territory.markerHighRisk') : '',
        important ? t('territory.markerStrategic') : ''].filter(Boolean).join(' · ');
      const icon = L.divIcon({
        className: ['territory-marker', location.highRisk && 'territory-marker-risk',
          important && 'territory-marker-strategic'].filter(Boolean).join(' '),
        iconSize: [24, 24],
      });
      const pin = L.marker(toLatLng(location.point), { icon, title: label, alt: label }).addTo(markerLayer);
      const popup = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = label;
      const open = document.createElement('button');
      const message = document.createElement('p');
      message.setAttribute('role', 'status');
      open.type = 'button';
      open.dataset.mapMarkerOpen = '';
      open.textContent = t('territory.markerOpen');
      open.addEventListener('click', async () => {
        if (state !== view) return;
        open.disabled = true;
        try {
          const response = await fetch(`/api/locations?city=${encodeURIComponent(session.city)}`, { signal: session.abort.signal });
          if (!response.ok) throw new Error();
          const locations = await response.json();
          if (!active() || state !== view) return;
          if (!locations.some(item => item.slug === location.slug)) {
            message.textContent = t('territory.error.marker_location_not_found');
            return;
          }
          STATE.locations = locations;
          openLocDetail(location.slug);
        } catch {
          if (active()) message.textContent = t('territory.error.general');
        } finally {
          open.disabled = false;
        }
      });
      const actions = document.createElement('div');
      actions.className = 'territory-marker-actions';
      actions.append(open);
      if (editable) {
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.dataset.mapMarkerEdit = '';
        edit.textContent = t('territory.markerEdit');
        edit.addEventListener('click', () => {
          if (state === view) start(location, markerAdd, { marker: true });
        });
        actions.append(edit);
      }
      popup.append(title, actions, message);
      if (assignment?.chosen) {
        const chosen = view.domains.find(domain => domain.id === assignment.chosen);
        if (chosen) {
          const detail = document.createElement('p');
          detail.textContent = `${t('territory.primaryDomain')} · ${chosen.name}`;
          popup.append(detail);
        }
      }
      const extra = assignment?.geometric.filter(id => id !== assignment.chosen);
      if (extra?.length) {
        const detail = document.createElement('p');
        detail.textContent = `${t('territory.matches')} · ${view.domains.filter(domain => extra.includes(domain.id)).map(domain => domain.name).join(', ')}`;
        popup.append(detail);
      }
      pin.bindPopup(popup);
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => {
        if (!draft) {
          session.map.panTo(pin.getLatLng());
          pin.getPopup().setLatLng(pin.getLatLng()).openOn(session.map);
        }
      });
      item.append(button);
      markerList.append(item);
    }
    toggleMarkers();
  }

  function drawBoundary(boundary, group, pending) {
    const paths = boundaryPolygons(boundary).map(polygon => polygon.map(ring => ring.map(toLatLng)));
    return L.polygon(paths, {
      interactive: false, color: 'var(--text2)', weight: 2,
      dashArray: pending ? '5 5' : '12 4 3 4', fill: false,
    }).addTo(group);
  }

  function setBusy(busy) {
    draft.busy = busy;
    political.setBusy(busy);
    for (const field of [fields.name, fields.location, fields.date, fields.vertices, preview, part, hole, remove, refresh, cancel]) field.disabled = busy;
    save.disabled = busy || !draft.candidate;
  }

  async function previewGeometry(deleting) {
    if (!draft || draft.busy) return;
    invalidate();
    const polygons = readPolygons();
    const rings = polygons.flat();
    const points = rings[0];
    const vertices = rings.reduce((total, ring) => total + ring.length + 1, 0);
    if (draft.marker && !deleting && (points.length !== 1 || !validPoint(points[0]))) {
      feedback.textContent = t('territory.error.invalid_marker_point');
      return;
    }
    if (!draft.marker && !deleting && (vertices > 50_000
        || !rings.every(ring => ring.length >= 3 && ring.every(validPoint)))) {
      feedback.textContent = t('territory.error.invalid_ring');
      return;
    }
    const payload = {
      baseRevision: state.revision, operationId: crypto.randomUUID(),
      coordinateSpace: session.coordinateSpace, date: fields.date.value,
    };
    if (draft.marker) {
      Object.assign(payload, { type: deleting ? 'removeMarker' : 'setMarker', slug: fields.location.value, point: points[0] });
    } else if (draft.boundary) {
      Object.assign(payload, { type: deleting ? 'resetCityBoundary' : 'setCityBoundary',
        polygons: deleting ? null : polygons.map(polygon => polygon.map(ring => [...ring, ring[0]])) });
    } else {
      let politics;
      try { politics = deleting ? null : political.values(); }
      catch (error) { feedback.textContent = errorText(error); return; }
      Object.assign(payload, { type: deleting ? 'deleteDomain' : 'saveDomain', id: draft.id,
        ...(deleting ? {} : { name: fields.name.value, ...politics,
          ...(polygons.length === 1 && rings.length === 1 && points.length <= 2000
            ? { ring: [...points, points[0]] }
            : { polygons: polygons.map(polygon => polygon.map(ring => [...ring, ring[0]])) }) }) });
    }
    const editing = draft;
    setBusy(true);
    try {
      const result = await get('/commands/preview', payload);
      if (!active() || draft !== editing) return;
      draft.candidate = { ...payload, previewToken: result.previewToken };
      if (draft.boundary) {
        showBoundaryPreview(result);
      } else if (draft.marker) {
        feedback.textContent = t(`territory.markerPreview.${result.action}`);
        if (deleting) save.textContent = t('territory.markerRemoveConfirm');
      } else {
        feedback.textContent = t(`territory.domainPreview.${result.action}`);
        if (result.invalidated?.length) feedback.textContent += ` ${t('territory.overlapInvalidated', { count: result.invalidated.length })}`;
        political.previewImpact(result, impacts);
        if (deleting) save.textContent = t('territory.domainDeleteConfirm');
      }
    } catch (error) {
      if (active() && draft === editing) showError(error);
    } finally {
      if (active() && draft === editing) setBusy(false);
    }
  }

  function showBoundaryPreview(result) {
    feedback.textContent = t(`territory.boundaryPreview.${result.action}`);
    if (result.invalidated?.length) feedback.textContent += ` ${t('territory.overlapInvalidated', { count: result.invalidated.length })}`;
    if (result.boundary?.unit === 'm2') {
      const area = decimal.format(result.boundary.area / 1e6);
      const before = result.previousBoundaryArea;
      feedback.textContent += ` ${before === null ? t('territory.boundaryArea', { area })
        : t('territory.boundaryAreaChange', { before: decimal.format(before / 1e6), area })}`;
    }
    if (result.action === 'reset') {
      sketch?.remove();
      sketch = L.layerGroup().addTo(session.map);
      if (result.boundary) drawBoundary(result.boundary, sketch, true);
      save.textContent = t('territory.boundaryResetConfirm');
    }
    const share = coverage => coverage ? percent.format(coverage.share) : t('territory.noBoundaryShare');
    for (const impact of result.impacts) {
      const before = share(impact.before);
      const after = share(impact.after);
      if (before === after && impact.before?.outside === impact.after?.outside) continue;
      const item = document.createElement('li');
      const text = t('territory.boundaryImpact', { name: impact.name, before, after });
      item.textContent = impact.after?.outside ? `${text} · ${t('territory.outsideBoundary')}` : text;
      impacts.append(item);
    }
    impacts.hidden = !impacts.childElementCount;
  }

  function showError(error) {
    if (error.code === 'revision_conflict') {
      refresh.hidden = false;
      feedback.textContent = t('territory.domainConflict');
    } else {
      feedback.textContent = errorText(error);
    }
  }

  refresh.addEventListener('click', async () => {
    if (!draft || draft.busy) return;
    const editing = draft;
    setBusy(true);
    try {
      const latest = await get('');
      if (!active() || draft !== editing) return;
      const currentBase = (state.image || state.geography).version;
      const latestBase = (state.image ? latest.image : latest.geography)?.version;
      if (currentBase !== latestBase) {
        feedback.textContent = t('territory.domainBaseChanged');
        return;
      }
      const slug = fields.location.value;
      const selected = view => draft.marker ? view.markers.find(marker => marker.slug === slug)
        : draft.boundary ? view.boundary : view.domains.find(domain => domain.id === draft.id);
      const previous = selected(state);
      const current = selected(latest);
      render(latest, true);
      drawSketch();
      session.revision = latest.revision;
      fields.date.min = latest.date ?? '';
      remove.hidden = draft.boundary ? current?.source !== 'custom' : !current;
      if (draft.marker) updateMarkerPicker(slug);
      refresh.hidden = true;
      invalidate();
      const changed = previous?.geometryVersion !== current?.geometryVersion
        || previous?.name !== current?.name || previous?.source !== current?.source;
      const compare = draft.boundary ? 'territory.boundaryCompare' : 'territory.domainCompare';
      feedback.textContent = draft.marker && previous?.point.join() !== current?.point.join()
        ? t('territory.markerCompare', { point: current?.point.join(', ') ?? t('territory.markerUnplaced') })
        : t(changed ? compare : 'territory.domainRefreshed');
    } catch (error) {
      if (active() && draft === editing) showError(error);
    } finally {
      if (active() && draft === editing) setBusy(false);
    }
  });

  add.addEventListener('click', () => start(null, add));
  boundaryEdit.addEventListener('click', () => start(null, boundaryEdit, { boundary: true }));
  markerAdd.addEventListener('click', () => start(null, markerAdd, { marker: true }));
  markerVisible.addEventListener('change', () => {
    try { localStorage.setItem(`territory-markers:${session.city}`, markerVisible.checked ? 'on' : 'off'); } catch {}
    toggleMarkers();
    if (session.markerBounds?.isValid() && !session.map.getBounds().contains(session.markerBounds)) {
      fitTerritoryOverview(session);
    }
  });
  fields.location.addEventListener('change', () => {
    const marker = state.markers.find(item => item.slug === fields.location.value);
    if (marker || draft.slug) fields.vertices.value = marker?.point.join(', ') ?? '';
    draft.slug = fields.location.value;
    remove.hidden = !marker;
    if (marker) session.map.panTo(toLatLng(marker.point));
    invalidate();
    drawSketch();
  });
  part.addEventListener('click', () => {
    if (!readPolygons().at(-1).every(ring => ring.length >= 3 && ring.every(validPoint))) return;
    fields.vertices.value = `${fields.vertices.value.trim()}\n---\n`;
    draft.dirty = true;
    invalidate();
    drawSketch();
    fields.vertices.focus();
  });
  hole.addEventListener('click', () => {
    const polygons = readPolygons();
    if (!polygons.at(-1).every(ring => ring.length >= 3 && ring.every(validPoint))) return;
    polygons.at(-1).push([]);
    writePolygons(polygons);
    draft.dirty = true;
    invalidate();
    drawSketch();
    fields.vertices.focus();
  });
  form.addEventListener('input', event => {
    if (!draft) return;
    draft.dirty = true;
    invalidate();
    if (draft.boundary || event.target === fields.vertices) drawSketch();
  });
  form.addEventListener('submit', event => { event.preventDefault(); previewGeometry(false); });
  remove.addEventListener('click', () => { if (fields.date.reportValidity()) previewGeometry(true); });
  cancel.addEventListener('click', () => {
    const { trigger } = draft;
    end();
    (trigger.isConnected ? trigger : add).focus();
  });
  save.addEventListener('click', async () => {
    if (!draft?.candidate || draft.busy) return;
    const editing = draft;
    setBusy(true);
    try {
      await get('/commands', draft.candidate);
      if (!active() || draft !== editing) return;
      await draw();
      if (active() && !add.hidden && !section.hidden) {
        const statusNode = territoryPanel.querySelector('[data-map-status]');
        const saved = editing.marker ? 'territory.markerSaved' : editing.boundary ? 'territory.boundarySaved' : 'territory.domainSaved';
        statusNode.textContent += ` · ${t(saved)}`;
        (editing.marker ? markerAdd : editing.boundary ? boundaryEdit : add).focus();
      }
    } catch (error) {
      if (active() && draft === editing) {
        if (['revision_conflict', 'invalid_preview'].includes(error.code)) invalidate();
        showError(error);
      }
    } finally {
      if (active() && draft === editing) setBusy(false);
    }
  });
  return { clear, render, editing: () => Boolean(draft), dirty: () => Boolean(draft?.dirty) || political.dirty(), discard() {
    if (draft) draft.dirty = false;
    political.discard();
  } };
}

function fitTerritoryOverview(session) {
  const base = session.boundaryBounds ?? session.layer?.getBounds();
  if (!base?.isValid()) return;
  const bounds = L.latLngBounds(base.getSouthWest(), base.getNorthEast());
  if (session.markerBounds) bounds.extend(session.markerBounds);
  session.map.fitBounds(bounds, { padding: [20, 20], animate: false });
}

function enableTerritoryMiddleDrag(map) {
  const canvas = map.getContainer();
  const events = new AbortController();
  const options = { capture: true, signal: events.signal };
  let drag;

  function endDrag(event) {
    if (!drag || (event?.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
    const { pointerId } = drag;
    drag = null;
    canvas.classList.remove('territory-panning');
    if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
  }

  canvas.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 1) return;
    event.preventDefault();
    drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
    canvas.classList.add('territory-panning');
    map.stop();
  }, options);
  canvas.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.pointerId) return;
    if (!(event.buttons & 4)) {
      endDrag(event);
      return;
    }
    map.panBy([drag.x - event.clientX, drag.y - event.clientY], { animate: false });
    drag.x = event.clientX;
    drag.y = event.clientY;
  }, options);
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(type, endDrag, options);
  }
  for (const type of ['mousedown', 'auxclick']) {
    canvas.addEventListener(type, event => {
      if (event.button === 1) event.preventDefault();
    }, options);
  }
  window.addEventListener('blur', endDrag, options);
  map.once('unload', () => {
    endDrag();
    events.abort();
  });
}

function territoryMapSurface(session, coordinateSpace, attribution) {
  const canvas = territoryPanel.querySelector('.territory-canvas');
  if (session.map && session.coordinateSpace !== coordinateSpace) {
    session.map.remove();
    session.map = null;
    session.attribution = '';
    session.setStreetLayer = null;
  }
  if (!session.map) {
    session.coordinateSpace = coordinateSpace;
    session.map = L.map(canvas, {
      crs: coordinateSpace === 'image' ? L.CRS.Simple : L.CRS.EPSG3857,
      minZoom: coordinateSpace === 'image' ? -8 : 0,
      maxZoom: coordinateSpace === 'wgs84' ? 22 : undefined,
      scrollWheelZoom: true,
    });
    enableTerritoryMiddleDrag(session.map);
    const ownedMap = session.map;
    if (coordinateSpace === 'wgs84') {
      let streets;
      let report;
      session.setStreetLayer = (visible, status) => {
        report = status;
        if (!visible) {
          streets?.remove();
          return;
        }
        streets ??= L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
          attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
          maxNativeZoom: 19,
          maxZoom: 22,
          referrerPolicy: 'strict-origin-when-cross-origin',
          updateWhenIdle: true,
          keepBuffer: 1,
        }).on('loading', () => report?.(false))
          .on('tileerror', () => report?.(true));
        if (!ownedMap.hasLayer(streets)) streets.addTo(ownedMap);
      };
    }
    const resize = new ResizeObserver(() => ownedMap.invalidateSize({ debounceMoveend: true }));
    resize.observe(canvas);
    ownedMap.once('unload', () => resize.disconnect());
    session.map.on('moveend', () => {
      if (!session.cameraKey) return;
      const { lat, lng } = session.map.getCenter();
      try {
        localStorage.setItem(session.cameraKey, JSON.stringify({ center: [lat, lng], zoom: session.map.getZoom() }));
      } catch {}
    });
  }
  if (session.attribution) session.map.attributionControl.removeAttribution(session.attribution);
  const source = attribution.source;
  let sourceLabel = source ? escHtml(source) : '';
  if (source) {
    try {
      const url = new URL(source);
      if (['https:', 'http:'].includes(url.protocol)) {
        sourceLabel = `<a href="${escAttr(url.href)}" target="_blank" rel="noopener noreferrer">${escHtml(t('territory.source'))}</a>`;
      }
    } catch { /* A handwritten source label is valid attribution. */ }
  }
  session.attribution = [...[attribution.attribution, attribution.license, attribution.datasetDate].filter(Boolean).map(escHtml), sourceLabel]
    .filter(Boolean).join(' · ');
  if (session.attribution) session.map.attributionControl.addAttribution(session.attribution);
  return session.map;
}

function renderTerritoryImage(session, image, url) {
  const map = territoryMapSurface(session, 'image', image);
  const list = territoryPanel.querySelector('[data-map-list]');
  const entry = document.createElement('li');
  entry.textContent = t('territory.imagePreview', { width: image.width, height: image.height });
  list.replaceChildren(entry);
  // Height is measured upward in CRS.Simple, while image origin is top-left.
  const bounds = [[-image.height, 0], [0, image.width]];
  session.layer = L.imageOverlay(url, bounds, { alt: t('territory.imageFile') }).addTo(map);
  map.invalidateSize();
  map.fitBounds(bounds, { animate: false });
}

function renderTerritoryGeography(session, geography, attribution, insights) {
  const map = territoryMapSurface(session, 'wgs84', attribution);
  const list = territoryPanel.querySelector('[data-map-list]');
  list.replaceChildren();
  const districtLabels = [];
  session.setDistrictLabels = visible => {
    session.districtLabelsVisible = visible;
    districtLabels.forEach(refresh => refresh());
  };
  let selected;
  let districtStyle = () => ({});
  const style = feature => {
    if (feature.properties.role === 'cityBoundary') return { color: 'var(--text2)', weight: 2, fillOpacity: 0 };
    const active = selected?.layer.feature === feature;
    return { color: 'var(--accent-strong)', weight: 1.5, fillColor: 'var(--accent)',
      fillOpacity: active ? 0.4 : 0.2, dashArray: null, ...districtStyle(feature.id, active), stroke: !active };
  };
  session.setDistrictStyle = next => {
    districtStyle = next;
    session.layer.setStyle(style);
  };
  const select = (layer, button) => {
    const previous = selected;
    selected = { layer, button };
    if (previous) {
      previous.layer.setStyle(style(previous.layer.feature));
      previous.button.setAttribute('aria-pressed', 'false');
    }
    layer.setStyle(style(layer.feature));
    layer.bringToFront();
    button.setAttribute('aria-pressed', 'true');
  };
  session.layer = L.geoJSON(geography, {
    style,
    onEachFeature(feature, layer) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = feature.properties.name || feature.id;
      button.setAttribute('aria-pressed', 'false');
      button.addEventListener('click', () => select(layer, button));
      if (feature.properties.role === 'district') {
        districtLabels.push(bindTerritoryDistrictLabel(map, layer, button.textContent, () => session.districtLabelsVisible));
      } else layer.bindTooltip(escHtml(button.textContent));
      const linked = attribution.districtLinks?.[feature.id] ?? insights?.[feature.id]?.slug;
      if (linked) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'btn-submit btn-secondary';
        card.textContent = t('territory.openDistrict');
        card.addEventListener('click', () => openDistrictDetail(linked));
        item.append(button, card);
      } else item.append(button);
      layer.on('click', () => select(layer, button));
      list.append(item);
    },
  }).addTo(session.map);
  session.map.invalidateSize();
  session.map.fitBounds(session.layer.getBounds(), { animate: false });
}

function bindTerritoryDistrictLabel(map, shape, name, alwaysVisible) {
  const text = document.createElement('span');
  text.textContent = name;
  // Visibility is controlled here, including hover mode. A default Leaflet tooltip closes on map clicks.
  const label = L.tooltip({ permanent: true, direction: 'center', className: 'territory-district-label' }).setContent(text);
  let hovered = false;
  let focused = false;
  const refresh = () => {
    if (map.hasLayer(shape) && (alwaysVisible() || hovered || focused)) {
      if (!map.hasLayer(label)) label.setLatLng(shape.getCenter()).addTo(map);
    } else label.remove();
  };
  shape.on({
    add() {
      const path = shape.getElement();
      path.addEventListener('focus', () => { focused = true; refresh(); });
      path.addEventListener('blur', () => { focused = false; refresh(); });
      refresh();
    },
    remove() {
      hovered = false;
      focused = false;
      label.remove();
    },
    mouseover() { hovered = true; refresh(); },
    mouseout() { hovered = false; refresh(); },
  });
  return refresh;
}
