// Flow-card dropdown values must use `title` (or `label`), not `name`: Homey exposes `name` as title:null,
// which breaks consumers that parse the trigger catalogue (forum report, v3.19.9).
const fs = require('fs');
const path = require('path');

const root = process.env.FLOW_TEST_ROOT || path.join(__dirname, '..');
const files = ['app.json'];
const driversDir = path.join(root, 'drivers');
if (fs.existsSync(driversDir)) {
  for (const d of fs.readdirSync(driversDir)) files.push(`drivers/${d}/driver.flow.compose.json`);
}
for (const k of ['triggers', 'conditions', 'actions']) {
  const dir = path.join(root, '.homeycompose/flow', k);
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) files.push(`.homeycompose/flow/${k}/${f}`);
}

const bad = [];
function walk(o, file, p) {
  if (Array.isArray(o)) return o.forEach((x, i) => walk(x, file, `${p}[${i}]`));
  if (!o || typeof o !== 'object') return;
  if (Array.isArray(o.values)) {
    for (const v of o.values) {
      if (v && v.id !== undefined && !v.title && !v.label) bad.push(`${file} ${p} value "${v.id}"`);
    }
  }
  for (const k of Object.keys(o)) walk(o[k], file, `${p}.${k}`);
}
let scanned = 0;
for (const f of files) {
  const full = path.join(root, f);
  if (!fs.existsSync(full)) continue;
  scanned++;
  const json = JSON.parse(fs.readFileSync(full, 'utf8'));
  walk(f === 'app.json' ? json.flow : json, f, '');
}
if (scanned < 2) { console.error('FAIL: scanned too few files', scanned); process.exit(1); }
if (bad.length) { console.error(`FAIL: ${bad.length} dropdown value(s) without title:\n  ${bad.join('\n  ')}`); process.exit(1); }
console.log(`ok: flow dropdown values all have title (${scanned} files)`);
