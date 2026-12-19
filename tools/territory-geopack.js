'use strict';

const fs = require('node:fs/promises');
const { validatePackage, installPackage } = require('../web/lib/territory-packages');

const api = 'https://geo.api.gouv.fr';
const source = 'https://www.data.gouv.fr/datasets/contours-administratifs';
const fields = 'code,nom,departement,region';
// Codes of municipal arrondissements in the Insee COG.
const municipalDistricts = { '75056': [75101, 20], '69123': [69381, 9], '13055': [13201, 16] };

async function request(pathname, params, fetcher = fetch) {
  const url = new URL(pathname, api);
  url.search = new URLSearchParams(params);
  const response = await fetcher(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) throw new Error(`API Geo returned HTTP ${response.status}`);
  return response.json();
}

async function candidates(name, fetcher) {
  if (!name?.trim()) throw new Error('Enter a commune name.');
  const rows = await request('/communes', { nom: name, fields, limit: 25 }, fetcher);
  if (!Array.isArray(rows)) throw new Error('Invalid response from API Geo.');
  return rows.map(row => ({
    code: row.code, name: row.nom, country: 'FR', region: row.region?.nom ?? '',
    department: row.departement?.nom ?? '',
  }));
}

async function prepare(code, fetcher) {
  if (!/^(?:\d{5}|2[abAB]\d{3})$/.test(code ?? '')) throw new Error('Select an INSEE code from the search results.');
  const requested = code.toUpperCase();
  const contour = async key => {
    const item = await request(`/communes/${key}`, { fields, format: 'geojson', geometry: 'contour' }, fetcher);
    if (item.type !== 'Feature' || item.properties?.code !== key) throw new Error('API Geo returned a different commune.');
    return item;
  };
  const feature = await contour(requested);
  const retrievedAt = new Date().toISOString().slice(0, 10);
  const name = feature.properties.nom;
  const [first, count] = municipalDistricts[requested] ?? [0, 0];
  const districts = [];
  for (let offset = 0; offset < count; offset += 5) {
    const group = await Promise.allSettled(Array.from({ length: Math.min(5, count - offset) }, async (_, index) => {
      const number = offset + index + 1;
      const item = await contour(String(first + number - 1));
      return { type: 'Feature', id: `district_${String(number).padStart(2, '0')}`,
        properties: { name: item.properties.nom, role: 'district' }, geometry: item.geometry };
    }));
    districts.push(...group.filter(item => item.status === 'fulfilled').map(item => item.value));
  }
  return validatePackage({
    metadata: {
      id: `fr-${requested.toLowerCase()}-${retrievedAt}`, name, aliases: [], country: 'FR',
      region: feature.properties.region?.nom ?? feature.properties.departement?.nom ?? 'France',
      externalId: requested, version: retrievedAt, source, license: 'ODbL 1.0',
      attribution: 'data.gouv.fr — Contours administratifs, IGN / OpenStreetMap', retrievedAt,
    },
    geography: { type: 'FeatureCollection', features: [{
      type: 'Feature', id: requested, properties: { name, role: 'cityBoundary' }, geometry: feature.geometry,
    }, ...districts] },
  });
}

async function main([mode, arg, output]) {
  if (mode === 'search') console.table(await candidates(arg));
  else if (mode === 'fetch' && output) {
    const pack = await prepare(arg);
    await fs.writeFile(output, JSON.stringify(pack), { flag: 'wx' });
    console.log(pack.metadata.id);
  } else if (mode === 'install' && arg) {
    console.log((await installPackage(JSON.parse(await fs.readFile(arg, 'utf8')))).id);
  } else {
    throw new Error('Usage: territory-geopack.js search "city" | fetch INSEE output.json | install package.json');
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { candidates, prepare };
