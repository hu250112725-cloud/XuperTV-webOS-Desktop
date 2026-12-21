// Performance budget for the built frontend (run after `npm run build`).
// Fails when the startup bundle grows past its budget, so regressions show up in review
// instead of as a slower app launch. hls.js is lazy-loaded and has its own, larger budget.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const dist = new URL('../dist/', import.meta.url);
const KB = 1024;
const budgets = [
  { name: 'JS de arranque', test: (f) => f.endsWith('.js') && !/hls/i.test(f), gzip: 140 * KB },
  { name: 'hls.js (carga diferida)', test: (f) => f.endsWith('.js') && /hls/i.test(f), gzip: 200 * KB },
  { name: 'CSS', test: (f) => f.endsWith('.css'), gzip: 40 * KB },
];

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

let all;
try {
  all = files(dist.pathname.replace(/^\/([A-Za-z]:)/, '$1'));
} catch {
  console.error('No existe dist/. Ejecuta antes: npm run build');
  process.exit(2);
}

let failed = false;
for (const b of budgets) {
  const matched = all.filter((f) => b.test(f));
  const raw = matched.reduce((n, f) => n + statSync(f).size, 0);
  const gz = matched.reduce((n, f) => n + gzipSync(readFileSync(f)).length, 0);
  const ok = gz <= b.gzip;
  failed ||= !ok;
  console.log(`${ok ? 'OK  ' : 'FALLA'} ${b.name}: ${(gz / KB).toFixed(1)} KB gzip (${(raw / KB).toFixed(1)} KB) / límite ${(b.gzip / KB).toFixed(0)} KB · ${matched.length} archivo(s)`);
}
process.exit(failed ? 1 : 0);
