'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { withFileLock } = require('./mutex');
const { validateGeography, geographyBoundary, validateDomainGeometry, validateBoundaryGeometry, validTerritoryPoint } = require('./territory-geometry');
const { readTerritoryRaster } = require('./territory-raster');

function withTerritoryLock(cityRoot, run) {
  return withFileLock(path.join(cityRoot, 'territory-map', 'commands'), run);
}

async function validateTerritoryArchive(cityRoot) {
  const root = path.join(cityRoot, 'territory-map');
  let state;
  try { state = JSON.parse(await fs.readFile(path.join(root, 'state.json'), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT' && !await fs.stat(root).then(() => true, () => false)) return;
    throw new Error('Неполный манифест карты территорий.');
  }
  if (state.schemaVersion !== 1 || !Array.isArray(state.history) || !Number.isSafeInteger(state.revision)
      || state.revision !== state.history.length
      || state.history.some((entry, index) => entry?.revision !== index + 1)) {
    throw new Error('Несовместимая версия карты территорий.');
  }
  const refs = new Map();
  function add(folder, version, extension, check, expected) {
    if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) throw new Error('Неверная ссылка на файл карты территорий.');
    const file = path.join(root, folder, `${version}.${extension}`);
    if (!refs.has(file)) refs.set(file, { version, check, expected });
    else if (refs.get(file).expected !== expected) throw new Error('Несогласованные метаданные карты территорий.');
  }
  function addShape(folder, reference, coordinateSpace) {
    if (reference.coordinateSpace !== coordinateSpace) throw new Error('Несогласованные координаты карты территорий.');
    add(folder, reference.geometryVersion, coordinateSpace === 'image' ? 'json' : 'geojson', async bytes => {
      const geometry = JSON.parse(bytes);
      if (coordinateSpace === 'image' && geometry?.coordinateSpace === 'image') {
        if (folder === 'domains' && geometry.ring !== undefined && geometry.polygons === undefined) {
          await validateDomainGeometry(geometry.ring, coordinateSpace);
        } else await validateBoundaryGeometry(geometry.polygons, coordinateSpace, folder === 'domains' ? Infinity : undefined);
      } else if (coordinateSpace === 'wgs84' && ['Polygon', 'MultiPolygon'].includes(geometry?.type) && geometry.coordinateSpace === undefined) {
        await validateBoundaryGeometry(geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates,
          coordinateSpace, folder === 'domains' ? Infinity : undefined);
      } else throw new Error('Несовместимая геометрия.');
    });
  }
  for (const revision of [state, ...state.history]) {
    const coordinateSpace = revision.image ? 'image' : revision.geography ? 'wgs84' : null;
    const domains = revision.domains ?? [];
    const markers = revision.markers ?? [];
    if (revision.geography && revision.image || !Array.isArray(domains) || !Array.isArray(markers)
        || !coordinateSpace && (domains.length || markers.length || revision.cityBoundary)) {
      throw new Error('Несовместимые метаданные карты территорий.');
    }
    if (revision.geography) add('geography', revision.geography.version, 'geojson', async bytes => {
      const { collection } = await validateGeography(JSON.parse(bytes));
      await geographyBoundary(collection);
    });
    if (revision.image) {
      const { version, width, height } = revision.image;
      add('images', version, 'png', bytes => {
        const result = readTerritoryRaster(bytes);
        if (result.code || result.width !== width || result.height !== height) throw new Error('Несовместимый растр.');
      }, `${width}:${height}`);
    }
    if (revision.cityBoundary) addShape('boundaries', revision.cityBoundary, coordinateSpace);
    for (const domain of domains) addShape('domains', domain, coordinateSpace);
    if (markers.some(marker => marker?.coordinateSpace !== coordinateSpace || typeof marker.slug !== 'string'
        || !validTerritoryPoint(marker.point, coordinateSpace))) {
      throw new Error('Несовместимый маркер карты территорий.');
    }
  }
  for (const [file, { version, check }] of refs) {
    try {
      const bytes = await fs.readFile(file);
      if (createHash('sha256').update(bytes).digest('hex') !== version) throw new Error();
      await check(bytes);
    } catch { throw new Error(`Отсутствует или повреждён файл карты территорий ${path.basename(file)}.`); }
  }
}

module.exports = { validateTerritoryArchive, withTerritoryLock };
