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
const br = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', ...(process.env.NOGL ? ['--disable-gpu', '--disable-3d-apis'] : [])] });
const errs = [];
async function open(size, dsf = 1) {
  const pg = await br.newPage({ viewport: { width: VP[size][0], height: VP[size][1] }, deviceScaleFactor: dsf });
  pg.on('pageerror', (e) => errs.push(e.stack)); pg.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
  pg.setDefaultTimeout(180000); await pg.goto(url); await pg.waitForFunction('window.demoReady');
  await pg.evaluate(() => document.body.classList.add('shot'));
  return pg;
}
const S = {
  start: () => { demo.set({ mode: 'race', cameraMode: 'chase', headStart: 0, player: 1, ghost: 3, override: null }); demo.redraw(); demo.redraw(); return 0; },
  straight: () => { demo.set({ mode: 'race', cameraMode: 'chase', headStart: 24, player: 1, ghost: 0 }); let best = 0, at = 0; demo.runUntil((c, g, t) => { if (c.speed > best && t < 4000) { best = c.speed; at = t; } return false; }, 3300); demo.set({}); return demo.runUntil((c, g, t) => t >= at - 20); },
  brake: () => { demo.set({ mode: 'race', cameraMode: 'chase', headStart: 24, player: 1, ghost: 0 }); let n = 0; return demo.runUntil((c) => (c.braking && c.speed > 45 ? ++n : (n = 0)) > 14); },
  kerb: () => { demo.set({ mode: 'race', cameraMode: 'chase', headStart: 50, player: 1, ghost: 0 }); let n = 0; return demo.runUntil((c, g, t) => t > 500 && (c.surface === 2 && Math.abs(c.steer) > 0.3 ? ++n : 0) > 3); },
  near: () => { demo.set({ mode: 'race', cameraMode: 'chase', headStart: 22, player: 1, ghost: 1 }); return demo.runUntil((c, g, t) => t > 900); },
  corner: () => { demo.set({ mode: 'race', cameraMode: 'chase', headStart: 30, player: 1, ghost: 1 }); let n = 0; return demo.runUntil((c, g, t) => t > 300 && (Math.abs(c.steer) > 0.6 && c.speed < 45 ? ++n : 0) > 12); },
  offscreen: () => { demo.set({ mode: 'race', cameraMode: 'chase', headStart: 480, player: 1, ghost: 0 }); return demo.runUntil((c, g, t) => t > 1000); },
  behind: () => { demo.set({ mode: 'race', cameraMode: 'chase', headStart: 0, player: 1, ghost: demo.bots.length - 1 }); return demo.runUntil((c, g, t) => t > 1500); },
  runoff: () => { demo.set({ mode: 'race', cameraMode: 'chase', headStart: 30, override: (c, t, i) => (t > 700 ? i & 3 : i) }); let n = 0; return demo.runUntil((c) => (c.surface === 1 && c.speed > 15 ? ++n : 0) > 14); },
  wreck: () => { // real wrecks need a fast square hit, which bots avoid: stage one at the first wall contact zone
    demo.warm = 60; demo.R.setDecals(demo.fakeCrashes(600)); demo.set({ mode: 'race', cameraMode: 'chase', headStart: 60, override: (c, t, i) => { if (t > 700 && c.speed > 30 && c.surface === 1 && !c.wrecked) { c.wrecked = true; c.wreckTick = t; c.events.push({ t: 'wreck', x: c.x, y: c.y, h: c.heading, sp: c.speed }); } return t > 450 ? 0 : i; } });
    let n = 0; const r = demo.runUntil((c) => c.wrecked && ++n > 9); demo.warm = 40; return r; },
  hot: () => { demo.R.setDecals(demo.fakeCrashes(600)); demo.set({ mode: 'race', cameraMode: 'chase', headStart: 40, override: null }); const h = demo.R.hotspots[0]; return demo.runUntil((c) => (c.x - h.x) ** 2 + (c.y - h.y) ** 2 < 45 ** 2); },
  cockpit: () => { demo.set({ mode: 'race', cameraMode: 'cockpit', headStart: 40, player: 1, ghost: 1, override: null }); let n = 0; return demo.runUntil((c, g, t) => t > 420 && (Math.abs(c.steer) > 0.4 ? ++n : 0) > 6); },
  top: () => { demo.set({ mode: 'race', cameraMode: 'top', headStart: 40 }); return demo.runUntil((c, g, t) => t > 800); },
  overview: () => { demo.R.setDecals(demo.fakeCrashes(600)); demo.set({ mode: 'overview', cameraMode: 'chase', paths: true, headStart: 0 }); demo.advance(2); return 0; },
  overviewclean: () => { demo.R.setDecals([]); demo.set({ mode: 'overview', paths: true }); demo.advance(2); return 0; },
  attract: () => { demo.R.setDecals(demo.fakeCrashes(150)); demo.set({ mode: 'attract' }); demo.advance(100); return 0; },
  attract2: () => { demo.advance(110); return 0; },
  attract3: () => { demo.advance(150); return 0; },
};
for (const size of sizes.split(',')) {
  const pg = await open(size);
  for (const [n, f] of Object.entries(S)) {
    if (!want(n)) continue;
    const r = await pg.evaluate(f).catch((e) => (errs.push(n + ': ' + e.message), -1));
    console.log(size, n, r < 0 ? 'condition never met' : `tick ${r}`, JSON.stringify(await pg.evaluate(() => ({ v: Math.round(demo.car.speed), ...demo.R.stats, look: demo.R.lookName }))));
    await pg.screenshot({ path: join(out, `d${day}-${size}-${n}.png`) });
  }
  await pg.close();
}
if (only.includes('bench')) for (const size of ['portrait', 'desktop']) {
  const pg = await open(size, 2);
  const r = await pg.evaluate(() => {
    demo.R.setQuality('high'); // lock: no auto-downgrade while measuring
    demo.R.setDecals(demo.fakeCrashes(1500)); const o = { prebake: demo.R.prebake() };
    demo.set({ mode: 'race', headStart: 20 }); demo.advance(10); o.race = demo.bench(60); o.stats = demo.R.stats;
    demo.set({ mode: 'attract' }); demo.advance(3); o.attract = demo.bench(20);
    demo.set({ mode: 'overview', paths: true }); demo.advance(3); o.overview = demo.bench(20);
    return o;
  });
  console.log('bench', size, '@2x', JSON.stringify(r, (k, v) => (typeof v === 'number' ? +v.toFixed(2) : v)));
  await pg.close();
}
await br.close(); srv.close();
if (errs.length) { console.log('ERRORS', [...new Set(errs)].join('\n')); process.exitCode = 1; }
