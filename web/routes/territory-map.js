'use strict';

const express = require('express');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { isLocalRequest } = require('../lib/access');
const { cityDir, listCities, writeFileAtomic, getLightweightLocations, chroniclesDir, listModules, getChronicleDisplay } = require('../lib/db');
const { withFileLock } = require('../lib/mutex');
const { listDistricts } = require('../lib/districts');
const { splitMetaList } = require('../lib/parsers/location');
const { computeInfluence, loadDictionary } = require('../lib/influence');
const {
  validateGeography, validateDomainGeometry, validateBoundaryGeometry, geographyBoundary, boundaryCoverage, validTerritoryPoint,
  editTerritoryTopology, territoryPartition, TerritoryGeometryError,
} = require('../lib/territory-geometry');
const { normalizeTerritoryRaster } = require('../lib/territory-raster');
const { politicalCatalog, validatePolitics, validateShares, politicalProjection } = require('../lib/territory-politics');
const { readPackage, searchPackages } = require('../lib/territory-packages');

const router = express.Router();
const prefix = '/api/territory-map';
const previewSecret = randomBytes(32);
const previewLifetime = 10 * 60_000;
const imagePreviewKind = 'image';

function localTerritoryMap(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  if (!isLocalRequest(req)) return res.status(403).json({ code: 'local_only' });
  if (req.method === 'POST' && !req.is('application/json')) {
    return res.status(415).json({ code: 'json_required' });
  }
  next();
}

router.use(`${prefix}/:city`, async (req, res, next) => {
  try {
    if (!/^[a-z0-9_]+$/.test(req.params.city) || !(await listCities()).includes(req.params.city)) {
      return res.status(404).json({ code: 'city_not_found' });
    }
    req.territoryMapDir = path.join(cityDir(req.params.city), 'territory-map');
    next();
  } catch (error) { next(error); }
});

async function readState(dir) {
  try {
    const state = JSON.parse(await fs.readFile(path.join(dir, 'state.json'), 'utf8'));
    if (state.schemaVersion !== 1) throw new Error('Unsupported territory map schema');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return { schemaVersion: 1, revision: 0, geography: null, history: [] };
    throw error;
  }
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function previewSignature(city, version, expires, packageId) {
  return createHmac('sha256', previewSecret).update(JSON.stringify([city, version, expires, packageId])).digest('hex');
}

function validPreview(token, city, version, packageId) {
  if (typeof token !== 'string' || !/^\d{13}\.[a-f0-9]{64}$/.test(token)) return false;
  const [expires, signature] = token.split('.');
  return Number(expires) >= Date.now()
    && timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(previewSignature(city, version, expires, packageId), 'hex'));
}

function makePreview(city, version, kind) {
  const expires = String(Date.now() + previewLifetime);
  return `${expires}.${previewSignature(city, version, expires, kind)}`;
}

async function mapView(dir, entry, catalog, forces, districtInsights = entry?.districtInsights ?? {}) {
  const domains = await Promise.all((entry?.domains ?? []).map(async domain => ({
    ...domain,
    politics: forces && domain.politics ? {
      ...domain.politics, entities: (domain.politics.entities ?? []).map(entity => forces.get(entity.id) ?? entity),
    } : domain.politics,
    geometry: JSON.parse(await fs.readFile(domainFile(dir, domain.geometryVersion, domain.coordinateSpace), 'utf8')),
  })));
  const coverage = await boundaryCoverage(await readBoundary(dir, entry), domains);
  const locations = catalog ? [...catalog.values()] : entry?.locations ?? [];
  const markers = catalog ? projectMarkers(entry?.markers, catalog) : entry?.markers ?? [];
  const locationWeights = entry?.locationWeights ?? {};
  const projection = await politicalProjection(coverage.boundary, coverage.domains, locations, markers, entry?.decisions, locationWeights);
  return { revision: entry?.revision ?? 0, geography: entry?.geography ?? null, image: entry?.image ?? null,
    date: entry?.date ?? entry?.history?.at(-1)?.date ?? null, locations, markers, locationWeights,
    districtInsights, ...coverage, ...projection };
}

async function readDistrictInsights(city, geography) {
  if (!geography) return {};
  const districts = await listDistricts(city);
  const links = geography.districtLinks ?? (geography.packageId === 'paris-arrondissements'
    ? Object.fromEntries(districts.filter(({ slug }) => /^district_(0[1-9]|1\d|20)$/.test(slug)).map(({ slug }) => [slug, slug]))
    : {});
  const linked = Object.entries(links);
  if (!linked.length) return {};
  const [locations, dictionary] = await Promise.all([getLightweightLocations(city), loadDictionary(city)]);
  const levelOrder = ['high', 'medium', 'low'];
  const cards = new Map(districts.map(district => [district.slug, { ...district, locations: [] }]));
  for (const location of locations) {
    const [district, locationFolder] = location.dirRelPath.split('/');
    const card = cards.get(district);
    if (locationFolder && card) card.locations.push(location);
  }
  const insights = new Map();
  for (const slug of new Set(Object.values(links))) {
    const card = cards.get(slug);
    if (!card) continue;
    const { blocks } = computeInfluence(card.locations, dictionary);
    const names = rows => rows.map(row => row.name).filter(Boolean);
    const factions = splitMetaList(card.sect);
    const clans = splitMetaList(card.clan);
    insights.set(slug, {
      slug, factions: factions.length ? factions : names(blocks.factions),
      clans: clans.length ? clans : names(blocks.clans), presence: names(blocks.lineages),
      risk: levelOrder.find(level => blocks.masquerade.some(row => row.key === level)) ?? 'unknown',
    });
  }
  return Object.fromEntries(linked.filter(([, slug]) => insights.has(slug)).map(([id, slug]) => [id, insights.get(slug)]));
}

async function locationCatalog(city) {
  const entries = new Map();
  for (const location of await getLightweightLocations(city)) {
    if (!entries.has(location.slug)) {
      entries.set(location.slug, { slug: location.slug, title: location.title || location.slug,
        highRisk: location.masqueradeLevel === 'high', risk: location.masqueradeLevel ?? 'unknown' });
    }
  }
  return entries;
}

function projectMarkers(markers, catalog) {
  return (markers ?? []).flatMap(marker => {
    const location = catalog.get(marker.slug);
    return location ? [{ ...marker, ...location }] : [];
  });
}

function domainFile(dir, version, coordinateSpace) {
  return geometryFile(dir, 'domains', version, coordinateSpace);
}

function geometryFile(dir, folder, version, coordinateSpace) {
  return path.join(dir, folder, `${version}.${coordinateSpace === 'image' ? 'json' : 'geojson'}`);
}

async function readBoundary(dir, entry) {
  if (entry?.cityBoundary) {
    const { geometryVersion, coordinateSpace } = entry.cityBoundary;
    const file = geometryFile(dir, 'boundaries', geometryVersion, coordinateSpace);
    return { source: 'custom', geometryVersion, geometry: JSON.parse(await fs.readFile(file, 'utf8')) };
  }
  if (!entry?.geography) return null;
  const file = path.join(dir, 'geography', `${entry.geography.version}.geojson`);
  return { ...await geographyBoundary(JSON.parse(await fs.readFile(file, 'utf8'))), geometryVersion: entry.geography.version };
}

function digest(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function invalidatedOverlaps(before, after) {
  const retained = new Set(after.contested.map(section => section.id));
  return before.contested.filter(section => section.shares.length && !retained.has(section.id)).map(section => section.id);
}

async function assignSplitLocations(parts, politics, markers, overrides) {
  const links = politics?.locations ?? [];
  const allowed = new Set(links.map(link => link.slug));
  if (overrides !== undefined && (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)
      || !Object.entries(overrides).every(([slug, index]) => allowed.has(slug) && Number.isInteger(index)
        && index >= 0 && index < parts.length))) {
    throw new TerritoryGeometryError('invalid_reference');
  }
  const { membership } = await territoryPartition(null, parts, markers.filter(marker => allowed.has(marker.slug)));
  const assignments = links.map(link => {
    const candidates = membership.get(link.slug) ?? [];
    const index = overrides && Object.hasOwn(overrides, link.slug) ? overrides[link.slug]
      : candidates.length === 1 ? parts.findIndex(part => part.id === candidates[0]) : 0;
    const reference = politics.locationRefs?.find(entry => entry.slug === link.slug);
    return { ...link, index, title: reference?.title ?? link.slug, reference };
  });
  if (politics) for (const [index, part] of parts.entries()) {
    const assigned = assignments.filter(item => item.index === index);
    part.politics = { ...politics, locations: assigned.map(({ slug, weight }) => ({ slug, weight })),
      locationRefs: assigned.map(item => item.reference).filter(Boolean) };
  }
  return assignments.map(({ slug, index, title }) => ({ slug, index, title }));
}

async function geographyMatches(city, features) {
  const districts = (await listDistricts(city)).filter(item => item.slug);
  return {
    districts,
    proposed: Object.fromEntries(features.filter(feature => feature.properties.role === 'district')
      .map(feature => [feature.id, districts.find(item => item.slug === feature.id)?.slug ?? null])),
  };
}

async function saveRevision(dir, city, state, change, operation, catalog) {
  const revision = state.revision + 1;
  const next = { ...state, ...change, revision };
  catalog ??= await locationCatalog(city);
  if (next.domains?.some(domain => domain.politics?.entities?.length)) {
    const forces = await politicalCatalog(city);
    next.domains = next.domains.map(domain => domain.politics ? { ...domain, politics: {
      ...domain.politics, entities: (domain.politics.entities ?? []).map(entity => forces.get(entity.id) ?? entity),
    } } : domain);
  }
  next.locations = [...catalog.values()];
  next.markers = projectMarkers(next.markers, catalog);
  next.districtInsights = await readDistrictInsights(city, next.geography);
  const view = await mapView(dir, { ...next, date: operation.date });
  const retained = new Set(view.contested.map(section => section.id));
  next.decisions = Object.fromEntries(Object.entries(next.decisions ?? {}).filter(([id]) => retained.has(id)));
  next.history.push({
    ...operation, revision, geography: next.geography ?? null, image: next.image ?? null,
    domains: next.domains ?? [], cityBoundary: next.cityBoundary ?? null, markers: next.markers ?? [],
    decisions: next.decisions, locations: next.locations, locationWeights: next.locationWeights ?? {},
    districtInsights: next.districtInsights, recordedAt: new Date().toISOString(),
  });
  await writeFileAtomic(path.join(dir, 'state.json'), JSON.stringify(next), 'utf8');
  return view;
}

function validCommand({ baseRevision, operationId }) {
  return Number.isSafeInteger(baseRevision) && baseRevision >= 0
    && typeof operationId === 'string' && /^[a-zA-Z0-9-]{16,80}$/.test(operationId);
}

function revisionProblem(state, { baseRevision, date }) {
  if (state.revision !== baseRevision) {
    return { status: 409, code: 'revision_conflict', revision: state.revision };
  }
  if (date < (state.history.at(-1)?.date || '')) return { status: 422, code: 'backdated' };
  return null;
}

function sendResult(res, { status = 200, ...response }) {
  res.status(status).json(response);
}

const geometryCommands = ['saveDomain', 'deleteDomain', 'setCityBoundary', 'resetCityBoundary', 'setMarker', 'removeMarker',
  'resolveOverlap', 'splitDomain', 'mergeDomains', 'snapshot', 'setLocationWeight'];

function validEntityId(id) {
  return typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
}

async function storyReferences(city) {
  const [directories, modules, districts] = await Promise.all([
    fs.readdir(chroniclesDir(city), { withFileTypes: true }).catch(() => []), listModules(city), listDistricts(city),
  ]);
  const chronicles = await Promise.all(directories.filter(item => item.isDirectory() && !/^[_.]/.test(item.name))
    .map(async item => ({ id: item.name, title: await getChronicleDisplay(city, item.name) })));
  return { chronicles, modules: modules.map(item => ({ id: `${item.chronicle}/${item.name}`, title: item.name,
    chronicle: item.chronicle })), districts: districts.map(({ slug, name }) => ({ slug, name })) };
}

async function storyFor(city, chronicle, module) {
  if (!chronicle && !module) return undefined;
  const refs = await storyReferences(city);
  const story = refs.chronicles.find(item => item.id === chronicle);
  const episode = module ? refs.modules.find(item => item.id === module && item.chronicle === chronicle) : null;
  if (!story || (module && !episode)) throw new TerritoryGeometryError('invalid_reference');
  return { chronicle: story, module: episode };
}

async function storeDomainGeometry(dir, geometry, coordinateSpace) {
  const version = digest(geometry);
  const file = domainFile(dir, version, coordinateSpace);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(geometry), 'utf8');
  return version;
}

async function geometryCommand(req, res, next, preview) {
  try {
    const { type, baseRevision, operationId, date, name, id, coordinateSpace, ring, polygons, previewToken, slug, point,
      politics, sectionId, shares, ids, line, partIds, reason, event, chronicle, module, weight, locationParts } = req.body ?? {};
    const city = req.params.city;
    const boundaryCommand = type === 'setCityBoundary' || type === 'resetCityBoundary';
    const markerCommand = type === 'setMarker' || type === 'removeMarker';
    const deleting = type === 'deleteDomain' || type === 'resetCityBoundary' || type === 'removeMarker';
    const topology = type === 'splitDomain' || type === 'mergeDomains';
    const weightCommand = type === 'setLocationWeight';
    const extra = topology || type === 'resolveOverlap' || type === 'snapshot' || weightCommand;
    if (!geometryCommands.includes(type) || !validCommand({ baseRevision, operationId })
        || (!boundaryCommand && !markerCommand && !extra && !validEntityId(id))
        || ((markerCommand || weightCommand) && (typeof slug !== 'string' || !slug || slug.length > 240))
        || !['wgs84', 'image'].includes(coordinateSpace)) {
      return res.status(400).json({ code: 'invalid_command' });
    }
    if (!validDate(date)) return res.status(422).json({ code: 'invalid_date' });
    if ((reason !== undefined && (typeof reason !== 'string' || reason.length > 500))
        || (event !== undefined && !['capture', 'loss', 'transfer', 'agreement', 'dispute', 'edit'].includes(event))) {
      return res.status(422).json({ code: 'invalid_politics' });
    }
    const title = typeof name === 'string' ? name.trim() : '';
    if (!extra && !boundaryCommand && !markerCommand && !deleting && (!title || title.length > 120)) {
      return res.status(422).json({ code: 'invalid_domain_name' });
    }
    if (markerCommand && !deleting && !validTerritoryPoint(point, coordinateSpace)) {
      return res.status(422).json({ code: 'invalid_marker_point' });
    }
    const geometry = deleting || markerCommand || extra ? null : boundaryCommand || polygons !== undefined
      ? await validateBoundaryGeometry(polygons, coordinateSpace) : await validateDomainGeometry(ring, coordinateSpace);
    const geometryVersion = geometry ? digest(geometry) : null;
    const fingerprint = digest(markerCommand
      ? { type, date, slug, coordinateSpace, point: deleting ? null : point }
      : { type, date, id, coordinateSpace, title, geometryVersion, politics, sectionId, shares, ids, line, partIds, reason, event, chronicle, module,
        slug: weightCommand ? slug : undefined, weight, locationParts });
    const proof = digest([baseRevision, operationId, fingerprint]);
    const dir = req.territoryMapDir;
    const run = async () => {
      const state = await readState(dir);
      const prior = state.history.find(entry => entry.operationId === operationId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) return { status: 409, code: 'operation_conflict' };
        if (!preview) return mapView(dir, prior);
      }
      const problem = revisionProblem(state, { baseRevision, date });
      if (problem) return problem;
      const activeSpace = state.image ? 'image' : state.geography ? 'wgs84' : null;
      if (activeSpace !== coordinateSpace) return { status: 422, code: 'wrong_coordinate_space' };
      if (!preview && !validPreview(previewToken, req.params.city, proof, 'domain')) {
        return { status: 422, code: 'invalid_preview' };
      }
      const operation = { operationId, date, fingerprint, type, reason: reason?.trim() || undefined, event,
        story: await storyFor(city, chronicle, module) };
      const domains = state.domains ?? [];
      if (type === 'snapshot') {
        if (preview) return { action: 'snapshot', previewToken: makePreview(city, proof, 'domain') };
        return saveRevision(dir, city, state, {}, operation);
      }
      if (weightCommand) {
        if (weight !== null && (!Number.isInteger(weight) || weight < 1 || weight > 5)) {
          return { status: 422, code: 'invalid_weight' };
        }
        const catalog = await locationCatalog(city);
        if (!catalog.has(slug)) return { status: 404, code: 'marker_location_not_found' };
        const oldWeights = state.locationWeights ?? {};
        const entries = Object.entries(oldWeights).filter(([id]) => id !== slug);
        if (weight !== null) entries.push([slug, weight]);
        const locationWeights = Object.fromEntries(entries);
        if (preview) {
          const view = await mapView(dir, state, catalog);
          const after = await politicalProjection(view.boundary, view.domains, view.locations, view.markers, state.decisions, locationWeights);
          return { action: 'weight', after: after.analytics.strategic, previewToken: makePreview(city, proof, 'domain') };
        }
        return saveRevision(dir, city, state, { locationWeights }, {
          ...operation, slug, before: Object.hasOwn(oldWeights, slug) ? oldWeights[slug] : null, after: weight,
        }, catalog);
      }
      if (type === 'resolveOverlap') {
        const view = await mapView(dir, state);
        const section = view.contested.find(item => item.id === sectionId);
        if (!section) return { status: 404, code: 'overlap_not_found' };
        const allocation = validateShares(shares, new Set(section.allowed));
        const decisions = { ...state.decisions };
        if (allocation.length) decisions[sectionId] = { shares: allocation };
        else delete decisions[sectionId];
        if (preview) {
          const after = await politicalProjection(view.boundary, view.domains, view.locations, view.markers, decisions, view.locationWeights);
          return { action: 'overlap', previous: view.analytics.area, after: after.analytics.area,
            previewToken: makePreview(city, proof, 'domain') };
        }
        return saveRevision(dir, city, state, { decisions }, { ...operation, sectionId });
      }
      if (topology) {
        const splitting = type === 'splitDomain';
        if (!Array.isArray(ids) || (splitting ? ids.length !== 1 : ids.length < 2)
            || new Set(ids).size !== ids.length || !ids.every(validEntityId)
            || (splitting && (!Array.isArray(line) || !Array.isArray(partIds) || new Set(partIds).size !== partIds.length
              || !partIds.every(validEntityId))) || (!splitting && (!title || title.length > 120))) {
          return { status: 400, code: 'invalid_command' };
        }
        const originals = ids.map(id => domains.find(domain => domain.id === id));
        if (originals.some(domain => !domain)) return { status: 404, code: 'domain_not_found' };
        const view = await mapView(dir, state);
        const selected = ids.map(id => view.domains.find(domain => domain.id === id));
        const results = await editTerritoryTopology(selected.map(domain => domain.geometry), coordinateSpace, splitting ? line : null);
        if (domains.length - ids.length + results.length > 100) return { status: 422, code: 'domain_limit' };
        const resultIds = splitting ? [ids[0], ...partIds] : [ids[0]];
        if (resultIds.length < results.length || resultIds.slice(1).some(id => domains.some(domain => domain.id === id))) {
          return { status: 422, code: 'invalid_command' };
        }
        const catalog = await locationCatalog(city);
        const owners = await politicalCatalog(city);
        let revised = politics === undefined ? originals[0].politics
          : validatePolitics(politics, owners, catalog, originals[0].politics, await listDistricts(city));
        if (!splitting && politics === undefined && new Set(originals.map(domain => digest(domain.politics?.shares ?? []))).size > 1) {
          return { status: 422, code: 'merge_requires_control' };
        }
        if (!splitting && originals.some(domain => domain.politics)) {
          const combine = (key, id) => [...new Map(originals.slice().reverse()
            .flatMap(domain => (domain.politics?.[key] ?? []).map(item => [item[id], item])))].map(([, item]) => item);
          revised = { ...(revised ?? {}), locations: combine('locations', 'slug'), locationRefs: combine('locationRefs', 'slug'),
            districts: combine('districts', 'slug'), entities: revised?.entities ?? [] };
        }
        const controlSince = digest(revised?.shares ?? []) === digest(originals[0].politics?.shares ?? [])
          ? originals[0].controlSince : revised?.shares?.length ? date : undefined;
        const created = results.map((shape, index) => ({
          id: resultIds[index], name: splitting && index > 0 ? `${originals[0].name.slice(0, 110)} ${index + 1}` : title || originals[0].name,
          coordinateSpace, geometryVersion: digest(shape), geometry: shape,
          politics: revised, controlSince,
        }));
        const assignments = splitting ? await assignSplitLocations(created, revised, projectMarkers(state.markers, catalog), locationParts) : [];
        const remaining = domains.filter(domain => !ids.includes(domain.id));
        if (preview) {
          const projected = [...view.domains.filter(domain => !ids.includes(domain.id)), ...created];
          const after = await politicalProjection(view.boundary, projected, [...catalog.values()], view.markers, state.decisions, view.locationWeights);
          return { action: type, domains: created, previous: view.analytics.area, after: after.analytics.area,
            assignments, invalidated: invalidatedOverlaps(view, after),
            previewToken: makePreview(city, proof, 'domain') };
        }
        for (const domain of created) await storeDomainGeometry(dir, domain.geometry, coordinateSpace);
        return saveRevision(dir, city, state, {
          domains: [...remaining, ...created.map(({ geometry, ...domain }) => domain)],
        }, { ...operation, domainIds: ids }, catalog);
      }
      if (markerCommand) {
        const catalog = await locationCatalog(city);
        const location = catalog.get(slug);
        if (!location) return { status: 404, code: 'marker_location_not_found' };
        const markers = state.markers ?? [];
        const previous = markers.find(marker => marker.slug === slug);
        if (deleting && !previous) return { status: 404, code: 'marker_not_found' };
        const marker = deleting ? null : { ...location, point, coordinateSpace };
        if (preview) return { action: deleting ? 'delete' : previous ? 'update' : 'create', marker,
          previewToken: makePreview(city, proof, 'domain') };
        const updated = markers.filter(item => item.slug !== slug);
        if (marker) updated.push(marker);
        return saveRevision(dir, city, state, { markers: updated }, { ...operation, slug }, catalog);
      }
      if (boundaryCommand) {
        if (deleting && !state.cityBoundary) return { status: 404, code: 'boundary_not_found' };
        const cityBoundary = geometry ? { geometryVersion, coordinateSpace } : null;
        if (preview) {
          const before = await mapView(dir, state);
          const proposed = geometry ? { source: 'custom', geometryVersion, geometry }
            : await readBoundary(dir, { geography: state.geography });
          const after = await boundaryCoverage(proposed, before.domains);
          const projection = await politicalProjection(after.boundary, after.domains, before.locations, before.markers,
            state.decisions, before.locationWeights);
          return {
            action: deleting ? 'reset' : 'update', boundary: after.boundary,
            previousBoundaryArea: before.boundary?.area ?? null,
            invalidated: invalidatedOverlaps(before, projection),
            impacts: after.domains.map((domain, index) => ({
              id: domain.id, name: domain.name, before: before.domains[index].coverage, after: domain.coverage,
            })),
            previewToken: makePreview(req.params.city, proof, 'domain'),
          };
        }
        if (geometry) {
          const file = geometryFile(dir, 'boundaries', geometryVersion, coordinateSpace);
          await fs.mkdir(path.dirname(file), { recursive: true });
          await writeFileAtomic(file, JSON.stringify(geometry), 'utf8');
        }
        return saveRevision(dir, city, state, { cityBoundary }, operation);
      }
      const previous = domains.find(domain => domain.id === id);
      if (deleting && !previous) return { status: 404, code: 'domain_not_found' };
      if (!deleting && !previous && domains.length >= 100) return { status: 422, code: 'domain_limit' };
      const catalog = politics === undefined ? null : await locationCatalog(city);
      const politicalData = politics === undefined ? previous?.politics
        : validatePolitics(politics, await politicalCatalog(city), catalog, previous?.politics, await listDistricts(city));
      if (politics !== undefined && !deleting) {
        const taken = new Set(domains.filter(other => other.id !== id)
          .flatMap(other => (other.politics?.locations ?? []).map(item => item.slug)));
        const existing = new Set((previous?.politics?.locations ?? []).map(item => item.slug));
        if (politicalData.locations.some(item => taken.has(item.slug) && !existing.has(item.slug))) {
          return { status: 422, code: 'location_already_linked' };
        }
      }
      const domain = deleting ? null : { id, name: title, geometryVersion, coordinateSpace,
        politics: politicalData, controlSince: previous?.controlSince && digest(previous.politics?.shares ?? []) === digest(politicalData?.shares ?? [])
          ? previous.controlSince : politicalData?.shares.length ? date : undefined };
      const updated = deleting ? domains.filter(item => item.id !== id)
        : previous ? domains.map(item => item.id === id ? domain : item) : [...domains, domain];
      if (preview) {
        const view = await mapView(dir, state);
        const projections = view.domains.filter(item => item.id !== id);
        if (domain) projections.push({ ...domain, geometry });
        const after = await politicalProjection(view.boundary, projections, catalog ? [...catalog.values()] : view.locations,
          view.markers, state.decisions, view.locationWeights);
        return {
          action: deleting ? 'delete' : previous ? 'update' : 'create',
          domain: domain ? { ...domain, geometry } : null,
          previous: view.analytics.area, after: after.analytics.area,
          invalidated: invalidatedOverlaps(view, after),
          previewToken: makePreview(req.params.city, proof, 'domain'),
        };
      }
      if (domain) {
        await storeDomainGeometry(dir, geometry, coordinateSpace);
      }
      return saveRevision(dir, city, state, { domains: updated }, {
        ...operation, domainId: id, before: previous ?? null, after: domain,
      }, catalog);
    };
    sendResult(res, preview ? await run() : await withFileLock(path.join(dir, 'commands'), run));
  } catch (error) {
    if (error instanceof TerritoryGeometryError) return res.status(422).json({ code: error.code });
    next(error);
  }
}

router.get(`${prefix}/:city`, async (req, res, next) => {
  try {
    const state = await readState(req.territoryMapDir);
    if (req.query.revision !== undefined) {
      if (typeof req.query.revision !== 'string' || !/^[1-9]\d{0,14}$/.test(req.query.revision) || req.query.at !== undefined) {
        return res.status(400).json({ code: 'invalid_command' });
      }
      const entry = state.history.find(item => item.revision === Number(req.query.revision));
      if (!entry) return res.status(404).json({ code: 'revision_not_found' });
      return res.json(await mapView(req.territoryMapDir, entry));
    }
    if (req.query.at === undefined) {
      const catalog = state.geography || state.image ? await locationCatalog(req.params.city) : new Map();
      const forces = state.domains?.some(domain => domain.politics?.entities?.length) ? await politicalCatalog(req.params.city) : null;
      const districtInsights = await readDistrictInsights(req.params.city, state.geography);
      const view = await mapView(req.territoryMapDir, state, catalog, forces, districtInsights);
      const locationChange = Boolean(state.locations && digest(state.locations) !== digest(view.locations));
      const forceChange = view.domains.some((item, index) => digest(item.politics?.entities ?? []) !== digest(state.domains[index]?.politics?.entities ?? []));
      const districtChange = digest(state.districtInsights ?? {}) !== digest(districtInsights);
      return res.json({ ...view, projectionChanged: locationChange || forceChange || districtChange });
    }
    if (!validDate(req.query.at)) return res.status(400).json({ code: 'invalid_date' });
    const entry = state.history.findLast(item => item.date <= req.query.at);
    res.json(await mapView(req.territoryMapDir, entry));
  } catch (error) { next(error); }
});

router.get(`${prefix}/:city/forces`, async (req, res, next) => {
  try { res.json([...await politicalCatalog(req.params.city)].map(([, entry]) => entry)); }
  catch (error) { next(error); }
});

router.get(`${prefix}/:city/references`, async (req, res, next) => {
  try { res.json(await storyReferences(req.params.city)); }
  catch (error) { next(error); }
});

router.get(`${prefix}/:city/history`, async (req, res, next) => {
  try {
    const state = await readState(req.territoryMapDir);
    res.json(state.history.map(({ revision, date, recordedAt, type, event, reason, story, domainId, domainIds, sectionId, before, after, slug }) =>
      ({ revision, date, recordedAt, type, event, reason, story, domainId, domainIds, sectionId, before, after, slug })));
  } catch (error) { next(error); }
});

router.get(`${prefix}/:city/geography/:version`, async (req, res, next) => {
  try {
    const version = req.params.version;
    const state = await readState(req.territoryMapDir);
    if (!/^[a-f0-9]{64}$/.test(version) || !state.history.some(entry => entry.geography?.version === version)) {
      return res.status(404).json({ code: 'geography_not_found' });
    }
    const body = await fs.readFile(path.join(req.territoryMapDir, 'geography', `${version}.geojson`), 'utf8');
    res.type('application/geo+json').send(body);
  } catch (error) { next(error); }
});

router.get(`${prefix}/:city/images/:version`, async (req, res, next) => {
  try {
    const { version } = req.params;
    const state = await readState(req.territoryMapDir);
    if (!/^[a-f0-9]{64}$/.test(version) || !state.history.some(entry => entry.image?.version === version)) {
      return res.status(404).json({ code: 'image_not_found' });
    }
    const body = await fs.readFile(path.join(req.territoryMapDir, 'images', `${version}.png`));
    res.set('X-Content-Type-Options', 'nosniff').type('image/png').send(body);
  } catch (error) { next(error); }
});

router.post(`${prefix}/:city/images/preview`, (req, res) => {
  const raster = normalizeTerritoryRaster(req.body?.image);
  if (raster.code) return res.status(422).json({ code: raster.code });
  const version = createHash('sha256').update(raster.buffer).digest('hex');
  res.json({
    width: raster.width,
    height: raster.height,
    previewToken: makePreview(req.params.city, version, imagePreviewKind),
  });
});

router.get(`${prefix}/:city/catalog`, async (req, res, next) => {
  try {
    const query = typeof req.query.q === 'string' ? req.query.q.slice(0, 240) : '';
    res.json({ packages: await searchPackages(query) });
  } catch (error) { next(error); }
});

router.post(`${prefix}/:city/imports/preview`, async (req, res, next) => {
  try {
    let geojson = req.body?.geojson;
    let metadata = null;
    if (req.body?.packageId !== undefined) {
      const pack = await readPackage(req.body.packageId);
      if (!pack) return res.status(404).json({ code: 'geography_not_found' });
      geojson = pack.geography;
      metadata = pack.metadata;
    }
    const { collection, vertexCount } = await validateGeography(geojson);
    const version = createHash('sha256').update(JSON.stringify(collection)).digest('hex');
    const matches = await geographyMatches(req.params.city, collection.features);
    res.json({ featureCount: collection.features.length, vertexCount, geography: collection, metadata, matches,
      previewToken: makePreview(req.params.city, version, metadata?.id ?? null) });
  } catch (error) {
    if (error instanceof TerritoryGeometryError) {
      return res.status(422).json({ code: error.code, feature: error.feature });
    }
    next(error);
  }
});

router.post(`${prefix}/:city/commands/preview`, (req, res, next) => geometryCommand(req, res, next, true));

router.post(`${prefix}/:city/commands`, async (req, res, next) => {
  if (geometryCommands.includes(req.body?.type)) return geometryCommand(req, res, next, false);
  try {
    const { type, baseRevision, operationId, date, source, license, geojson, previewToken, packageId = null,
      keepCoordinates, districtLinks, datasetDate, validFrom, validTo } = req.body ?? {};
    if (!['installGeography', 'installImage'].includes(type) || !validCommand({ baseRevision, operationId })) {
      return res.status(400).json({ code: 'invalid_command' });
    }
    if (!validDate(date)) return res.status(422).json({ code: 'invalid_date' });
    const period = { datasetDate: datasetDate || undefined, validFrom: validFrom || undefined, validTo: validTo || undefined };
    if (Object.values(period).some(value => value !== undefined && !validDate(value))
        || (period.validFrom && period.validTo && period.validFrom > period.validTo)) {
      return res.status(422).json({ code: 'invalid_date' });
    }
    const attribution = typeof req.body.attribution === 'string' ? req.body.attribution.trim() : '';
    const installingImage = type === 'installImage';
    if (keepCoordinates !== undefined && (typeof keepCoordinates !== 'boolean' || !installingImage)) {
      return res.status(400).json({ code: 'invalid_command' });
    }
    if (typeof source !== 'string' || source.length > 500
        || typeof license !== 'string' || license.length > 240
        || attribution.length > 500 || (!installingImage && (!source.trim() || !license.trim() || !attribution))) {
      return res.status(422).json({ code: 'invalid_attribution' });
    }
    const pack = packageId === null ? null : await readPackage(packageId);
    if (packageId !== null && !pack) {
      return res.status(422).json({ code: 'invalid_package' });
    }
    let raster;
    let payload;
    let links;
    if (installingImage) {
      if (packageId !== null) return res.status(422).json({ code: 'invalid_package' });
      raster = normalizeTerritoryRaster(req.body.image);
      if (raster.code) return res.status(422).json({ code: raster.code });
      payload = raster.buffer;
    } else {
      const { collection } = await validateGeography(geojson);
      payload = JSON.stringify(collection);
      if (districtLinks !== undefined) {
        const matches = await geographyMatches(req.params.city, collection.features);
        const allowed = new Set(matches.districts.map(item => item.slug));
        const features = new Set(Object.keys(matches.proposed));
        if (!districtLinks || typeof districtLinks !== 'object' || Array.isArray(districtLinks)
            || !Object.entries(districtLinks).every(([id, slug]) => features.has(id) && allowed.has(slug))) {
          return res.status(422).json({ code: 'invalid_reference' });
        }
        links = districtLinks;
      }
    }
    const version = createHash('sha256').update(payload).digest('hex');
    const metadata = { version, source: source.trim(), license: license.trim(), attribution };
    if (pack?.checksum && pack.checksum !== version) return res.status(422).json({ code: 'invalid_package' });
    const { metadata: packaged } = pack ?? {};
    const geography = installingImage ? null : packaged
      ? { version, source: packaged.source, license: packaged.license, attribution: packaged.attribution, packageId,
        externalId: packaged.externalId, datasetVersion: packaged.version, ...period, datasetDate: packaged.datasetDate ?? period.datasetDate,
        retrievedAt: packaged.retrievedAt, districtLinks: links }
      : { ...metadata, districtLinks: links, ...period };
    const image = installingImage ? { ...metadata, width: raster.width, height: raster.height, coordinateSpace: 'image' } : null;
    const fingerprint = createHash('sha256').update(JSON.stringify(installingImage
      ? { type, date, image, ...(keepCoordinates ? { keepCoordinates } : {}) }
      : { type, date, geography })).digest('hex');
    const dir = req.territoryMapDir;
    const result = await withFileLock(path.join(dir, 'commands'), async () => {
      const state = await readState(dir);
      const previous = state.history.find(entry => entry.operationId === operationId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) return { status: 409, code: 'operation_conflict' };
        return mapView(dir, previous);
      }
      if (state.revision !== baseRevision) {
        return { status: 409, code: 'revision_conflict', revision: state.revision };
      }
      if (!validPreview(previewToken, req.params.city, version, installingImage ? imagePreviewKind : packageId)) {
        return { status: 422, code: 'invalid_preview' };
      }
      if (date < (state.history.at(-1)?.date || '')) return { status: 422, code: 'backdated' };
      if (keepCoordinates && (!state.image || state.image.width * image.height !== image.width * state.image.height)) {
        return { status: 422, code: 'image_aspect_mismatch' };
      }
      const assets = path.join(dir, installingImage ? 'images' : 'geography');
      await fs.mkdir(assets, { recursive: true });
      const file = path.join(assets, `${version}.${installingImage ? 'png' : 'geojson'}`);
      await writeFileAtomic(file, payload);
      const sameBase = keepCoordinates || (installingImage ? state.image?.version === version : state.geography?.version === version);
      const domains = sameBase ? (state.domains ?? []) : [];
      const cityBoundary = sameBase ? state.cityBoundary ?? null : null;
      const markers = sameBase ? state.markers ?? [] : [];
      return saveRevision(dir, req.params.city, state, { geography, image, domains, cityBoundary, markers },
        { operationId, fingerprint, date, type });
    });
    sendResult(res, result);
  } catch (error) {
    if (error instanceof TerritoryGeometryError) {
      return res.status(422).json({ code: error.code, feature: error.feature });
    }
    next(error);
  }
});

module.exports = { router, prefix, localTerritoryMap };
