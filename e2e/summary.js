// Prints one line per test from the JSON report: e2e/summary.js [results.json]
const path = require('path');
const file = process.argv[2] || path.join(__dirname, 'test-results', 'results.json');
const r = require(path.resolve(file));
const strip = s => String(s || '').replace(/\x1b\[[0-9;]*m/g, '');
const out = [];
const walk = (s, file) => {
  for (const x of s.suites || []) walk(x, x.file || file);
  for (const sp of s.specs || []) for (const t of sp.tests) {
    const res = t.results[t.results.length - 1] || {};
    const err = strip(res.error && res.error.message).split('\n').filter(Boolean).slice(0, 3).join(' / ').slice(0, 300);
    const notes = (t.annotations || []).map(a => `${a.type}=${a.description}`).join('; ').slice(0, 300);
    out.push(`${(res.status || 'skipped').toUpperCase().padEnd(8)} ${path.basename(file || '')} › ${sp.title}${err ? `\n         ↳ ${err}` : ''}${notes ? `\n         ↳ ${notes}` : ''}`);
  }
};
walk(r);
console.log(out.join('\n'));
const st = r.stats || {};
console.log(`\npassed ${st.expected || 0}, failed ${st.unexpected || 0}, skipped ${st.skipped || 0}, flaky ${st.flaky || 0}`);
