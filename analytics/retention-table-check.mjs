import fs from 'node:fs';
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const fail = (m) => { throw new Error(m); };
const start = html.indexOf('var retentionCohorts=');
const end = html.indexOf('ALSO HAPPENING', start);
if (start < 0 || end < 0) fail('retention table block not found');
const block = html.slice(start, end);
for (const s of ['c.date>="2026-12-11"', 'Cohorts start Fri 11 Dec', 'NEW<br>PLAYERS', '<th scope="col">D1</th>', '<th scope="col">D3</th>', '<th scope="col">D5</th>', '<th scope="col">D7</th>', 'retentionCell(c,1)', 'retentionCell(c,3)', 'retentionCell(c,5)', 'retentionCell(c,7)', 'D1/D3/D5/D7 = started again exactly 1/3/5/7 days later; small text shows returned Home']) {
  if (!block.includes(s)) fail('retention table missing: ' + s);
}
for (const s of ['FIRST<br>NORMAL<br>START', 'Partial / reset', 'prior</small>', 'c.priorPlayers', 'c.firstNormalStarts||c.newPlayers)+\'</td>\'']) {
  if (block.includes(s)) fail('retention table must not show: ' + s);
}
console.log('Retention table checks passed: cohorts from 11 Dec, Cohort/New players/D1/D3/D5/D7 only.');
