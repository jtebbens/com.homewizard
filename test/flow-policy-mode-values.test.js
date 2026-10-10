// set_policy_mode dropdown ids must all be valid policy_mode capability enum values; an invalid id makes the
// flow card throw "Invalid enum capability" at run time (user report 10-10-2026: 'aggressive').
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const cap = JSON.parse(fs.readFileSync(path.join(root, '.homeycompose/capabilities/policy_mode.json'), 'utf8'));
const valid = new Set(cap.values.map(v => v.id));

const sources = {
  'drivers/battery-policy/driver.flow.compose.json': j => j.actions,
  'app.json': j => j.flow.actions,
};
const bad = [];
let found = 0;
for (const [file, pick] of Object.entries(sources)) {
  const card = pick(JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))).find(a => a.id === 'set_policy_mode');
  if (!card) continue;
  found++;
  for (const arg of card.args || []) {
    for (const v of arg.values || []) if (!valid.has(v.id)) bad.push(`${file} dropdown id "${v.id}"`);
  }
}
if (found < 1) { console.error('FAIL: set_policy_mode card not found'); process.exit(1); }
if (bad.length) { console.error(`FAIL: ids not in policy_mode enum [${[...valid]}]:\n  ${bad.join('\n  ')}`); process.exit(1); }
console.log(`ok: set_policy_mode dropdown ids all valid policy_mode values (${found} files)`);
