// End-to-end smoke test. Not picked up by `node --test`.
//   node tests/e2e.mjs http://localhost:8080/
// Needs Playwright with Chromium. Exits non-zero on the first failure.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';

async function loadPlaywright() {
  try { return await import('playwright'); } catch { /* not local */ }
  const root = execSync('npm root -g').toString().trim();
  return createRequire(`${root}/`)('playwright');
}
const pw = await loadPlaywright();
const chromium = pw.chromium || pw.default.chromium;

const base = process.argv[2];
if (!base) { console.error('usage: node tests/e2e.mjs <baseUrl>'); process.exit(2); }

/** The game draws with WebGL; a headless browser without a GPU may need software rendering switched on. */
async function launch() {
  const hasWebGL = async (b) => {
    const p = await b.newPage();
    const ok = await p.evaluate(() => { try { return !!document.createElement('canvas').getContext('webgl2'); } catch { return false; } });
    await p.close();
    return ok;
  };
  const plain = await chromium.launch();
  if (await hasWebGL(plain)) return plain;
  await plain.close();
  const soft = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  if (!(await hasWebGL(soft))) console.warn('  no WebGL in this browser: the fallback renderer is under test');
  return soft;
}
const browser = await launch();
const problems = [];
let step = '';
const say = (s) => { step = s; console.log('·', s); };

async function open(ctx, hash = '') {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const url = m.location().url || '';
    if (/fonts\.g(oogleapis|static)\.com/.test(url + m.text())) return; // fonts are optional
    if (/\/api\/day$/.test(url)) return; // the backend probe on a purely static host
    problems.push(`console: ${m.text()} (${url})`);
  });
  await page.goto(base + hash);
  await page.waitForFunction(() => window.__gl?.state.ready, null, { timeout: 90000 });
  return page;
}
const S = (page, fn, arg) => page.evaluate(fn, arg);
const visible = (page, sel) => page.waitForSelector(sel, { state: 'visible', timeout: 15000 });

/** Let bot `i` drive the next lap, fast-forwarded. */
async function botLap(page, i, key = 'KeyR') {
  const want = await S(page, (n) => { __gl.game.timeScale = 24; return __gl.autopilot(n).timeMs; }, i);
  await page.keyboard.press(key);
  await page.waitForFunction(() => __gl.state.screen === 'race', null, { timeout: 5000 });
  await page.waitForFunction(() => __gl.state.screen === 'finish' && !document.querySelector('#finish.guard'), null, { timeout: 90000 });
  const got = await S(page, () => ({ t: __gl.state.result.timeMs, shown: document.querySelector('#f-time').textContent }));
  assert.equal(got.t, want, 'live loop reproduces the bot lap to the millisecond');
  await S(page, () => { __gl.game.timeScale = 1; });
  return got;
}

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());

  say('boot and first run');
  let page = await open(ctx);
  await visible(page, '#welcome');
  await page.fill('#w-name', 'Tester');
  await page.click('#w-country .pick');
  await page.fill('.pick-pop input', 'nethe');
  await page.keyboard.press('Enter');
  assert.match(await page.textContent('#w-country .pick'), /Netherlands/);
  const size = await S(page, () => __gl.state.bots.length);
  assert.ok(size >= 5, `bots fill the board (${size})`);

  assert.ok(await S(page, () => !!__gl.renderer.impl), 'the renderer started');

  say('keyboard: the car accelerates by itself; the brake slows it; the HUD follows');
  await S(page, () => document.activeElement.blur());
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => __gl.game.mode === 'race' && __gl.game.car.speed > 32, null, { timeout: 60000 });
  const dash = await S(page, () => ({ gear: +document.querySelector('#hud-gear').textContent, kmh: +document.querySelector('#hud-speed').textContent }));
  assert.ok(dash.gear >= 2 && dash.gear <= 8, `gear on the HUD (${dash.gear})`);
  assert.ok(dash.kmh > 60 && dash.kmh < 350, `speed on the HUD (${dash.kmh})`);
  assert.equal(await page.isVisible('#dash'), true);
  await page.keyboard.down('ArrowDown');
  await page.waitForFunction(() => __gl.game.car.braking && document.querySelector('#hud-brake').classList.contains('on'), null, { timeout: 15000 });
  await page.waitForFunction(() => __gl.game.car.speed < 18, null, { timeout: 30000 });
  await page.keyboard.up('ArrowDown');
  await page.waitForFunction(() => !__gl.game.car.braking && __gl.game.car.speed > 20, null, { timeout: 30000 });

  say('C cycles the cameras');
  for (const cam of ['cockpit', 'top', 'chase']) {
    await page.keyboard.press('KeyC');
    assert.equal(await S(page, () => __gl.settings.camera), cam);
  }

  say('keyboard: LEFT turns the car to the driver’s left on screen');
  await page.keyboard.press('KeyR');
  await page.waitForFunction(() => __gl.game.mode === 'race' && __gl.game.car.speed > 6 && __gl.game.car.tick < 600, null, { timeout: 30000 });
  const h0 = await S(page, () => __gl.game.car.heading);
  await page.keyboard.down('ArrowLeft');
  await page.waitForFunction((h) => Math.abs(__gl.game.car.heading - h) > 0.15, h0, { timeout: 30000 });
  const h1 = await S(page, () => __gl.game.car.heading);
  await page.keyboard.up('ArrowLeft');
  assert.ok(Math.sin(h1 - h0) < 0, 'canvas y points down, so a left turn lowers the heading');

  say('wall → wreck → automatic restart, crash remembered');
  // only a fast, nearly square hit ends the lap: search the sim for inputs that produce one, then drive them
  const found = await S(page, async () => {
    const { createCar, stepCar } = await import('./shared/sim.js');
    const track = __gl.state.track;
    for (let wait = 0; wait <= 1500; wait += 15) {
      for (const turn of [0, 1, 2, 5, 6]) {
        const inputs = new Uint8Array(wait + 600);
        inputs.fill(turn, wait);
        const car = createCar(track);
        for (let k = 0; k < inputs.length && !car.wrecked && !car.finished; k++) { stepCar(track, car, inputs[k]); car.events.length = 0; }
        if (car.wrecked) { __gl.game.autopilot(inputs); return true; }
      }
    }
    return false;
  });
  assert.ok(found, 'some input sequence wrecks the car');
  await S(page, () => {
    window.__attempt = __gl.state.day.attempts;
    window.__modes = [];
    const seen = () => { const m = __gl.game.mode; if (window.__modes.at(-1) !== m) window.__modes.push(m); requestAnimationFrame(seen); };
    seen();
  });
  await page.keyboard.press('KeyR');
  await page.waitForFunction(() => window.__modes.includes('wreck'), null, { timeout: 90000 });
  await page.waitForFunction(() => __gl.state.day.attempts > window.__attempt && ['count', 'race'].includes(__gl.game.mode), null, { timeout: 30000 });
  assert.ok(await S(page, () => window.__modes.includes('wreck')), 'hit a wall hard enough to wreck');
  const mark = await S(page, () => __gl.state.day.crashes.find((c) => c.k === 'w'));
  assert.ok(Number.isInteger(mark.x) && Number.isInteger(mark.y) && mark.h >= 0 && mark.h < 360);
  assert.ok(await S(page, () => __gl.net.crashes.length > 0), 'crash reached the shared memory');

  say('mid-field bot lap: exact time, first best, GHOST BUSTED');
  const mid = Math.floor(size / 2);
  await S(page, () => {
    const st = document.querySelector('#stamp');
    new MutationObserver(() => { if (!st.hidden) window.__stamp = st.textContent; }).observe(st, { attributes: true });
  });
  await botLap(page, mid);
  assert.match(await S(page, () => window.__stamp || ''), /BUSTED/);
  // same time as the bot itself, and humans win ties against bots
  // (a live board may hold other people, so expectations come from the board itself)
  const me = await S(page, () => ({ total: __gl.board.length, rank: __gl.board.find((e) => e.id === __gl.net.myId).rank }));
  assert.equal(await page.textContent('#f-rank'), `#${me.rank} of ${me.total}`);
  assert.equal(await S(page, () => __gl.target().rank), me.rank - 1);
  assert.ok(await S(page, () => __gl.state.day.busted > 0));
  assert.match(await page.textContent('#f-next'), /Next ghost/);

  say('slower lap: no new best');
  const best = await S(page, () => __gl.state.day.best.timeMs);
  await botLap(page, size - 1, 'Enter');
  assert.equal(await S(page, () => __gl.state.day.best.timeMs), best);
  assert.match(await page.textContent('#f-deltas'), /off your best/);

  say('faster lap: next ghosts fall');
  await S(page, () => { window.__stamp = ''; });
  await botLap(page, mid - 2);
  assert.match(await S(page, () => window.__stamp), /BUSTED/);
  const best2 = await S(page, () => __gl.state.day.best.timeMs);
  assert.ok(best2 < best);

  say('share sheet');
  await page.click('#f-share');
  await page.waitForFunction(() => document.querySelector('.share img')?.naturalWidth === 1200, null, { timeout: 20000 });
  assert.match(await S(page, () => document.querySelector('.share textarea').value), /Daily Lap #\d+[\s\S]*http/);
  await page.keyboard.press('Escape');

  say('track memory');
  await page.click('#f-track');
  assert.match(await page.textContent('#m-count'), /^[1-9]\d* crash/);
  await page.keyboard.press('Escape');
  await visible(page, '#finish');
  await page.keyboard.press('Escape');
  await visible(page, '#title');

  say('leaderboard: race a picked ghost');
  await page.click('#nav-board');
  await visible(page, '#sheet .row.me');
  assert.equal(await page.locator('#sheet .row').count(), await S(page, () => __gl.board.length));
  await page.locator('#sheet .row').first().click();
  await page.click('.row-act button');
  await page.waitForFunction(() => __gl.game.mode === 'race', null, { timeout: 30000 });
  assert.equal(await page.textContent('#hud-hunt b'), await S(page, () => __gl.board[0].name));
  await page.keyboard.press('KeyR');
  assert.equal(await S(page, () => __gl.state.current.pinned), true, 'the pick survives a restart');
  await page.keyboard.press('Escape');

  say('countries');
  await page.click('#nav-countries');
  assert.match(await page.textContent('#sheet-body'), /Netherlands/);
  await page.click('#sheet-close');

  say('settings: rename');
  await page.click('#nav-settings');
  await page.fill('#s-name', '  Nieuwe  Naam');
  await page.keyboard.press('Enter');
  const name = await S(page, () => __gl.profile.name);
  assert.equal(name, 'Nieuwe Naam');
  await page.keyboard.press('Escape');
  await visible(page, '#title');

  say('reload: best, name and crashes persist');
  await page.close();
  page = await open(ctx);
  assert.equal(await S(page, () => __gl.state.day.best.timeMs), best2);
  assert.equal(await S(page, () => __gl.profile.name), name);
  assert.ok(await S(page, () => __gl.crashes().length > 0));
  assert.ok(await page.isHidden('#welcome'));
  await page.waitForTimeout(600);
  console.log('  backend:', await S(page, () => `${__gl.net.kind}, canWrite ${__gl.net.canWrite}`));
  await page.close();
  await ctx.close();

  say('phone with storage blocked: still playable; touch pads steer');
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  await phone.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
  await phone.addInitScript(() => { Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } }); });
  page = await open(phone);
  await page.tap('#btn-race');
  await visible(page, '.pad-l');
  const bits = async (type, x) => S(page, ([t, px]) => {
    document.querySelector('#touch').dispatchEvent(new PointerEvent(t, { pointerId: 7, pointerType: 'touch', clientX: px, clientY: 780, bubbles: true, cancelable: true }));
    return __gl.input.getBits();
  }, [type, x]);
  assert.equal(await bits('pointerdown', 40), 1, 'left pad');
  assert.equal(await bits('pointermove', 160), 2, 'slide to the right pad');
  assert.equal(await bits('pointerup', 160), 0);
  assert.equal(await bits('pointerdown', 330), 4, 'brake pad');
  await bits('pointerup', 330);
  await phone.close();

  assert.deepEqual(problems, [], 'no console errors');
  console.log('e2e: all good');
} catch (err) {
  console.error(`FAILED at: ${step}`);
  console.error(err);
  if (problems.length) console.error(problems);
  process.exitCode = 1;
} finally {
  await browser.close();
}
