'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { validateGeography } = require('./territory-geometry');
const { writeFileAtomic } = require('./db');
const root = path.join(__dirname, '../data/territory-map');
const catalog = path.join(root, 'packages');
const builtin = {
  id: 'paris-arrondissements', name: 'Paris', aliases: ['Париж'], country: 'FR', region: 'Île-de-France',
  source: 'https://www.data.gouv.fr/datasets/arrondissements-1', license: 'ODbL 1.0',
  attribution: 'Direction de l’Urbanisme — Ville de Paris', hasDistricts: true,
};
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identifier = /^[a-z0-9][a-z0-9-]{0,100}$/;

function limited(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

async function validatePackage(input) {
  const data = input?.metadata;
  if (!data || !identifier.test(data.id ?? '') || data.id === builtin.id || !limited(data.name, 240)
      || !limited(data.country, 40) || !limited(data.region, 240) || !limited(data.externalId, 100)
      || !limited(data.version, 100) || !limited(data.source, 500) || !limited(data.license, 240)
      || !limited(data.attribution, 500) || !/^https:\/\//.test(data.source)
      || !Array.isArray(data.aliases) || data.aliases.length > 20 || !data.aliases.every(alias => limited(alias, 240))) {
    throw new Error('invalid_package_manifest');
  }
  const { collection } = await validateGeography(input.geography);
  if (!collection.features.some(feature => feature.properties.role === 'cityBoundary')) {
    throw new Error('package_boundary_required');
  }
  const checksum = hash(collection);
  if (input.checksum !== undefined && input.checksum !== checksum) throw new Error('package_checksum_mismatch');
  const metadata = Object.fromEntries(['id', 'name', 'aliases', 'country', 'region', 'externalId', 'version', 'source', 'license', 'attribution']
    .map(key => [key, data[key]]));
  if (typeof data.datasetDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.datasetDate)) metadata.datasetDate = data.datasetDate;
  if (typeof data.retrievedAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.retrievedAt)) metadata.retrievedAt = data.retrievedAt;
  metadata.hasDistricts = collection.features.some(feature => feature.properties.role === 'district');
  return { metadata, geography: collection, checksum };
}

async function readPackage(id, directory = catalog) {
  if (id === builtin.id) {
    return { metadata: builtin, geography: JSON.parse(await fs.readFile(path.join(root, 'paris-arrondissements.geojson'), 'utf8')) };
  }
  if (typeof id !== 'string' || !identifier.test(id)) return null;
  const file = path.join(directory, `${id}.json`);
  try {
    const json = JSON.parse(await fs.readFile(file, 'utf8'));
    const pack = await validatePackage(json);
    if (pack.metadata.id === id) return pack;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return null;
}

function normalize(text) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}

async function searchPackages(query, directory = catalog) {
  const files = await fs.readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const needle = normalize(query.trim());
  const result = [builtin];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const data = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
      if (data.metadata.id + '.json' !== file) continue;
      if ([data.metadata.name, ...(data.metadata.aliases ?? [])].some(name => normalize(name).includes(needle))) {
        result.push((await validatePackage(data)).metadata);
      }
    } catch { /* Повреждённый файл не мешает открытию остальных пакетов. */ }
  }
  return result.filter(item => [item.name, ...item.aliases].some(name => normalize(name).includes(needle)));
}

async function installPackage(input, directory = catalog) {
  const pack = await validatePackage(input);
  const existing = await readPackage(pack.metadata.id, directory);
  if (existing && existing.checksum !== pack.checksum) throw new Error('package_version_conflict');
  if (!existing) {
    await fs.mkdir(directory, { recursive: true });
    await writeFileAtomic(path.join(directory, `${pack.metadata.id}.json`), JSON.stringify(pack), 'utf8');
  }
  return (existing ?? pack).metadata;
}

module.exports = { validatePackage, readPackage, searchPackages, installPackage };
