// Screenshots + timings of the renderer. Usage: node tools/render-demo.mjs <outDir> [day] [sizes] [only,...]
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const root = new URL('..', import.meta.url).pathname;
const [out = 'shots', day = '1', sizes = 'portrait,landscape,desktop', only = ''] = process.argv.slice(2);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const srv = createServer(async (q, s) => {
  try { const p = normalize(decodeURIComponent(q.url.split(/[?#]/)[0])); const b = await readFile(join(root, p)); s.writeHead(200, { 'content-type': MIME[extname(p)] || 'application/octet-stream' }); s.end(b); }
  catch { s.writeHead(404); s.end(); }
}).listen(0);
await new Promise((r) => srv.on('listening', r));
const url = `http://127.0.0.1:${srv.address().port}/tools/render-demo.html#day-${day}`;
const VP = { portrait: [390, 844], landscape: [844, 390], desktop: [1440, 900] };
const want = (n) => !only || only.split(',').includes(n);
await mkdir(out, { recursive: true });
const br = await chromium.launch();
const errs = [];
async function open(size, dsf = 1) {
  const pg = await br.newPage({ viewport: { width: VP[size][0], height: VP[size][1] }, deviceScaleFactor: dsf });
  pg.on('pageerror', (e) => errs.push(e.stack)); pg.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
  await pg.goto(url); await pg.waitForFunction('window.demoReady');
  await pg.evaluate(() => document.body.classList.add('shot'));
  return pg;
}
const S = {
  straight: () => { demo.set({ mode: 'race', headStart: 36 }); return demo.runUntil((c, g, t) => t > 300 && c.speed > 42 && !c.drifting && Math.abs(c.slip) < 0.03); },
  tier0: () => { demo.set({ mode: 'race', headStart: 60 }); return demo.runUntil((c) => c.drifting && c.chargeTier === 0 && c.charge > 0.15); },
  tier1: () => { demo.set({ mode: 'race', headStart: 60 }); return demo.runUntil((c) => c.chargeTier === 1 && c.charge > 0.42); },
  tier2: () => { demo.set({ mode: 'race', headStart: 60 }); return demo.runUntil((c) => c.chargeTier === 2); },
  tier3: () => { // bots rarely hold it this long: paint the top tier on a long drift
    demo.set({ mode: 'race', headStart: 60 }); demo.forceTier = 3; const r = demo.runUntil((c) => c.drifting && c.charge > 0.38); demo.forceTier = 0; return r; },
  boost: () => { demo.set({ mode: 'race', headStart: 60, override: null }); let n = 0; return demo.runUntil((c) => (c.boost > 0 && !c.drifting ? ++n : (n = 0)) > 14); },
  pad: () => { demo.set({ mode: 'race', headStart: 30, override: null }); const p = demo.track.pads[0]; return demo.runUntil((c) => c.idx > p.idx - 22 && c.idx < p.idx); },
  gate: () => { demo.set({ mode: 'race', headStart: 30, override: null }); let n = 0; return demo.runUntil((c) => c.cp === 1 && ++n > 3); },
  near: () => { demo.set({ mode: 'race', headStart: 14, override: null }); return demo.runUntil((c, g, t) => t > 700); },
  offscreen: () => { demo.set({ mode: 'race', headStart: 420, override: null }); return demo.runUntil((c, g, t) => t > 700); },
  behind: () => { demo.set({ mode: 'race', headStart: 0, ghost: demo.bots.length - 1 }); return demo.runUntil((c, g, t) => t > 1700); },
  wreck: () => { demo.R.setDecals(demo.fakeCrashes(600)); demo.set({ mode: 'race', headStart: 60, ghost: 1, override: (c, t, i) => (t > 900 ? 0 : i) }); let n = 0; return demo.runUntil((c) => c.wrecked && ++n > 5); },
  wreck2: () => { demo.advance(40); return 0; },
  hot: () => { demo.R.setDecals(demo.fakeCrashes(600)); demo.set({ mode: 'race', headStart: 40, override: null }); const h = demo.R.hotspots[0]; return demo.runUntil((c) => (c.x - h.x) ** 2 + (c.y - h.y) ** 2 < 35 ** 2); },
  start: () => { demo.set({ mode: 'race', headStart: 0, override: null }); demo.advance(1); return 0; },
  north: () => { demo.set({ mode: 'race', cameraMode: 'north', headStart: 40 }); const r = demo.runUntil((c, g, t) => t > 800); return r; },
  overview: () => { demo.R.setDecals(demo.fakeCrashes(600)); demo.set({ mode: 'overview', cameraMode: 'chase', paths: true, headStart: 0 }); demo.advance(3); return 0; },
  overviewclean: () => { demo.R.setDecals([]); demo.set({ mode: 'overview', paths: true }); demo.advance(3); return 0; },
  attract: () => { demo.R.setDecals(demo.fakeCrashes(150)); demo.set({ mode: 'attract' }); demo.advance(420); return 0; },
};
for (const size of sizes.split(',')) {
  const pg = await open(size);
  for (const [n, f] of Object.entries(S)) {
    if (!want(n)) continue;
    const r = await pg.evaluate(f);
    if (r < 0) console.log(size, n, 'condition never met');
    await pg.screenshot({ path: join(out, `d${day}-${size}-${n}.png`) });
  }
  await pg.close();
}
if (only.includes('bench')) for (const size of ['portrait', 'desktop']) {
  const pg = await open(size, 2);
  const r = await pg.evaluate(() => {
    demo.R.setQuality('high'); // lock: no auto-downgrade while measuring
    demo.R.setDecals(demo.fakeCrashes(1500)); const o = { prebake: demo.R.prebake() };
    demo.set({ mode: 'race', headStart: 20 }); demo.advance(60); o.race = demo.bench(500);
    demo.set({ mode: 'attract' }); demo.advance(30); o.attract = demo.bench(200);
    demo.set({ mode: 'overview', paths: true }); demo.advance(3); o.overview = demo.bench(100);
    return o;
  });
  console.log('bench', size, '@2x', JSON.stringify(r, (k, v) => (typeof v === 'number' ? +v.toFixed(2) : v)));
  await pg.close();
}
await br.close(); srv.close();
if (errs.length) { console.log('ERRORS', [...new Set(errs)].join('\n')); process.exitCode = 1; }
