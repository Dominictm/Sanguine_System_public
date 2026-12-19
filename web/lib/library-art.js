'use strict';

const path = require('path');
const fs = require('fs').promises;
const { randomUUID } = require('node:crypto');
const { ROOT, writeFileAtomic } = require('./db');
const { withFileLock } = require('./mutex');
const { LIB_JSON_DIRS, withLibraryJsonLock } = require('./library-json-lock');
const { POSITIVE_TMPL, NEGATIVE } = require('./library-art-prompt');
const manifest = require('../../tools/library-art-manifest.json');

const libraryRoot = path.join(ROOT, 'system', 'library');
const userRoot = path.join(libraryRoot, '_art');
const stockRoot = path.join(ROOT, 'web', 'public', 'img', 'system', 'library');

const LIB_IMAGE_KINDS = new Set([
  'disciplines', 'psychics', 'clans', 'sects', 'titles', 'merits', 'flaws', 'backgrounds',
  'mortal-government', 'mortal-religious', 'mortal-crime', 'mortal-civic', 'mortal-positions',
  'ghouls', 'revenant-families', 'sabbat-rites', 'vampire-paths',
  'rituals',
  'mage-traditions', 'mage-conventions', 'werewolf-tribes', 'werewolf-auspices', 'werewolf-breeds',
  'fairy-kiths', 'fairy-courts', 'fairy-seemings', 'fairy-houses',
  'fairy-arts', 'fairy-realms',
  'werewolf-gifts', 'werewolf-rites', 'mage-spheres', 'mage-techniques', 'mage-tarot',
  'mage-rotes', 'mage-factions', 'mage-chantries', 'mage-wonders', 'mage-worlds',
]);

const scenes = new Map(manifest.map(entry => [entry.section + ':' + entry.slug, entry]));
for (const { section } of manifest) LIB_IMAGE_KINDS.add(section);

function validKey(section, slug) {
  return LIB_IMAGE_KINDS.has(section) && typeof slug === 'string' && /^[a-z0-9_-]+$/i.test(slug);
}

function url(section, slug) {
  return '/library-img/' + section + '/' + encodeURIComponent(slug) + '.png';
}

async function save(section, slug, buffer) {
  const dir = path.join(userRoot, section);
  await fs.mkdir(dir, { recursive: true });
  const filename = slug + '.png';
  await writeFileAtomic(path.join(dir, filename), buffer);
  return { filename, url: url(section, slug) };
}

async function remove(section, slug) {
  const trash = require('./trash');
  const bin = trash.binDir(trash.KIND.LIB_ART);
  return withFileLock(bin, () => trash.moveToTrash({
    src: path.join(userRoot, section, slug + '.png'),
    kind: trash.KIND.LIB_ART, slug, extra: { dir: section },
    storedName: randomUUID() + '.png',
  }));
}

const sceneLine = /^- \*\*Сюжет изображения:\*\*[ \t]*([^\r\n]*)/m;
const customLine = /^- \*\*Авторское:\*\*[ \t]*да[ \t]*\r?$/mi;

async function readJsonEntry(section, slug) {
  if (!LIB_JSON_DIRS.has(section)) return null;
  const dir = path.join(libraryRoot, section);
  const entries = [];
  const files = await fs.readdir(dir);
  for (const name of files) {
    if (!/^[a-z0-9_-]+\.json$/i.test(name) || name.startsWith('_')) continue;
    const file = path.join(dir, name);
    const list = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!Array.isArray(list)) continue;
    const index = list.findIndex(item => item?.slug === slug);
    if (index >= 0) entries.push({ file, list, index, record: list[index] });
  }
  return entries.length === 1 ? entries[0] : null;
}

async function readRecord(section, slug) {
  const file = path.join(libraryRoot, section, slug + '.md');
  const md = await fs.readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  if (md) return { file, md, scene: md.match(sceneLine)?.[1].trim() || '', custom: customLine.test(md) };
  const json = await readJsonEntry(section, slug);
  if (!json) return { file, md: '', scene: '', custom: false };
  return { file: json.file, md: JSON.stringify(json.record), name: json.record.name,
    scene: typeof json.record.artScene === 'string' ? json.record.artScene : '', custom: json.record.custom === true };

}

function insertScene(md, scene) {
  const line = '- **Сюжет изображения:** ' + scene;
  return sceneLine.test(md)
    ? md.replace(sceneLine, () => line)
    : md.replace(/^(# [^\r\n]+)(\r?\n)/, (_, heading, eol) => heading + eol + line + eol);
}

async function setScene(section, slug, scene, expected) {
  if (LIB_JSON_DIRS.has(section)) return withLibraryJsonLock(section, async () => {
    const json = await readJsonEntry(section, slug);
    if (!json?.record.custom || JSON.stringify(json.record) !== expected) return false;
    json.list[json.index] = { ...json.record, artScene: scene };
    await writeFileAtomic(json.file, JSON.stringify(json.list, null, 2) + '\n', 'utf8');
    return true;
  });
  const file = path.join(libraryRoot, section, slug + '.md');
  return withFileLock(file + '.record-lock', async () => {
    const record = await readRecord(section, slug);
    if (!record.custom || record.md !== expected) return false;
    await writeFileAtomic(file, insertScene(record.md, scene), 'utf8');
    return true;
  });
}

async function writeRecord(file, md) {
  await withFileLock(file + '.record-lock', async () => {
    const previous = await fs.readFile(file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const saved = previous.match(sceneLine);
    await writeFileAtomic(file, saved ? insertScene(md, saved[1].trim()) : md, 'utf8');
  });
}

async function resolve(section, slug) {
  const entry = scenes.get(section + ':' + slug);
  const { md, name, scene: customScene } = await readRecord(section, slug);
  if (!entry && !md) return null;
  const title = md.match(/^# +(.+)$/m)?.[1].trim();
  const englishScene = /[а-яё]/i.test(customScene) ? '' : customScene;
  const scene = entry?.scene || englishScene || (slug.replace(/[_-]+/g, ' ') + ', ' + section.replace(/-/g, ' '));
  return {
    name: title || name || slug,
    positive: POSITIVE_TMPL(scene),
    negative: entry?.negative ? NEGATIVE + ', ' + entry.negative : NEGATIVE,
  };
}

module.exports = { userRoot, stockRoot, LIB_IMAGE_KINDS, validKey, url, save, remove, readRecord, setScene, writeRecord, resolve };
