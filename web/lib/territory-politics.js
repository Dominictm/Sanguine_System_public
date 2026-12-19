'use strict';

const { createHash } = require('node:crypto');
const { getGraphCharacters } = require('./db');
const { loadDictionary, controlOptions } = require('./influence');
const { territoryPartition, TerritoryGeometryError } = require('./territory-geometry');

const statuses = ['controlled', 'disputed', 'shared', 'neutral', 'free', 'occupied', 'forbidden', 'unknown'];
const risks = ['unknown', 'low', 'medium', 'high'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = (value, max) => {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > max) throw new TerritoryGeometryError('invalid_politics');
  return value.trim();
};

async function politicalCatalog(city) {
  const [dictionary, characters] = await Promise.all([loadDictionary(city), getGraphCharacters(city)]);
  const options = controlOptions(dictionary);
  const entries = new Map();
  function add(kind, key, title, extra = {}) {
    const id = `${kind}:${key}`;
    if (key && title) entries.set(id, { id, kind, title, ...extra });
  }
  for (const clan of dictionary.clans) add('clans', clan.slug, clan.name, {
    faction: clan.sect || null, lineage: 'vampires',
    icon: dictionary.art.clans?.has(`${clan.slug}.png`) ? `/img/system/library/clans/${clan.slug}.png` : null,
  });
  for (const group of [...options.groups, ...options.factionGroups]) {
    if (group.key === 'clans') continue;
    const lineage = { sects: 'vampires', kiths: 'fairies', courts: 'fairies', tribes: 'werewolves',
      mortal: 'mortals', hunters: 'hunters' }[group.key];
    for (const item of group.items) add(group.key, item.value, item.value, { lineage });
  }
  for (const item of options.lineages) add('lineages', item.key, item.value, { icon: item.icon });
  for (const person of characters) add('characters', person.slug, person.name || person.slug, {
    clan: person.clan ?? null, lineage: person.lineageFolder ?? null, faction: person.sect ?? null,
  });
  const byClan = new Map([...entries.values()].filter(item => item.kind === 'clans').map(item => [item.title, item]));
  for (const item of entries.values()) {
    const clan = item.kind === 'clans' ? item : byClan.get(item.clan);
    const faction = item.faction || clan?.faction;
    const lineage = item.kind === 'lineages' ? item : entries.get(`lineages:${item.lineage}`);
    item.groups = {
      factions: faction ? { id: `sects:${faction}`, title: faction }
        : ['sects', 'courts', 'tribes', 'mortal'].includes(item.kind) ? { id: item.id, title: item.title } : null,
      clans: clan ? { id: clan.id, title: clan.title, icon: clan.icon } : null,
      lineages: lineage ? { id: lineage.id, title: lineage.title, icon: lineage.icon } : null,
      personal: ['characters', 'mortal'].includes(item.kind) ? { id: item.id, title: item.title } : null,
    };
  }
  return entries;
}

function validateShares(input, allowed) {
  if (!Array.isArray(input) || input.length > 40) throw new TerritoryGeometryError('invalid_shares');
  const ids = new Set();
  const result = input.map(item => {
    const { id, basisPoints } = item ?? {};
    if (!allowed.has(id) || ids.has(id) || !Number.isInteger(basisPoints) || basisPoints <= 0) {
      throw new TerritoryGeometryError('invalid_shares');
    }
    ids.add(id);
    return { id, basisPoints };
  });
  if (result.length && result.reduce((sum, item) => sum + item.basisPoints, 0) !== 10000) {
    throw new TerritoryGeometryError('invalid_shares');
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

function validatePolitics(input, forces, locations, previous = {}, districts = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TerritoryGeometryError('invalid_politics');
  const status = input.status ?? 'unknown';
  const risk = input.risk ?? 'unknown';
  if (!statuses.includes(status) || !risks.includes(risk)) throw new TerritoryGeometryError('invalid_politics');
  const prior = new Map((previous.entities ?? []).map(entry => [entry.id, entry]));
  const available = new Map([...prior, ...forces]);
  const shares = validateShares(input.shares ?? [], available);
  if ((status === 'unknown' && shares.length) || (status === 'shared' && shares.length < 2)) {
    throw new TerritoryGeometryError('invalid_shares');
  }
  function links(values, catalog) {
    if (!Array.isArray(values) || values.length > 100 || new Set(values).size !== values.length
        || !values.every(value => catalog.has(value))) throw new TerritoryGeometryError('invalid_reference');
    return values;
  }
  const owner = input.owner || null;
  if (owner && !available.has(owner)) throw new TerritoryGeometryError('invalid_reference');
  const claims = links(input.claims ?? [], available);
  const hidden = links(input.hidden ?? [], available);
  const characters = links(input.characters ?? [], new Map([...available].filter(([, entry]) => entry.kind === 'characters')));
  const entities = [...new Set([owner, ...claims, ...hidden, ...characters, ...shares.map(item => item.id)].filter(Boolean))]
    .map(id => available.get(id));
  const value = input.value ?? null;
  if (value !== null && (!Number.isInteger(value) || value < 1 || value > 5)) throw new TerritoryGeometryError('invalid_weight');
  const locationRefs = new Map([...(previous.locationRefs ?? []).map(entry => [entry.slug, entry]), ...locations]);
  const weights = input.locations ?? [];
  if (!Array.isArray(weights)) throw new TerritoryGeometryError('invalid_reference');
  links(weights.map(item => item?.slug), locationRefs);
  const linked = weights.map(({ slug, weight }) => {
    if (weight != null && (!Number.isInteger(weight) || weight < 1 || weight > 5)) {
      throw new TerritoryGeometryError('invalid_weight');
    }
    return { slug, weight: weight ?? null };
  });
  const districtCatalog = new Map([...(previous.districts ?? []), ...districts].map(entry => [entry.slug, entry]));
  const districtRefs = links(input.districts ?? [], districtCatalog).map(slug => {
    const district = districtCatalog.get(slug);
    return { slug, name: district.name };
  });
  const color = input.color || null;
  if (color !== null && !/^#[0-9a-f]{6}$/i.test(color)) throw new TerritoryGeometryError('invalid_politics');
  return { status, risk, shares, owner, claims, hidden, characters, entities, value, locations: linked,
    districts: districtRefs, color,
    locationRefs: linked.map(item => locationRefs.get(item.slug)),
    description: text(input.description, 3000), notes: text(input.notes, 3000),
    stability: text(input.stability, 120), conflict: text(input.conflict, 300),
  };
}

const vector = domain => domain.politics?.shares ?? [];
const signature = shares => JSON.stringify(shares);
const unknown = [{ id: '@unknown', basisPoints: 10000 }];
const disputed = [{ id: '@disputed', basisPoints: 10000 }];
const unassigned = [{ id: '@unassigned', basisPoints: 10000 }];

function distribute(totals, shares, amount) {
  for (const { id, basisPoints } of shares) totals.set(id, (totals.get(id) ?? 0) + amount * basisPoints / 10000);
}

function summarize(totals, denominator) {
  if (!denominator) return { denominator, rows: [] };
  const rows = [...totals].map(([id, amount]) => {
    const exact = amount / denominator * 10000;
    return { id, amount, rounded: Math.floor(exact), remainder: exact % 1 };
  }).sort((a, b) => b.remainder - a.remainder || a.id.localeCompare(b.id));
  const remaining = Math.max(0, Math.min(rows.length, 10000 - rows.reduce((sum, row) => sum + row.rounded, 0)));
  for (const row of rows.slice(0, remaining)) row.rounded++;
  return { denominator, rows: rows.map(({ id, amount, rounded }) => ({ id, amount, percent: rounded / 100 }))
    .sort((a, b) => b.amount - a.amount || a.id.localeCompare(b.id)) };
}

function modeAnalytics(totals, denominator, references, mode) {
  const projected = new Map();
  for (const [id, amount] of totals) {
    const key = id.startsWith('@') ? id : references.get(id)?.groups?.[mode]?.id ?? '@unknown';
    projected.set(key, (projected.get(key) ?? 0) + amount);
  }
  return summarize(projected, denominator);
}

async function politicalProjection(boundary, domains, locations, markers, decisions = {}, locationWeights = {}) {
  const { cells, membership } = await territoryPartition(boundary, domains, markers);
  const index = new Map(domains.map(domain => [domain.id, domain]));
  const locationIndex = new Map(locations.map(location => [location.slug, location]));
  const refs = new Map();
  const explicit = new Map();
  const details = domains.map(domain => {
    const politics = domain.politics ?? {};
    for (const entity of politics.entities ?? []) refs.set(entity.id, entity);
    for (const linked of politics.locations ?? []) {
      const values = explicit.get(linked.slug) ?? [];
      explicit.set(linked.slug, [...values, { id: domain.id, weight: linked.weight }]);
    }
    const linked = (politics.locations ?? []).map(item => {
      const live = locationIndex.get(item.slug);
      const saved = politics.locationRefs?.find(entry => entry.slug === item.slug);
      return { ...item, title: live?.title ?? saved?.title ?? item.slug, available: Boolean(live) };
    });
    return { ...domain, linked, effectiveRisk: politics.risk ?? 'unknown',
      riskSource: politics.risk && politics.risk !== 'unknown' ? 'explicit' : 'unknown',
      conflict: Boolean(politics.conflict || politics.claims?.length || politics.status === 'disputed') };
  });
  const detailIndex = new Map(details.map(item => [item.id, item]));
  const totals = new Map();
  const contested = [];
  const resolvedLocations = new Map();
  for (const { ids, geometry, area, locations: inside } of cells) {
    if (ids.length > 1) for (const id of ids) detailIndex.get(id).overlap = true;
    const participants = ids.map(id => index.get(id));
    const vectors = participants.map(vector);
    const disagreement = new Set(vectors.map(signature)).size > 1;
    if (!disagreement) {
      distribute(totals, vectors[0]?.length ? vectors[0] : unknown, area);
      continue;
    }
    const id = digest([participants.map(domain => [domain.id, domain.geometryVersion, vector(domain)]), geometry]);
    const allowed = [...new Set(vectors.flatMap(shares => shares.map(item => item.id)))];
    const assigned = decisions[id]?.shares ?? [];
    const allocation = assigned.length ? assigned : disputed;
    for (const slug of inside) {
      const shares = resolvedLocations.get(slug);
      if (!shares) resolvedLocations.set(slug, allocation);
      else if (signature(shares) !== signature(allocation)) resolvedLocations.set(slug, disputed);
    }
    distribute(totals, allocation, area);
    contested.push({ id, domains: ids, geometry, allowed, shares: assigned, area });
    if (!assigned.length) for (const id of ids) detailIndex.get(id).conflict = true;
  }
  const locationTotals = new Map();
  const strategicTotals = new Map();
  let weightTotal = 0;
  let evaluated = 0;
  const assignments = [];
  for (const location of locations) {
    const links = explicit.get(location.slug) ?? [];
    const geometric = membership.get(location.slug) ?? [];
    const candidates = links.length ? links.map(link => link.id) : geometric;
    const chosen = candidates.length === 1 ? candidates[0] : null;
    const weight = Object.hasOwn(locationWeights, location.slug)
      ? locationWeights[location.slug] : (links.length === 1 ? links[0].weight : null);
    const common = candidates.map(id => vector(index.get(id)));
    const shares = chosen ? (vector(index.get(chosen)).length ? vector(index.get(chosen)) : unknown)
      : candidates.length ? (!links.length && resolvedLocations.get(location.slug))
        || (new Set(common.map(signature)).size === 1 ? (common[0].length ? common[0] : unknown) : disputed) : unassigned;
    distribute(locationTotals, shares, 1);
    if (weight) {
      evaluated++;
      weightTotal += weight;
      distribute(strategicTotals, shares, weight);
    }
    for (const id of candidates) {
      const domain = detailIndex.get(id);
      if (!domain.linked.some(item => item.slug === location.slug)) {
        domain.linked.push({ ...location, available: true, weight: id === chosen ? weight : null });
      }
      if ((!domain.politics?.risk || domain.politics.risk === 'unknown')
          && risks.indexOf(location.risk) > risks.indexOf(domain.effectiveRisk)) {
        domain.effectiveRisk = location.risk;
        domain.riskSource = 'locations';
      }
    }
    if (candidates.length || geometric.length || weight) assignments.push({ slug: location.slug, chosen, candidates, geometric, weight });
  }
  const contextual = {
    masquerade: { area: new Map(), locations: new Map(), strategic: new Map() },
    conflicts: { area: new Map(), locations: new Map(), strategic: new Map() },
  };
  const selectContext = ids => {
    const related = ids.map(id => detailIndex.get(id));
    const risk = related.reduce((level, domain) => Math.max(level, risks.indexOf(domain.effectiveRisk)), 0);
    return {
      masquerade: `risk:${risks[risk]}`,
      conflicts: `conflict:${related.length > 1 || related.some(domain => domain.conflict) ? 'disputed' : 'clear'}`,
    };
  };
  function contextWeight(ids, metric, amount) {
    for (const [mode, id] of Object.entries(selectContext(ids))) distribute(contextual[mode][metric], [{ id, basisPoints: 10000 }], amount);
  }
  for (const cell of cells) contextWeight(cell.ids, 'area', cell.area);
  const assignmentIndex = new Map(assignments.map(item => [item.slug, item]));
  for (const location of locations) {
    const association = assignmentIndex.get(location.slug);
    contextWeight(association?.candidates ?? [], 'locations', 1);
    if (association?.weight) contextWeight(association.candidates, 'strategic', association.weight);
  }
  const groups = Object.fromEntries(['factions', 'clans', 'lineages', 'personal'].map(mode => [mode, {
    area: modeAnalytics(totals, boundary?.area ?? 0, refs, mode),
    locations: modeAnalytics(locationTotals, locations.length, refs, mode),
    strategic: modeAnalytics(strategicTotals, weightTotal, refs, mode),
  }]));
  for (const [mode, values] of Object.entries(contextual)) groups[mode] = {
    area: summarize(values.area, boundary?.area ?? 0), locations: summarize(values.locations, locations.length),
    strategic: summarize(values.strategic, weightTotal),
  };
  return {
    domains: details, contested, assignments, entities: [...refs.values()],
    analytics: { area: summarize(totals, boundary?.area ?? 0), locations: summarize(locationTotals, locations.length),
      strategic: summarize(strategicTotals, weightTotal), evaluated, markerCount: markers.length },
    modeAnalytics: groups,
  };
}

module.exports = { statuses, risks, politicalCatalog, validateShares, validatePolitics, politicalProjection };
