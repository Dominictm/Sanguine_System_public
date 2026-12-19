'use strict';

const territoryModes = ['factions', 'clans', 'lineages', 'personal', 'masquerade', 'conflicts'];
const territoryStatuses = ['controlled', 'disputed', 'shared', 'neutral', 'free', 'occupied', 'forbidden', 'unknown'];
const territoryRisks = ['unknown', 'low', 'medium', 'high'];
const territoryRiskColors = { unknown: '#788291', low: '#49a66e', medium: '#cfa245', high: '#cc5366' };

function bindTerritoryPolitics({ session, active, get, draw, errorText, toLatLng, toPoint, edit, canEdit }) {
  const controls = territoryPanel.querySelector('[data-map-political-controls]');
  const panel = territoryPanel.querySelector('[data-map-political-details]');
  const analytics = territoryPanel.querySelector('[data-map-analytics]');
  const form = territoryPanel.querySelector('[data-map-politics]');
  const fields = form.querySelector('[data-map-politics-fields]');
  const preferenceKey = `territory-map:${session.city}`;
  const graph = {};
  let preferences = {};
  try { preferences = JSON.parse(localStorage.getItem(preferenceKey)) ?? {}; } catch {}
  const colors = ['#e3ae51', '#51a7ad', '#b07bd1', '#dc766f', '#7ab875', '#7599d9', '#dc8eba', '#c5bd59'];
  const formatter = new Intl.NumberFormat(document.documentElement.lang || 'ru', { maximumFractionDigits: 2 });
  let state;
  let selected;
  let layers;
  let overlay;
  let previewLayer;
  let cutField;
  let cutLayer;
  let forceRequest;
  let referenceRequest;
  let editable;
  let fieldSet;
  let historyRequest;
  let unsavedOperation = false;
  let confirmingDeparture = false;

  function color(key) {
    if (key?.startsWith('risk:')) return territoryRiskColors[key.slice(5)];
    if (key?.startsWith('conflict:')) return key.endsWith(':disputed') ? '#c75755' : '#788291';
    if (!key || key.startsWith('@')) return key === '@disputed' ? '#c75755' : '#788291';
    let hash = 0;
    for (const symbol of key) hash = (Math.imul(31, hash) + symbol.codePointAt(0)) >>> 0;
    return colors[hash % colors.length];
  }

  function element(tag, value, attributes = {}) {
    const dom = Object.assign(document.createElement(tag), attributes);
    if (value != null) dom.textContent = value;
    return dom;
  }

  function button(label, handler) {
    const dom = element('button', label, { type: 'button', className: 'btn-submit btn-secondary' });
    dom.addEventListener('click', handler);
    return dom;
  }

  function label(text, field) {
    const wrapper = element('label', text);
    wrapper.append(field);
    return wrapper;
  }

  const select = (items, value, multiple = false) => {
    const field = element('select', null, { multiple });
    field.append(...items.map(({ id, title }) => new Option(title, id)));
    if (multiple) for (const option of field.options) option.selected = value?.includes(option.value);
    else field.value = value ?? '';
    return field;
  };
  const options = (items, prefix) => items.map(id => ({ id, title: t(`${prefix}.${id}`) }));
  const chosen = field => [...field.selectedOptions].map(option => option.value).filter(Boolean);
  const mode = select(options(territoryModes, 'territory.mode'),
    territoryModes.includes(preferences.mode) ? preferences.mode : 'factions');
  mode.dataset.mapMode = '';
  const query = element('input', null, { type: 'search' });
  const filter = select([], '');
  const riskLayer = element('input', null, { type: 'checkbox', checked: Boolean(preferences.risk) });
  const conflictLayer = element('input', null, { type: 'checkbox', checked: Boolean(preferences.conflict) });
  const districts = element('input', null, { type: 'checkbox', checked: preferences.districts !== false });
  const districtLabels = element('input', null, { type: 'checkbox', checked: Boolean(preferences.districtLabels) });
  districtLabels.dataset.mapDistrictLabels = '';
  const streets = element('input', null, { type: 'checkbox', checked: preferences.streets === true });
  streets.dataset.mapStreets = '';
  const streetControl = label(t('territory.streets'), streets);
  const streetStatus = element('span', null, { role: 'status' });
  const modeStatus = element('p', null, { role: 'status' });
  modeStatus.dataset.mapModeStatus = '';
  const metric = select(options(['area', 'locations', 'strategic'], 'territory.metric'), 'area');
  const legend = element('ul');
  const counters = element('p');
  const snapshot = button(t('territory.snapshot'), () => operationForm('snapshot', {}, snapshot));
  const history = button(t('territory.events'), showHistory);
  const weights = button(t('territory.action.setLocationWeight'), chooseWeight);
  const tools = element('div', null, { className: 'territory-toolbar' });
  tools.append(label(t('territory.mode'), mode), label(t('territory.search'), query), label(t('territory.filter'), filter),
    label(t('territory.mode.masquerade'), riskLayer), label(t('territory.mode.conflicts'), conflictLayer),
    label(t('territory.boundaries'), districts), label(t('territory.districtLabels'), districtLabels), streetControl,
    streetStatus, history, snapshot, weights);
  controls.append(tools, counters, modeStatus, legend);

  function savePreferences() {
    try { localStorage.setItem(preferenceKey, JSON.stringify({
      mode: mode.value, risk: riskLayer.checked, conflict: conflictLayer.checked, districts: districts.checked, filter: filter.value,
      districtLabels: districtLabels.checked, streets: streets.checked,
    })); } catch {}
  }

  function modeGroups(domain) {
    if (mode.value === 'masquerade') return [{ id: domain.effectiveRisk, title: t(`territory.risk.${domain.effectiveRisk}`) }];
    if (mode.value === 'conflicts') {
      const id = domain.conflict || domain.overlap ? 'disputed' : 'clear';
      return [{ id, title: t(`territory.conflict.${id}`) }];
    }
    const metadata = domain.politics;
    const resolve = id => metadata?.entities?.find(entity => entity.id === id);
    const actors = [...(metadata?.shares ?? [])].sort((a, b) => b.basisPoints - a.basisPoints)
      .map(item => resolve(item.id)).filter(Boolean);
    const groups = actors.flatMap(entity => {
      if (entity.groups) return entity.groups[mode.value] ? [entity.groups[mode.value]] : [];
      if (mode.value === 'factions') {
        if (entity.faction) return [{ id: `faction:${entity.faction}`, title: entity.faction }];
        return ['sects', 'courts', 'tribes', 'mortal'].includes(entity.kind) ? [entity] : [];
      }
      if (mode.value === 'clans') {
        if (entity.kind === 'clans') return [entity];
        return entity.clan ? [{ id: `clan:${entity.clan}`, title: entity.clan }] : [];
      }
      if (mode.value === 'lineages') {
        if (entity.kind === 'lineages') return [entity];
        const lineage = graph.forces?.find(item => item.kind === 'lineages' && item.id === `lineages:${entity.lineage}`);
        return lineage ? [lineage] : [];
      }
      return ['characters', 'mortal'].includes(entity.kind) ? [entity] : [];
    });
    if (mode.value === 'personal' && !groups.length && resolve(metadata?.owner)) groups.push(resolve(metadata.owner));
    return groups.length ? groups : [{ id: '@unknown', title: t('territory.category.unknown') }];
  }

  function style(group) {
    if (mode.value === 'masquerade') return territoryRiskColors[group.id];
    if (mode.value === 'conflicts') return group.id === 'disputed' ? '#c75755' : '#788291';
    return color(group.id);
  }

  function districtGroups(card, groupsByTitle) {
    if (mode.value === 'masquerade' && card.risk !== 'unknown') {
      return [{ id: card.risk, title: t(`territory.risk.${card.risk}`) }];
    }
    const field = mode.value === 'lineages' ? 'presence' : mode.value;
    const prefix = { factions: 'faction', clans: 'clan', presence: 'presence' }[field];
    return prefix ? card[field].map(title => groupsByTitle.get(title) ?? { id: `${prefix}:${title}`, title }) : [];
  }

  function syncStreets() {
    streetStatus.textContent = '';
    session.setStreetLayer?.(streets.checked, failed => {
      streetStatus.textContent = failed ? t('territory.streetsUnavailable') : '';
    });
  }

  function refreshStyle(resetFilter = false) {
    if (!state) return;
    const groupOptions = new Map();
    for (const { domain } of layers.domains) for (const group of modeGroups(domain)) groupOptions.set(group.id, group);
    const hasDomainData = [...groupOptions.keys()].some(id => id !== '@unknown' && id !== 'unknown')
      || (mode.value === 'personal' && layers.domains.some(({ domain }) => domain.politics?.color));
    const groupsByTitle = new Map([...groupOptions.values()].map(group => [group.title, group]));
    const showGeography = session.coordinateSpace === 'wgs84' && districts.checked;
    const showStreets = session.coordinateSpace === 'wgs84' && streets.checked;
    const districtData = new Map(showGeography
      ? Object.entries(state.districtInsights ?? {}).map(([id, card]) => [id, districtGroups(card, groupsByTitle)]) : []);
    let hasDistrictData = false;
    for (const groups of districtData.values()) for (const group of groups) {
      hasDistrictData = true;
      groupOptions.set(group.id, group);
    }
    const value = resetFilter ? '' : filter.value;
    filter.replaceChildren(new Option(t('territory.allGroups'), ''),
      ...[...groupOptions.values()].sort((a, b) => a.title.localeCompare(b.title)).map(group => new Option(group.title, group.id)));
    filter.value = groupOptions.has(value) ? value : '';
    const search = query.value.trim().toLocaleLowerCase();
    for (const { domain, shape, item } of layers.domains) {
      const groups = modeGroups(domain);
      const matched = (!filter.value || groups.some(group => group.id === filter.value))
        && domain.name.toLocaleLowerCase().includes(search);
      item.hidden = !matched;
      if (!matched) {
        layers.group.removeLayer(shape);
        if (selected?.id === domain.id) closePanel(false);
        continue;
      }
      layers.group.addLayer(shape);
      const conflict = (conflictLayer.checked || mode.value === 'conflicts') && (domain.conflict || domain.overlap);
      const risk = riskLayer.checked ? territoryRiskColors[domain.effectiveRisk] : null;
      const fill = mode.value === 'personal' && domain.politics?.color ? domain.politics.color : style(groups[0]);
      shape.setStyle({ fillColor: fill, color: risk || (conflict ? '#fb6d79' : fill),
        dashArray: conflict ? '6 4' : null,
        fillOpacity: selected?.id === domain.id ? (showStreets ? 0.46 : 0.65) : (showStreets ? 0.27 : 0.38) });
    }
    const districtSource = mode.value === 'masquerade' ? 'districtRiskSource'
      : mode.value === 'lineages' ? 'districtPresenceSource' : 'districtControlSource';
    modeStatus.textContent = hasDistrictData ? t(`territory.${districtSource}`)
      : hasDomainData ? '' : t('territory.modeNoData', { mode: t(`territory.mode.${mode.value}`) });
    modeStatus.hidden = !modeStatus.textContent;
    legend.replaceChildren(...[...groupOptions.values()].map(group => {
      const row = element('li', group.title);
      row.style.setProperty('--territory-key-color', style(group));
      if (group.icon) row.prepend(element('img', null, { src: group.icon, alt: '', width: 20, height: 20 }));
      return row;
    }));
    if (session.coordinateSpace === 'wgs84' && session.layer) {
      session.setDistrictStyle((id, activeDistrict) => {
        const groups = districtData.get(id) ?? [];
        const primary = filter.value ? groups.find(group => group.id === filter.value) : groups[0];
        const highlight = primary ? style(primary) : '#788291';
        const risk = state.districtInsights?.[id]?.risk;
        const outline = riskLayer.checked && risk && risk !== 'unknown' ? territoryRiskColors[risk] : highlight;
        const fillOpacity = primary ? (showStreets ? 0.23 : 0.46) : (showStreets ? 0 : 0.06);
        return { color: outline, fillColor: highlight, fillOpacity: activeDistrict ? fillOpacity + 0.18 : fillOpacity };
      });
      if (showGeography) session.layer.addTo(session.map);
      else session.layer.remove();
      territoryPanel.querySelector('[data-map-list]').hidden = !showGeography;
      session.setDistrictLabels(districtLabels.checked);
    }
    if (overlay) {
      if (mode.value === 'conflicts' || conflictLayer.checked) overlay.addTo(session.map);
      else overlay.remove();
    }
  }

  function entityTitle(id) {
    if (id.startsWith('@')) return t(`territory.category.${id.slice(1)}`);
    if (id.startsWith('risk:')) return t(`territory.risk.${id.slice(5)}`);
    if (id.startsWith('conflict:')) return t(`territory.conflict.${id.slice(9)}`);
    return state?.entities?.flatMap(entity => [entity, ...Object.values(entity.groups ?? {}).filter(Boolean)])
      .find(entity => entity.id === id)?.title
      ?? graph.forces?.find(entity => entity.id === id)?.title ?? id;
  }

  function chart() {
    if (!state) return;
    const metricData = (state.modeAnalytics?.[mode.value] ?? state.analytics)[metric.value];
    analytics.replaceChildren(element('h2', t('territory.analytics')), label(t('territory.metric'), metric));
    if (!metricData.denominator) {
      analytics.append(element('p', t(metric.value === 'strategic' ? 'territory.noEvaluations' : 'territory.noMetrics')));
      return;
    }
    const unit = metric.value === 'area' && state.boundary?.unit === 'm2' ? ' km²' : '';
    const divisor = unit ? 1e6 : 1;
    const denominator = metric.value === 'area' && !unit ? '100%' : formatter.format(metricData.denominator / divisor) + unit;
    analytics.append(element('p', t('territory.denominator', { count: denominator })));
    if (metric.value === 'strategic') {
      analytics.append(element('p', t('territory.evaluated', { count: state.analytics.evaluated, all: state.analytics.locations.denominator })));
    }
    const table = element('table');
    const header = element('tr');
    header.append(element('th', t('territory.filter'), { scope: 'col' }), element('th', '%', { scope: 'col' }));
    const head = element('thead');
    head.append(header);
    const body = element('tbody');
    for (const row of metricData.rows) {
      const tr = element('tr');
      const category = element('th', null, { scope: 'row' });
      category.append(button(entityTitle(row.id), async () => {
        const domain = state.domains.find(item => modeGroups(item).some(group => group.id === row.id
          || `risk:${group.id}` === row.id || `conflict:${group.id}` === row.id)
          || item.politics?.shares.some(share => share.id === row.id));
        if (domain) {
          if (!await details([domain], category.querySelector('button'))) return;
          const record = layers.domains.find(item => item.domain.id === domain.id);
          if (record) session.map.fitBounds(record.shape.getBounds(), { padding: [20, 20] });
        }
      }));
      tr.append(category, element('td', formatter.format(row.percent)));
      body.append(tr);
    }
    table.append(head, body);
    if (window.d3) {
      const svg = d3.create('svg').attr('viewBox', '0 0 1000 26').attr('aria-hidden', 'true');
      let offset = 0;
      for (const row of metricData.rows) {
        const width = 1000 * row.amount / metricData.denominator;
        svg.append('rect').attr('x', offset).attr('width', width).attr('height', 26).attr('fill', color(row.id))
          .append('title').text(`${entityTitle(row.id)} · ${formatter.format(row.percent)}%`);
        offset += width;
      }
      analytics.append(svg.node());
    }
    analytics.append(table);
  }

  function render(view, canWrite, domains, group) {
    state = view;
    editable = canWrite;
    layers = { domains, group };
    controls.hidden = false;
    historyRequest = null;
    analytics.hidden = false;
    snapshot.hidden = !editable || !view.projectionChanged;
    weights.hidden = !editable || !view.locations.length;
    session.map.off('click', mapCut).on('click', mapCut);
    districts.disabled = session.coordinateSpace === 'image';
    districtLabels.disabled = districts.disabled;
    streetControl.hidden = districts.disabled;
    syncStreets();
    if (districts.disabled) territoryPanel.querySelector('[data-map-list]').hidden = false;
    overlay?.remove();
    overlay = L.layerGroup();
    for (const section of view.contested) {
      const shape = L.polygon(section.geometry.coordinates.map(ring => ring.map(toLatLng)), {
        color: '#e67070', dashArray: '4 5', fillOpacity: 0.15, weight: 2,
      }).addTo(overlay);
      shape.on('click', event => {
        if (!canEdit()) return;
        L.DomEvent.stopPropagation(event.originalEvent);
        if (traceCut(event.latlng)) return;
        overlap(section);
      });
    }
    const count = status => view.domains.filter(domain => (domain.politics?.status ?? 'unknown') === status).length;
    counters.textContent = t('territory.counts', { domains: view.domains.length, markers: view.markers.length,
      controlled: count('controlled') + count('shared') + count('occupied'), neutral: count('neutral') + count('free'),
      unknown: count('unknown'), contested: view.contested.filter(item => !item.shares.length).length + count('disputed') });
    refreshStyle();
    if (preferences.filter && [...filter.options].some(option => option.value === preferences.filter)) {
      filter.value = preferences.filter;
      refreshStyle();
      preferences.filter = '';
    }
    chart();
  }

  function closePanel(focus = true) {
    const trigger = selected?.trigger;
    selected = null;
    unsavedOperation = false;
    previewLayer?.remove();
    previewLayer = null;
    cutLayer?.remove();
    cutLayer = null;
    cutField = null;
    panel.hidden = true;
    panel.replaceChildren();
    if (focus && trigger?.isConnected) trigger.focus();
  }

  async function canLeaveOperation() {
    if (!unsavedOperation) return true;
    if (confirmingDeparture) return false;
    confirmingDeparture = true;
    try { return await confirmTerritoryLeave(); }
    finally { confirmingDeparture = false; }
  }

  async function leavePanel(focus) {
    const source = state;
    if (!await canLeaveOperation() || !active() || source !== state) return false;
    closePanel(focus);
    return true;
  }

  async function showPanel(title, trigger) {
    const source = state;
    if (unsavedOperation && (!await canLeaveOperation() || !active() || source !== state)) return false;
    closePanel(false);
    selected = { trigger };
    panel.hidden = false;
    const close = button(t('ui.btn.cancel'), async () => { if (await leavePanel(true)) refreshStyle(); });
    panel.append(element('h2', title), close);
    close.focus({ preventScroll: true });
    return true;
  }

  async function details(domains, trigger) {
    if (!domains.length) return false;
    if (domains.length > 1) {
      if (!await showPanel(t('territory.matches'), trigger)) return false;
      for (const domain of domains) panel.append(button(domain.name, () => details([domain], trigger)));
      return true;
    }
    const [domain] = domains;
    if (!await showPanel(domain.name, trigger)) return false;
    selected.id = domain.id;
    const meta = domain.politics ?? {};
    const summary = [
      t(`territory.status.${meta.status ?? 'unknown'}`), meta.description, meta.notes, meta.conflict, meta.stability,
      meta.owner ? `${t('territory.owner')} · ${entityTitle(meta.owner)}` : null,
      ...((meta.shares ?? []).map(share => `${entityTitle(share.id)} · ${formatter.format(share.basisPoints / 100)}%`)),
      meta.claims?.length ? `${t('territory.claims')} · ${meta.claims.map(entityTitle).join(', ')}` : null,
      meta.hidden?.length ? `${t('territory.hiddenInfluence')} · ${meta.hidden.map(entityTitle).join(', ')}` : null,
      meta.value ? `${t('territory.domainValue')} · ${meta.value}` : null,
      domain.controlSince ? `${t('territory.historyDate')} · ${domain.controlSince}` : null,
      `${t('territory.mode.masquerade')} · ${t(`territory.risk.${domain.effectiveRisk}`)} · ${t(`territory.riskSource.${domain.riskSource}`)}`,
    ].filter(Boolean);
    for (const text of summary) panel.append(element('p', text));
    for (const id of meta.characters ?? []) panel.append(button(entityTitle(id), async () => {
      await ensureCharsLoaded();
      if (active()) openCharDetail(id.slice('characters:'.length));
    }));
    for (const district of meta.districts ?? []) panel.append(button(district.name, () => openDistrictDetail(district.slug)));
    for (const linked of domain.linked) {
      panel.append(button(linked.title, async () => {
        await ensureLocsLoaded();
        if (!active()) return;
        if (STATE.locations.some(location => location.slug === linked.slug)) openLocDetail(linked.slug);
        else panel.append(element('p', t('territory.error.marker_location_not_found')));
      }));
    }
    for (const section of state.contested.filter(item => item.domains.includes(domain.id))) {
      panel.append(button(t('territory.conflict.disputed'), event => overlap(section, event.currentTarget)));
    }
    if (editable) {
      panel.append(button(t('territory.domainEdit'), event => edit(domain, event.currentTarget)));
      panel.append(button(t('territory.splitDomain'), event => topology(domain, true, event.currentTarget)));
      if (state.domains.length > 1) panel.append(button(t('territory.mergeDomains'), event => topology(domain, false, event.currentTarget)));
    }
    const heading = panel.firstElementChild;
    recentHistory().then(events => {
      if (!active() || panel.firstElementChild !== heading) return;
      const entries = [...events].reverse().filter(item => item.revision <= state.revision
        && (item.domainId === domain.id || item.domainIds?.includes(domain.id))).slice(0, 3);
      if (!entries.length) return;
      panel.append(element('h3', t('territory.events')));
      for (const item of entries) panel.append(element('p', [item.date,
        t(`territory.action.${item.event ?? item.type}`), item.reason].filter(Boolean).join(' · ')));
    }).catch(() => {});
    refreshStyle();
    return true;
  }

  function pick(point, clicked, trigger) {
    const snapped = session.map.latLngToContainerPoint(point);
    const found = layers.domains.filter(item => !item.item.hidden && containsPoint(item.shape.getLatLngs(), snapped));
    details(found.length ? found.map(item => item.domain) : [clicked], trigger);
  }

  function containsPoint(polygons, point) {
    const inRing = ring => {
      const vertices = ring.map(latLng => session.map.latLngToContainerPoint(latLng));
      let inside = false;
      for (let i = 0, j = vertices.length - 1; i < vertices.length; j = i++) {
        const a = vertices[i], b = vertices[j];
        if ((a.y > point.y) !== (b.y > point.y)
            && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
      }
      return inside;
    };
    return polygons.some(([outer, ...holes]) => inRing(outer) && !holes.some(inRing));
  }

  async function operationForm(type, input, trigger) {
    if (!editable || !canEdit()) return;
    const source = state;
    if (!await showPanel(t(`territory.action.${type}`), trigger) || source !== state) return;
    const date = element('input', null, { type: 'date', value: state.date, min: state.date, required: true });
    const reason = element('input', null, { maxLength: 500 });
    const status = element('output');
    const editor = element('form', null, { className: 'territory-toolbar' });
    const preview = element('button', t('territory.preview'), { type: 'submit', className: 'btn-submit btn-secondary' });
    let payload;
    let version = 0;
    const commit = button(t('territory.confirm'), async () => {
      if (!payload || !active() || source !== state) return;
      commit.disabled = true;
      try { await get('/commands', payload); if (active()) await draw(); }
      catch (error) { status.textContent = errorText(error); commit.disabled = false; }
    });
    commit.disabled = true;
    editor.append(label(t('territory.historyDate'), date), label(t('territory.reason'), reason));
    const supplied = typeof input === 'function' ? input(editor) : () => input;
    editor.append(preview, commit, status);
    editor.addEventListener('input', () => {
      unsavedOperation = true;
      version++;
      payload = null;
      commit.disabled = true;
      status.textContent = '';
      previewLayer?.remove();
      previewLayer = null;
    });
    editor.addEventListener('submit', async event => {
      event.preventDefault();
      const data = { type, baseRevision: source.revision, operationId: crypto.randomUUID(),
        coordinateSpace: session.coordinateSpace, date: date.value, reason: reason.value, ...supplied() };
      const inputVersion = version;
      preview.disabled = true;
      try {
        const result = await get('/commands/preview', data);
        if (!active() || source !== state || !editor.isConnected || version !== inputVersion) return;
        payload = { ...data, previewToken: result.previewToken };
        unsavedOperation = true;
        commit.disabled = false;
        const parts = result.domains?.map(item => item.name).join(', ');
        status.textContent = parts ? `${t('territory.previewReady')} ${parts}` : t('territory.previewReady');
        if (result.domains) {
          previewLayer?.remove();
          previewLayer = L.layerGroup().addTo(session.map);
          const links = [];
          for (const [index, domain] of result.domains.entries()) {
            const geometry = domain.geometry;
            const polygons = geometry.polygons ?? (geometry.type === 'MultiPolygon' ? geometry.coordinates : [geometry.coordinates]);
            const polygon = L.polygon(polygons.map(part => part.map(ring => ring.map(toLatLng))), {
              color: colors[index % colors.length], dashArray: '5 4', fillOpacity: 0.22, interactive: false,
            }).addTo(previewLayer);
            polygon.bindTooltip(escHtml(domain.name));
            if (domain.politics?.locationRefs?.length) links.push(`${domain.name} · ${domain.politics.locationRefs.map(item => item.title).join(', ')}`);
          }
          if (links.length) status.textContent += ` · ${links.join(' / ')}`;
          if (result.invalidated?.length) status.textContent += ` · ${t('territory.overlapInvalidated', { count: result.invalidated.length })}`;
          const assignments = editor.querySelector('[data-map-split-assignments]');
          if (assignments) {
            const options = result.domains.map((domain, index) => ({ id: String(index), title: domain.name }));
            assignments.replaceChildren();
            for (const item of result.assignments ?? []) {
              const picker = select(options, String(item.index));
              picker.dataset.slug = item.slug;
              assignments.append(label(item.title, picker));
            }
          }
        }
        if (result.after?.rows.length) {
          status.textContent += ` · ${result.after.rows.map(row => `${entityTitle(row.id)} ${formatter.format(row.percent)}%`).join(', ')}`;
        }
      } catch (error) { status.textContent = errorText(error); }
      finally { preview.disabled = false; }
    });
    panel.append(editor);
  }

  async function overlap(section, trigger) {
    if (!editable) {
      if (!await showPanel(t('territory.conflict.disputed'), trigger)) return;
      panel.append(element('p', section.domains.map(id => state.domains.find(item => item.id === id)?.name).join(', ')));
      for (const share of section.shares) panel.append(element('p', `${entityTitle(share.id)} · ${share.basisPoints / 100}%`));
      return;
    }
    operationForm('resolveOverlap', target => {
      const values = section.allowed.map(id => {
        const input = element('input', null, { type: 'number', min: 0, max: 10000, value: section.shares.find(item => item.id === id)?.basisPoints ?? '' });
        target.append(label(entityTitle(id), input));
        return { id, input };
      });
      target.append(element('p', t('territory.shareHelp')));
      return () => ({ sectionId: section.id, shares: values.filter(item => Number(item.input.value) > 0)
        .map(item => ({ id: item.id, basisPoints: Number(item.input.value) })) });
    }, trigger);
  }

  function topology(domain, splitting, trigger) {
    operationForm(splitting ? 'splitDomain' : 'mergeDomains', target => {
      if (splitting) {
        const line = element('textarea', null, { rows: 3, required: true });
        const assignments = element('div');
        assignments.dataset.mapSplitAssignments = '';
        const partIds = Array.from({ length: 100 }, () => crypto.randomUUID());
        cutField = line;
        line.addEventListener('input', () => { assignments.replaceChildren(); drawCut(); });
        target.append(label(t('territory.cutLine'), line), assignments);
        return () => ({ ids: [domain.id], partIds,
          line: line.value.trim().split('\n').map(row => row.split(',').map(value => value.trim() ? Number(value) : null)),
          locationParts: Object.fromEntries([...assignments.querySelectorAll('select')].map(picker => [picker.dataset.slug, Number(picker.value)])),
        });
      }
      const others = select(state.domains.filter(item => item.id !== domain.id).map(item => ({ id: item.id, title: item.name })), [], true);
      const name = element('input', null, { value: domain.name, maxLength: 120, required: true });
      const control = element('input', null, { type: 'checkbox' });
      target.append(label(t('territory.domains'), others), label(t('territory.domainName'), name), label(t('territory.mergeKeepControl'), control));
      return () => ({ ids: [domain.id, ...chosen(others)], name: name.value, ...(control.checked ? { politics: domain.politics ?? {} } : {}) });
    }, trigger);
  }

  function traceCut(latLng) {
    if (!cutField) return false;
    const coordinates = toPoint(latLng).join(', ');
    cutField.value = [cutField.value.trim(), coordinates].filter(Boolean).join('\n');
    cutField.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }

  function mapCut(event) { if (canEdit()) traceCut(event.latlng); }

  function drawCut() {
    cutLayer?.remove();
    const points = cutField.value.trim().split('\n').map(value => value.split(',').map(part => part.trim() ? Number(part) : NaN));
    if (points.length > 1 && points.every(pair => pair.length === 2 && pair.every(Number.isFinite))) {
      cutLayer = L.polyline(points.map(toLatLng), {
        color: '#f1b868', dashArray: '8 4', weight: 3, interactive: false,
      }).addTo(session.map);
    }
  }

  function chooseWeight(event) {
    operationForm('setLocationWeight', target => {
      const picked = select([{ id: '', title: t('territory.markerChoose') },
        ...state.locations.map(item => ({ id: item.slug, title: item.title }))], '');
      picked.required = true;
      const value = element('input', null, { type: 'number', min: 1, max: 5 });
      picked.addEventListener('change', () => {
        value.value = Object.hasOwn(state.locationWeights, picked.value) ? state.locationWeights[picked.value] : '';
      });
      target.append(label(t('territory.markerLocation'), picked), label(t('territory.locationWeight'), value),
        element('p', t('territory.weightHelp')));
      return () => ({ slug: picked.value, weight: value.value ? Number(value.value) : null });
    }, event.currentTarget);
  }

  async function showHistory(event) {
    const trigger = event.currentTarget;
    if (!await showPanel(t('territory.events'), trigger)) return;
    const title = panel.firstElementChild;
    try {
      const events = await recentHistory();
      if (!active() || panel.firstElementChild !== title) return;
      for (const item of [...events].reverse()) {
        const historyDate = territoryPanel.querySelector('[data-map-date]');
        panel.append(button(`${item.date} · ${t(`territory.action.${item.event ?? item.type ?? 'installGeography'}`)} · #${item.revision}`, () => {
          if (!canEdit()) return;
          historyDate.value = item.date;
          draw(item.date, item.revision);
        }));
        if (item.reason) panel.append(element('p', item.reason));
        if (item.story?.chronicle) panel.append(element('p', item.story.chronicle.title));
        if (item.story?.module) panel.append(button(item.story.module.title, () => openModuleDetail(item.story.module.title)));
      }
    } catch (error) { if (panel.firstElementChild === title) panel.append(element('p', errorText(error))); }
  }

  function recentHistory() {
    historyRequest ??= get('/history').catch(error => { historyRequest = null; throw error; });
    return historyRequest;
  }

  function domainForm(view, domain, enabled) {
    form.hidden = !enabled;
    form.open = false;
    fields.replaceChildren();
    fieldSet = null;
    if (!enabled) return;
    const meta = domain?.politics ?? {};
    const current = {
      status: select(options(territoryStatuses, 'territory.status'), meta.status ?? 'unknown'),
      risk: select(options(territoryRisks, 'territory.risk'), meta.risk ?? 'unknown'),
      event: select(options(['edit', 'capture', 'loss', 'transfer', 'agreement', 'dispute'], 'territory.action'), 'edit'),
      owner: select([], ''), claims: select([], [], true), hidden: select([], [], true), characters: select([], [], true),
      description: element('textarea', null, { value: meta.description ?? '', maxLength: 3000 }),
      notes: element('textarea', null, { value: meta.notes ?? '', maxLength: 3000 }),
      stability: element('input', null, { value: meta.stability ?? '', maxLength: 120 }),
      conflict: element('input', null, { value: meta.conflict ?? '', maxLength: 300 }),
      color: element('input', null, { value: meta.color ?? '', maxLength: 7, placeholder: '#aabbcc' }),
      reason: element('input', null, { maxLength: 500 }),
      value: element('input', null, { type: 'number', min: 1, max: 5, value: meta.value ?? '' }),
    };
    fieldSet = current;
    const availableLocations = new Map([...(meta.locationRefs ?? []).map(item => [item.slug, item]), ...view.locations.map(item => [item.slug, item])]);
    current.locations = select([...availableLocations.values()].map(item => ({ id: item.slug, title: item.title })),
      (meta.locations ?? []).map(item => item.slug), true);
    current.weights = new Map((meta.locations ?? []).map(item => [item.slug, item.weight]));
    current.shares = new Map((meta.shares ?? []).map(item => [item.id, item.basisPoints]));
    current.districts = select((meta.districts ?? []).map(item => ({ id: item.slug, title: item.name })),
      (meta.districts ?? []).map(item => item.slug), true);
    current.chronicle = select([{ id: '', title: t('territory.noReference') }], '');
    current.module = select([{ id: '', title: t('territory.noReference') }], '');
    const shareRows = element('div');
    const weightRows = element('div');
    const sharePicker = select([], [], true);
    const rows = (target, selected, values, min, max) => {
      target.replaceChildren(...[...selected.selectedOptions].map(option => {
        const input = element('input', null, { type: 'number', min, max, value: values.get(option.value) ?? '' });
        input.addEventListener('input', () => values.set(option.value, input.value === '' ? null : Number(input.value)));
        return label(option.text, input);
      }));
    };
    sharePicker.addEventListener('change', () => rows(shareRows, sharePicker, current.shares, 1, 10000));
    current.locations.addEventListener('change', () => rows(weightRows, current.locations, current.weights, 1, 5));
    rows(weightRows, current.locations, current.weights, 1, 5);
    for (const key of ['status', 'risk', 'owner', 'description', 'claims', 'hidden', 'characters', 'value', 'stability', 'conflict', 'color', 'districts',
      'notes', 'event', 'reason', 'chronicle', 'module', 'locations']) {
      const labels = { status: 'domainStatus', risk: 'mode.masquerade', hidden: 'hiddenInfluence', value: 'domainValue',
        conflict: 'mode.conflicts', locations: 'markers', districts: 'boundaries' };
      fields.append(label(t(`territory.${labels[key] ?? key}`), current[key]));
      current[key].dataset.politicalField = key;
    }
    fields.append(weightRows, label(t('territory.factualControl'), sharePicker), shareRows, element('p', t('territory.shareHelp')));
    current.sharePicker = sharePicker;
    current.ready = false;
    const fill = entries => {
      if (fieldSet !== current) return;
      const catalog = [...new Map([...(meta.entities ?? []), ...entries].map(item => [item.id, item])).values()];
      const populate = (field, from, value, multiple = false) => {
        field.replaceChildren(...select(from, value, multiple).options);
        if (!multiple) field.value = value ?? '';
      };
      populate(current.owner, [{ id: '', title: t('territory.category.unknown') }, ...catalog], meta.owner);
      populate(current.claims, catalog, meta.claims, true);
      populate(current.hidden, catalog, meta.hidden, true);
      populate(current.characters, catalog.filter(item => item.kind === 'characters'), meta.characters, true);
      populate(sharePicker, catalog, [...current.shares.keys()], true);
      rows(shareRows, sharePicker, current.shares, 1, 10000);
      current.ready = true;
    };
    if (graph.forces) fill(graph.forces);
    else {
      forceRequest ??= get('/forces').then(result => (graph.forces = result)).catch(error => {
        forceRequest = null;
        if (active() && fieldSet === current) fields.append(element('p', errorText(error)));
        return [];
      });
      forceRequest.then(result => { if (active() && graph.forces) fill(result); });
    }
    referenceRequest ??= get('/references').catch(() => { referenceRequest = null; return null; });
    referenceRequest.then(refs => {
      if (!refs || fieldSet !== current || !active()) return;
      const districtRefs = new Map([...(meta.districts ?? []), ...refs.districts].map(item => [item.slug, item.name]));
      current.districts.replaceChildren(...[...districtRefs].map(([id, name]) => new Option(name, id, false,
        meta.districts?.some(item => item.slug === id) ?? false)));
      current.chronicle.append(...refs.chronicles.map(item => new Option(item.title, item.id)));
      current.chronicle.addEventListener('change', () => {
        current.module.replaceChildren(new Option(t('territory.noReference'), ''),
          ...refs.modules.filter(item => item.chronicle === current.chronicle.value).map(item => new Option(item.title, item.id)));
      });
    });
  }

  function values() {
    if (!fieldSet || !form.open && !fieldSet.dirty) return {};
    const data = fieldSet;
    if (!data.ready) throw new Error(t('territory.politicsLoading'));
    return { event: data.event.value, reason: data.reason.value, chronicle: data.chronicle.value, module: data.module.value, politics: {
      status: data.status.value, risk: data.risk.value, owner: data.owner.value || null,
      description: data.description.value, notes: data.notes.value, stability: data.stability.value,
      conflict: data.conflict.value, value: Number(data.value.value) || null,
      color: data.color.value.trim() || null, districts: chosen(data.districts),
      claims: chosen(data.claims), hidden: chosen(data.hidden), characters: chosen(data.characters),
      shares: chosen(data.sharePicker).map(id => ({ id, basisPoints: data.shares.get(id) ?? 0 })),
      locations: chosen(data.locations).map(slug => ({ slug, weight: data.weights.get(slug) ?? null })),
    } };
  }

  function previewImpact(result, target) {
    if (!result.previous || !result.after) return;
    const previous = new Map(result.previous.rows.map(row => [row.id, row.percent]));
    const after = new Map(result.after.rows.map(row => [row.id, row.percent]));
    const ids = new Set([...previous.keys(), ...after.keys()]);
    for (const id of ids) {
      const from = previous.get(id) ?? 0;
      const to = after.get(id) ?? 0;
      if (from === to) continue;
      target.append(element('li', t('territory.boundaryImpact', { name: entityTitle(id),
        before: `${formatter.format(from)}%`, after: `${formatter.format(to)}%` })));
    }
    target.hidden = !target.childElementCount;
  }

  fields.addEventListener('input', () => { if (fieldSet) fieldSet.dirty = true; });
  mode.addEventListener('change', () => { refreshStyle(true); chart(); savePreferences(); });
  streets.addEventListener('change', () => { syncStreets(); refreshStyle(); savePreferences(); });
  for (const input of [filter, riskLayer, conflictLayer, districts, districtLabels]) input.addEventListener('change', () => { refreshStyle(); savePreferences(); });
  query.addEventListener('input', () => refreshStyle());
  metric.addEventListener('change', chart);
  panel.addEventListener('keydown', async event => {
    if (event.key === 'Escape' && await leavePanel(true)) refreshStyle();
  });
  return { render, details, pick, traceCut, form: domainForm, values, previewImpact, leavePanel, dirty: () => unsavedOperation, discard() {
    unsavedOperation = false;
  }, setBusy(busy) {
    for (const field of fields.querySelectorAll('input, textarea, select')) field.disabled = busy;
  }, clear() {
    controls.hidden = true;
    analytics.hidden = true;
    overlay?.remove();
    overlay = null;
    session.map?.off('click', mapCut);
    state = null;
    closePanel(false);
  } };
}
