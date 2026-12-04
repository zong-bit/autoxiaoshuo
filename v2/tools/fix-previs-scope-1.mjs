import fs from 'node:fs/promises';
const p = 'lib/previsSpace.js';
let txt = await fs.readFile(p, 'utf8');
const needle = 'String(lOut?.data?.text || "")';
const cnt = txt.split(needle).length - 1;
if (cnt !== 1) { console.log('ABORT count=' + cnt); process.exit(1); }
const ts = new Date().toISOString().replace(/[:.]/g, '-');
await fs.mkdir('backups/' + ts + '/lib', { recursive: true });
await fs.copyFile(p, 'backups/' + ts + '/lib/previsSpace.js');
console.log('backup at backups/' + ts + '/lib/previsSpace.js');
txt = txt.replace(needle, 'String("")');
await fs.writeFile(p, txt);
console.log('OK replaced 1 occurrence');
