#!/usr/bin/env node
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const excluded = JSON.parse(fs.readFileSync(path.join(__dirname, 'release-exclude.json'), 'utf8'));
const required = [
  'README.md', 'cities/README.md', 'docs/guide.md',
  'start.bat', 'stop.bat', 'update.bat',
  'web/package.json', 'web/package-lock.json', 'web/server.js', 'web/wrapper.js',
];

const index = new Map();
for (const entry of git('ls-files', '--stage', '-z').split('\0').filter(Boolean)) {
  const tab = entry.indexOf('\t');
  const [mode, object, stage] = entry.slice(0, tab).split(' ');
  if (stage !== '0') throw new Error('В индексе релиза есть неразрешённые конфликты.');
  index.set(entry.slice(tab + 1), { mode, object });
}

const errors = [];
for (const file of required) {
  if (!['100644', '100755'].includes(index.get(file)?.mode)) {
    errors.push(`Отсутствует обязательный файл: ${file}`);
  }
}

for (const [file, { object }] of index) {
  const forbidden = excluded.some(dir => file === dir || file.startsWith(dir + '/')) ||
    (file.startsWith('cities/') && file !== 'cities/README.md') ||
    /^(web\/(\.env($|\.)|\.gemini-vertex-key\.json$|\.backups(\/|$))|graphify-out(\/|$)|system\/library\/_art(\/|$))/.test(file) ||
    /^system\/library\/[^/]+\/_deleted(\/|$)/.test(file);
  if (forbidden) {
    errors.push(`Запрещённый путь в релизе: ${file}`);
  } else if (/^system\/library\/[^/]+\/_deleted\.json$/.test(file) &&
      git('cat-file', 'blob', object).trim() !== '[]') {
    errors.push(`Корзина Библиотеки не пуста: ${file}`);
  }
}

if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`[verify_public_release] Проверено файлов в индексе: ${index.size}`);
}
