'use strict';

const { PNG } = require('pngjs');
const { validateImageUpload } = require('./http');

const MAX_BYTES = 3 * 1024 * 1024;
const MAX_SIDE = 4096;
const MAX_PIXELS = 4_194_304;

function normalizeTerritoryRaster(base64) {
  if (typeof base64 !== 'string' || !base64 || base64.length > Math.ceil(MAX_BYTES / 3) * 4
      || base64.length % 4 !== 0) {
    return { code: 'invalid_image' };
  }
  if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(base64)) return { code: 'invalid_image' };
  const image = validateImageUpload(base64, 'png');
  if (!image.ok || image.buffer.length > MAX_BYTES) return { code: 'invalid_image' };
  const decoded = readTerritoryRaster(image.buffer);
  if (decoded.code) return decoded;
  const { width, height, data } = decoded;
  // Encode pixels only. Uploaded metadata and ancillary chunks never reach storage.
  return { width, height, buffer: PNG.sync.write({ width, height, data }) };
}

function readTerritoryRaster(buffer) {
  // The browser sends a normalized, non-interlaced 8-bit PNG. pngjs applies
  // its decompression bound only on non-interlaced images.
  if (buffer.length < 33 || buffer.readUInt32BE(8) !== 13 || buffer.toString('ascii', 12, 16) !== 'IHDR'
      || buffer[24] !== 8 || buffer[28] !== 0) {
    return { code: 'invalid_image' };
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
    return { code: 'image_dimensions' };
  }
  try {
    const png = PNG.sync.read(buffer, { checkCRC: true });
    if (png.width !== width || png.height !== height) return { code: 'invalid_image' };
    return { width, height, data: png.data };
  } catch {
    return { code: 'invalid_image' };
  }
}

module.exports = { normalizeTerritoryRaster, readTerritoryRaster, MAX_BYTES, MAX_SIDE, MAX_PIXELS };
