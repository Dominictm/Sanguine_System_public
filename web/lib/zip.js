'use strict';
// Zero-dependency ZIP writer/reader — writer is store-only (no compression); the reader
// also inflates deflate entries (extractZipToDir). Used by the character export/import
// and backup archives; readZip also lets tests round-trip without a system unzip tool
// or an external npm package.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf, previous = 0) {
  let crc = previous ^ 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function _dosDateTime(date) {
  const time = ((date.getHours() & 0x1F) << 11) | ((date.getMinutes() & 0x3F) << 5) | ((date.getSeconds() >> 1) & 0x1F);
  const day  = (((date.getFullYear() - 1980) & 0x7F) << 9) | (((date.getMonth() + 1) & 0xF) << 5) | (date.getDate() & 0x1F);
  return { time, day };
}

function createZip(files) {
  const { time: dosTime, day: dosDate } = _dosDateTime(new Date());
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf-8');
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf-8');
    const crc = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const centralDirOffset = offset;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

// Read and verify each member before the caller starts importing files.
function readZip(buf, limits) {
  const validation = validateZipBeforeExtract(buf, limits);
  if (!validation.ok) throw Object.assign(new Error(validation.error), { status: validation.status || 400 });
  return validation.files.map(file => {
    const pos = file.localHeaderOffset;
    if (buf.readUInt32LE(pos) !== 0x04034b50 || buf.readUInt16LE(pos + 8) !== file.method)
      throw new Error('Повреждённый заголовок: ' + file.name);
    const start = pos + 30 + buf.readUInt16LE(pos + 26) + buf.readUInt16LE(pos + 28);
    if (start + file.compressedSize > buf.length) throw new Error('Обрезанный файл: ' + file.name);
    const raw = buf.subarray(start, start + file.compressedSize);
    let data;
    if (file.method === 0) data = raw;
    else if (file.method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, file.uncompressedSize) });
    else throw new Error('Неподдерживаемое сжатие: ' + file.name);
    if (data.length !== file.uncompressedSize || (zlib.crc32 || crc32)(data) !== file.crc)
      throw new Error('Ошибка проверки целостности: ' + file.name);
    return { name: file.name, data };
  });
}

/**
 * Parse ZIP central directory WITHOUT extracting files.
 * Returns array of { name, compressedSize, localHeaderOffset }.
 * Throws on invalid ZIP structure.
 * Used for pre-validation before extraction (zip-slip protection, size limits).
 */
function parseCentralDirectory(buf) {
  // Find EOCD (End of Central Directory) - last 22 bytes minimum
  const eocdSig = 0x06054b50;
  let eocdOffset = -1;
  // Search from end backwards (max 64KB comment)
  const searchStart = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === eocdSig) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error('EOCD not found — не ZIP или повреждён');

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);

  if (centralDirOffset + centralDirSize !== eocdOffset) {
    throw new Error('Central directory offset/size mismatch');
  }

  return parseDirectoryEntries(buf.subarray(centralDirOffset, eocdOffset), entryCount);
}

function parseDirectoryEntries(buf, entryCount) {
  const files = [];
  let ptr = 0;
  for (let i = 0; i < entryCount; i++) {
    if (ptr + 46 > buf.length) throw new Error('Central directory truncated');
    if (buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('Central directory record повреждён');
    }
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);

    if (ptr + 46 + nameLen + extraLen + commentLen > buf.length) {
      throw new Error('Central directory entry out of bounds');
    }
    const name = buf.toString('utf-8', ptr + 46, ptr + 46 + nameLen);

    // Security: check for path traversal in archive entry names
    const normalized = path.normalize(name).replace(/\\/g, '/');
    if (normalized.startsWith('../') || normalized.startsWith('..\\') || path.isAbsolute(normalized)) {
      throw new Error(`Path traversal in archive entry: ${name}`);
    }
    // Reject absolute paths and drive letters (Windows)
    if (/^[a-zA-Z]:[\\/]/.test(name) || name.startsWith('/') || name.startsWith('\\')) {
      throw new Error(`Absolute path in archive entry: ${name}`);
    }

    files.push({ name, method: buf.readUInt16LE(ptr + 10), crc: buf.readUInt32LE(ptr + 16), compressedSize: compSize, uncompressedSize: uncompSize, localHeaderOffset: localOffset });

    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

/**
 * Validate ZIP archive before extraction.
 * Checks: path traversal, total uncompressed size limit, entry count limit.
 * Returns { ok: true, files: [...] } or { ok: false, error: '...' }
 */
function validateZipBeforeExtract(buf, { maxTotalUncompressed = 300 * 1024 * 1024, maxEntries = 10000 } = {}) {
  try {
    const files = parseCentralDirectory(buf);
    if (files.length > maxEntries) {
      return { ok: false, status: 413, error: `Слишком много файлов в архиве (${files.length} > ${maxEntries})` };
    }
    let totalUncompressed = 0;
    for (const f of files) {
      totalUncompressed += f.uncompressedSize;
      if (totalUncompressed > maxTotalUncompressed) {
        return { ok: false, status: 413, error: `Архив слишком большой при распаковке (${Math.round(totalUncompressed / 1024 / 1024)} МБ > ${maxTotalUncompressed / 1024 / 1024} МБ)` };
      }
    }
    return { ok: true, files };
  } catch (e) {
    return { ok: false, error: 'Не удалось разобрать архив: ' + e.message };
  }
}

const path = require('path');
const fs = require('fs');
const zlib = require('zlib');

// Большие записи (бинарники llama.cpp в сотни МБ) распаковываем потоком, маленькие —
// синхронно: sync-вариант держит в памяти и сжатый, и распакованный буфер сразу.
const _SYNC_INFLATE_MAX = 8 * 1024 * 1024;

async function _inflateEntry(raw, target) {
  if (raw.length <= _SYNC_INFLATE_MAX) return fs.promises.writeFile(target, zlib.inflateRawSync(raw));
  await new Promise((resolve, reject) => {
    const src = zlib.createInflateRaw();
    const out = fs.createWriteStream(target);
    src.on('error', reject);
    out.on('error', reject);
    out.on('finish', resolve);
    src.pipe(out);
    src.end(raw);
  });
}

/**
 * Распаковать ZIP-буфер в папку чистым Node'ом (fs + zlib), без shell-инструментов.
 * Заменяет PowerShell Expand-Archive: на части Windows-образов его cmdlet падает с
 * «Cannot find an overload for "ExtractToDirectory" and the argument count: "3"»
 * (нет 3-аргументной перегрузки в .NET Framework) и любое восстановление бэкапа
 * умирает — см. падения CI на тестах /api/backup/restore/inspect.
 *
 * Предполагается, что архив уже прошёл validateZipBeforeExtract (zip-slip, лимиты);
 * containment-проверка продублирована здесь — последний рубеж, а не замена
 * предвалидации. Ошибки бросаются как исключения: вызывающий сам решает,
 * 400 это или INSTALL_EXTRACT.
 */
async function extractZipToDir(buf, destDir) {
  const files = parseCentralDirectory(buf);   // кидает на обрыв/zip-slip структуры
  await fs.promises.mkdir(destDir, { recursive: true });
  for (const f of files) {
    // '\' в именах — разделитель в zip, сделанных на Windows (Compress-Archive);
    // на POSIX его иначе пришлось бы трактовать как литерал в имени файла.
    const name = f.name.replace(/\\/g, '/');
    const target = path.join(destDir, name);
    const rel = path.relative(destDir, target);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw new Error(`Запись архива вне папки назначения: ${f.name}`);
    }
    if (name.endsWith('/')) {
      await fs.promises.mkdir(target, { recursive: true });
      continue;
    }
    if (buf.readUInt32LE(f.localHeaderOffset) !== 0x04034b50) throw new Error(`Повреждённая локальная запись: ${f.name}`);
    const method = buf.readUInt16LE(f.localHeaderOffset + 8);      // 0 — store, 8 — deflate
    const nameLen = buf.readUInt16LE(f.localHeaderOffset + 26);
    const extraLen = buf.readUInt16LE(f.localHeaderOffset + 28);
    const start = f.localHeaderOffset + 30 + nameLen + extraLen;
    if (start + f.compressedSize > buf.length) throw new Error(`Обрезанный файл в архиве: ${f.name}`);
    const raw = buf.subarray(start, start + f.compressedSize);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    if (method === 0) await fs.promises.writeFile(target, raw);
    else if (method === 8) await _inflateEntry(raw, target);
    else throw new Error(`Неподдерживаемый метод сжатия (${method}): ${f.name}`);
  }
}

async function readRange(handle, position, length) {
  const data = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(data, offset, length - offset, position + offset);
    if (!bytesRead) throw new Error('Обрезанный ZIP');
    offset += bytesRead;
  }
  return data;
}

// Only the directory and the current stream chunks are held in memory.
async function extractBackupFile(filename, destDir, { maxEntries, maxTotalUncompressed }) {
  const { pipeline } = require('node:stream/promises');
  const { Readable, Transform } = require('node:stream');
  const handle = await fs.promises.open(filename, 'r');
  try {
    const { size } = await handle.stat();
    const tailSize = Math.min(size, 65557);
    const tail = await readRange(handle, size - tailSize, tailSize);
    let end = tail.length - 22;
    while (end >= 0 && (tail.readUInt32LE(end) !== 0x06054b50 ||
        end + 22 + tail.readUInt16LE(end + 20) !== tail.length)) end--;
    if (end < 0) throw new Error('EOCD not found — не ZIP или повреждён');
    const count = tail.readUInt16LE(end + 10);
    const length = tail.readUInt32LE(end + 12);
    const position = tail.readUInt32LE(end + 16);
    if (position + length !== size - tailSize + end || length > 64 * 1024 * 1024)
      throw new Error('Некорректный или слишком большой каталог ZIP');
    if (count > maxEntries) throw new Error('Слишком много файлов в архиве');
    const files = parseDirectoryEntries(await readRange(handle, position, length), count);
    if (files.reduce((sum, file) => sum + file.uncompressedSize, 0) > maxTotalUncompressed)
      throw new Error('Архив слишком большой при распаковке');

    for (const file of files) {
      const name = file.name.replace(/\\/g, '/');
      const target = path.resolve(destDir, name);
      const relative = path.relative(destDir, target);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
        throw new Error('Недопустимый путь в архиве: ' + name);
      if (name.endsWith('/')) {
        await fs.promises.mkdir(target, { recursive: true });
        continue;
      }
      const header = await readRange(handle, file.localHeaderOffset, 30);
      const start = file.localHeaderOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      if (header.readUInt32LE(0) !== 0x04034b50 || start + file.compressedSize > position ||
          header.readUInt16LE(8) !== file.method || ![0, 8].includes(file.method))
        throw new Error('Повреждённая или неподдерживаемая запись: ' + name);
      let bytes = 0;
      let checksum = 0;
      const check = new Transform({
        transform(chunk, encoding, done) {
          bytes += chunk.length;
          if (bytes > file.uncompressedSize) return done(new Error('Превышен размер файла: ' + name));
          checksum = (zlib.crc32 || crc32)(chunk, checksum);
          done(null, chunk);
        },
      });
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const source = file.compressedSize
        ? fs.createReadStream(filename, { start, end: start + file.compressedSize - 1 })
        : Readable.from([]);
      const streams = [source];
      if (file.method === 8) streams.push(zlib.createInflateRaw());
      await pipeline(...streams, check, fs.createWriteStream(target, { flags: 'wx' }));
      if (bytes !== file.uncompressedSize || checksum !== file.crc)
        throw new Error('Ошибка проверки целостности файла: ' + name);
    }
  } finally {
    await handle.close();
  }
}

module.exports = { createZip, readZip, parseCentralDirectory, validateZipBeforeExtract, extractZipToDir, extractBackupFile };
