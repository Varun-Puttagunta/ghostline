// GHOSTLINE renderer — Canvas 2D, no dependencies.
//
// Layering (race): ground image → baked track tiles (tarmac, gravel, light pools) → crash heat → memory tiles
// (skids + decals) → crisp vector lines for the visible chunks → pads/gates → light trails → cars → particles →
// screen-space overlays. Anything expensive is baked once; a frame is mostly drawImage plus short paths.

const TAU = Math.PI * 2;
const PPM = 8; //            baked tile resolution, px per metre
const TILE_M = 60; //        world metres covered by one tile
const PAD = 2; //            px of overlap on each side of a base tile (hides rotation seams)
const TILE_PX = TILE_M * PPM + PAD * 2;
const CHUNK = 28; //         centreline samples per vector chunk
const GROUND_MARGIN = 170; // metres of ground image beyond the track bounds
const GROUND_PPM = 2.2;
const HEAT_CELL = 2; //      metres
const SKID_CAP = 6000;
const TRAIL_LIFE = 1.2; //   seconds
const PART_CAP = 260;
const BG = '#04060b';
const CAR_SX = 1.12, CAR_SY = 0.88; // 5.0 × 1.87 m on the ground: the sim stops the car centre 0.9 m short of the wall

const LEVELS = 96;
function makePal(r, g, b) {
  const out = new Array(LEVELS + 1);
  for (let i = 0; i <= LEVELS; i++) out[i] = `rgba(${r},${g},${b},${(i / LEVELS).toFixed(3)})`;
  out.rgb = [r, g, b];
  return out;
}
const TIER_RGB = [[236, 240, 255], [40, 214, 255], [255, 172, 28], [255, 48, 168]];

function hsl(h, s, l) {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const t = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [Math.round((t[0] + m) * 255), Math.round((t[1] + m) * 255), Math.round((t[2] + m) * 255)];
}
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const wrap = (a) => { a %= TAU; return a > Math.PI ? a - TAU : a <= -Math.PI ? a + TAU : a; };

function mkCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}
function lcg(seed) {
  let s = (seed >>> 0) || 1;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}
function glowSprite(rgb, size, power = 2) {
  const c = mkCanvas(size, size), g = c.getContext('2d'), r = size / 2;
  const gr = g.createRadialGradient(r, r, 0, r, r, r);
  for (let i = 0; i <= 10; i++) gr.addColorStop(i / 10, rgba(rgb, Math.pow(1 - i / 10, power).toFixed(3)));
  g.fillStyle = gr;
  g.fillRect(0, 0, size, size);
  return c;
}
function textureCanvas(size, base, amp, speck, rnd) {
  const c = mkCanvas(size, size), g = c.getContext('2d'), im = g.createImageData(size, size), d = im.data;
  for (let i = 0; i < d.length; i += 4) {
    let n = (rnd() - 0.5) * amp;
    if (speck && rnd() < speck.p) n += speck.a * (rnd() < 0.62 ? 1 : -0.8);
    d[i] = base[0] + n; d[i + 1] = base[1] + n; d[i + 2] = base[2] + n; d[i + 3] = 255;
  }
  g.putImageData(im, 0, 0);
  return c;
}

/* ------------------------------------------------------------------ sprites shared by all tracks */

function buildScorch(rnd) {
  // 16 px/m, 6 m square, crash heading = +x
  const S = 96, c = mkCanvas(S, S), g = c.getContext('2d'), m = S / 2;
  g.translate(m, m);
  const gr = g.createRadialGradient(0, 0, 2, 0, 0, 34);
  gr.addColorStop(0, 'rgba(2,2,4,.92)'); gr.addColorStop(0.45, 'rgba(5,4,6,.6)'); gr.addColorStop(1, 'rgba(6,5,8,0)');
  g.fillStyle = gr;
  g.fillRect(-m, -m, S, S);
  g.lineCap = 'round';
  for (let i = 0; i < 9; i++) {
    const a = rnd() * TAU, l = 16 + rnd() * 20;
    g.strokeStyle = `rgba(3,3,5,${0.16 + rnd() * 0.24})`;
    g.lineWidth = 3 + rnd() * 6;
    g.beginPath(); g.moveTo(Math.cos(a) * 6, Math.sin(a) * 6); g.lineTo(Math.cos(a) * l, Math.sin(a) * l); g.stroke();
  }
  for (let i = 0; i < 7; i++) {
    const a = rnd() * TAU, l = 6 + rnd() * 26;
    g.fillStyle = `rgba(255,${100 + rnd() * 80 | 0},50,${0.3 + rnd() * 0.4})`;
    g.fillRect(Math.cos(a) * l, Math.sin(a) * l, 2, 2);
  }
  return c;
}
function buildChalk(rnd) {
  // hand-drawn chalk outline of the car + X
  const S = 96, c = mkCanvas(S, S), g = c.getContext('2d');
  g.translate(S / 2, S / 2);
  g.lineCap = 'round'; g.lineJoin = 'round';
  const j = () => (rnd() - 0.5) * 3;
  for (let p = 0; p < 2; p++) {
    g.strokeStyle = `rgba(232,236,246,${p ? 0.4 : 0.8})`;
    g.lineWidth = p ? 1.4 : 2.4;
    g.beginPath();
    g.moveTo(38 + j(), j()); g.lineTo(6 + j(), -15 + j()); g.lineTo(-33 + j(), -18 + j());
    g.lineTo(-33 + j(), 18 + j()); g.lineTo(6 + j(), 15 + j()); g.closePath(); g.stroke();
  }
  g.strokeStyle = 'rgba(240,243,250,.95)';
  g.lineWidth = 4;
  g.beginPath();
  g.moveTo(-18 + j(), -8 + j()); g.lineTo(-2 + j(), 8 + j()); g.moveTo(-2 + j(), -8 + j()); g.lineTo(-18 + j(), 8 + j());
  g.stroke();
  return c;
}
function buildScrape(rnd) {
  const c = mkCanvas(80, 24), g = c.getContext('2d');
  g.lineCap = 'round';
  for (let i = 0; i < 7; i++) {
    const y = 4 + rnd() * 16, x = rnd() * 26, l = 18 + rnd() * 32, light = i < 3;
    g.strokeStyle = light ? `rgba(214,220,235,${0.3 + rnd() * 0.3})` : `rgba(3,3,5,${0.4 + rnd() * 0.35})`;
    g.lineWidth = light ? 1 : 2.2;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + l, y + (rnd() - 0.5) * 3); g.stroke();
  }
  return c;
}
function buildBeam() {
  // Headlight pool: x from car nose forward. 256×192 px → drawn 34 × 24 m.
  const W = 256, H = 192, c = mkCanvas(W, H), g = c.getContext('2d'), im = g.createImageData(W, H), d = im.data;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const u = x / W, k = (y / H - 0.5) * 2;
    let a = 0;
    for (const o of [-1, 1]) {
      const w = 0.05 + u * 0.62, q = (k - o * (0.055 + u * 0.13)) / w;
      a += Math.exp(-q * q * 2.6) * Math.pow(1 - u, 1.7) * Math.min(1, u * 14 + 0.25);
    }
    const i = (y * W + x) * 4;
    d[i] = 226; d[i + 1] = 234; d[i + 2] = 255; d[i + 3] = Math.min(255, a * 150);
  }
  g.putImageData(im, 0, 0);
  return c;
}
function barGlow(rgb) { // soft light bar: bright along x = centre, fading sideways, ends slightly dimmed
  const c = mkCanvas(64, 64), g = c.getContext('2d'), im = g.createImageData(64, 64), d = im.data;
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
    const u = Math.abs(x - 31.5) / 32, v = Math.abs(y - 31.5) / 32, i = (y * 64 + x) * 4;
    d[i] = rgb[0]; d[i + 1] = rgb[1]; d[i + 2] = rgb[2];
    d[i + 3] = 255 * Math.pow(1 - u, 2.6) * Math.min(1, (1 - v) * 5);
  }
  g.putImageData(im, 0, 0);
  return c;
}
function buildVignette() {
  const c = mkCanvas(256, 256), g = c.getContext('2d');
  const gr = g.createRadialGradient(128, 140, 70, 128, 128, 182);
  gr.addColorStop(0, 'rgba(2,3,7,0)'); gr.addColorStop(0.55, 'rgba(2,3,7,.16)'); gr.addColorStop(1, 'rgba(2,3,7,.72)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 256, 256);
  return c;
}

/* ------------------------------------------------------------------ car shapes (metres, nose at +x) */

function polyPath(pts) {
  const p = new Path2D();
  for (let i = 0; i < pts.length; i += 2) i ? p.lineTo(pts[i], pts[i + 1]) : p.moveTo(pts[0], pts[1]);
  p.closePath();
  return p;
}
const CAR_BODY = polyPath([2.35, -0.2, 2.35, 0.2, 0.55, 0.72, -0.5, 0.8, -1.05, 1.06, -2.1, 1.06, -1.72, 0.42, -1.72, -0.42, -2.1, -1.06, -1.05, -1.06, -0.5, -0.8, 0.55, -0.72]);
const CAR_SHADOW = polyPath([2.75, -0.35, 2.75, 0.35, 0.6, 1.05, -1.0, 1.4, -2.4, 1.4, -2.4, -1.4, -1.0, -1.4, 0.6, -1.05]);
const CAR_GLASS = polyPath([0.72, -0.26, 0.72, 0.26, -0.5, 0.46, -0.98, 0.32, -0.98, -0.32, -0.5, -0.46]);
const CAR_STRIPE = polyPath([2.2, -0.1, 2.2, 0.1, 0.95, 0.14, 0.95, -0.14]);
const CAR_TAIL = new Path2D();
CAR_TAIL.rect(-2.1, -1.06, 0.34, 0.52); CAR_TAIL.rect(-2.1, 0.54, 0.34, 0.52);
const CAR_NOSE = new Path2D();
CAR_NOSE.rect(1.78, -0.36, 0.42, 0.16); CAR_NOSE.rect(1.78, 0.2, 0.42, 0.16);

/* ------------------------------------------------------------------ light trail (ring buffer, no allocations) */

class Trail {
  constructor(cap = 150) {
    this.cap = cap;
    for (const k of ['lx', 'ly', 'rx', 'ry', 'nx', 'ny', 't', 'w', 'e']) this[k] = new Float32Array(cap);
    this.t = new Float64Array(cap);
    this.ci = new Uint8Array(cap);
    this.brk = new Uint8Array(cap);
    this.clear();
  }
  clear() { this.head = 0; this.len = 0; this.px = NaN; this.py = NaN; }
  // e = energy (brightness), w = extra width, ci = colour index
  add(car, t, w, e, ci) {
    const d2 = (car.x - this.px) ** 2 + (car.y - this.py) ** 2;
    if (d2 < 0.7) return;
    const i = this.head, c = Math.cos(car.heading), s = Math.sin(car.heading), sp = Math.sqrt(car.vx * car.vx + car.vy * car.vy);
    const bx = car.x - c * 2.1, by = car.y - s * 2.1;
    this.lx[i] = bx + s * 0.8; this.ly[i] = by - c * 0.8;
    this.rx[i] = bx - s * 0.8; this.ry[i] = by + c * 0.8;
    const ux = sp > 0.5 ? car.vx / sp : c, uy = sp > 0.5 ? car.vy / sp : s;
    this.nx[i] = uy; this.ny[i] = -ux;
    this.t[i] = t; this.w[i] = w; this.e[i] = e; this.ci[i] = ci;
    this.brk[i] = d2 > 100 || !(d2 >= 0) ? 1 : 0;
    this.px = car.x; this.py = car.y;
    this.head = (i + 1) % this.cap;
    if (this.len < this.cap) this.len++;
  }
}

/* ================================================================== renderer */

export function createRenderer(canvas) {
  const ctx = canvas.getContext('2d', { alpha: false }) || canvas.getContext('2d');
  const rnd = lcg(0x6c057);
  let FONT = "'Barlow Condensed','Saira Condensed','Roboto Condensed','Arial Narrow',sans-serif";

  let W = 0, H = 0, dpr = 1, cssW = 0, cssH = 0;
  let quality = 'high', qualityLocked = false, level = 0, winMs = 0, winN = 0, baseAvg = 0;
  let reduced = false;
  try {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    reduced = mq.matches;
    mq.addEventListener?.('change', (e) => { reduced = e.matches; });
  } catch { /* no matchMedia */ }

  // sprites
  const SCORCH = [0, 1, 2, 3].map(() => buildScorch(rnd));
  const CHALK = [0, 1, 2].map(() => buildChalk(rnd));
  const SCRAPE = [0, 1, 2].map(() => buildScrape(rnd));
  const BEAM = buildBeam(), VIGNETTE = buildVignette();
  const GLOW_WHITE = glowSprite([255, 250, 240], 128, 2.4);
  const GLOW_FIRE = glowSprite([255, 120, 40], 128, 2);
  const GLOW_TIER = TIER_RGB.map((c) => glowSprite(c, 96, 2));
  const SMOKE = glowSprite([150, 162, 190], 64, 1.4);
  const DUST = glowSprite([150, 128, 104], 64, 1.4);
  const gravelTex = textureCanvas(256, [19, 20, 26], 9, { p: 0.055, a: 30 }, rnd);
  const tarmacTex = textureCanvas(256, [45, 54, 74], 9, { p: 0.012, a: 14 }, rnd);

  // palettes: 0–3 tiers, 4 accent, 5 ghost, 6 white-hot
  const PAL = [...TIER_RGB.map((c) => makePal(...c)), null, null, makePal(255, 250, 238)];
  let accent = [90, 200, 255], accentHi = [190, 235, 255], ghostRgb = [186, 168, 255];
  let glowAccent = glowSprite(accent, 96, 2), glowGhost = glowSprite(ghostRgb, 96, 2), barAccent = null;
  const BAR_WHITE = barGlow([255, 255, 255]);
  let sAccent = {}, sGhost = {};
  function setAccent(hue) {
    accent = hsl(hue, 0.95, hue > 212 && hue < 285 ? 0.69 : 0.6); // blues are perceptually dark
    accentHi = hsl(hue, 1, 0.8);
    // The ghost must never blend into the painted lines: violet by default, mint on violet days.
    ghostRgb = hue > 208 && hue < 312 ? [150, 255, 214] : [190, 170, 255];
    PAL[4] = makePal(...accent);
    PAL[5] = makePal(...ghostRgb);
    glowAccent = glowSprite(accent, 96, 2);
    glowGhost = glowSprite(ghostRgb, 96, 2);
    barAccent = barGlow(accentHi);
    sAccent = { solid: rgba(accent, 1), line: rgba(accent, 0.92), soft: rgba(accent, 0.3), faint: rgba(accent, 0.13), hi: rgba(accentHi, 1), mid: rgba(accent, 0.55) };
    sGhost = { solid: rgba(ghostRgb, 1), fill: rgba(ghostRgb, 0.16), mid: rgba(ghostRgb, 0.55), soft: rgba(ghostRgb, 0.22) };
  }
  setAccent(200);

  /* ------------------------------------------------------------ track state */
  let T = null; //            Track
  let ring = null; //         { wall, tarmac } evenodd Path2D
  let chunks = [], corners = [], posts = [];
  let ground = null;
  let tx0 = 0, ty0 = 0, tCols = 0, tRows = 0; // tile grid origin & size
  let tiles = [], trackTiles = [], prefetch = 0;
  let crashes = [], crashBins = [], cellCount = new Map();
  const skid = new Float32Array(SKID_CAP * 5);
  let skidHead = 0, skidLen = 0;
  let heat = null; //         { w,h,data,canvas,max }
  let heatDirty = false, clusters = [], decalRev = 0;
  let ghostPathObj = null, ghostPath = null, playerPathObj = null, playerPath = null;
  let ov = null; //           overview layer cache

  function setTrack(track) {
    if (track === T) return;
    T = track;
    tiles = []; trackTiles = []; chunks = []; ov = null; prefetch = 0;
    crashes = []; crashBins = []; cellCount = new Map(); clusters = []; decalRev++;
    skidHead = skidLen = 0;
    ghostPath = ghostPathObj = playerPath = playerPathObj = null;
    heat = null;
    resetRun();
    attractS = -1;
    if (!T) return;
    setAccent(T.hue);
    const b = T.bounds;
    tx0 = Math.floor(b.minX - 8); ty0 = Math.floor(b.minY - 8);
    tCols = Math.ceil((b.maxX + 8 - tx0) / TILE_M); tRows = Math.ceil((b.maxY + 8 - ty0) / TILE_M);
    tiles = new Array(tCols * tRows).fill(null);
    const used = new Set();
    for (let i = 0; i < T.n; i += 3) {
      const R = T.hw[i] + T.shoulder + 6;
      for (let c = tileC(T.cx[i] - R); c <= tileC(T.cx[i] + R); c++) for (let r = tileR(T.cy[i] - R); r <= tileR(T.cy[i] + R); r++)
        if (c >= 0 && r >= 0 && c < tCols && r < tRows) used.add(r * tCols + c);
    }
    for (const id of [...used].sort((a, b2) => a - b2)) {
      tiles[id] = { id, c: id % tCols, r: (id / tCols) | 0, base: null, mark: null, mg: null, markDirty: false };
      trackTiles.push(tiles[id]);
    }
    const hw = Math.ceil((b.maxX - b.minX + 40) / HEAT_CELL), hh = Math.ceil((b.maxY - b.minY + 40) / HEAT_CELL);
    heat = { x: b.minX - 20, y: b.minY - 20, w: hw, h: hh, d: new Float32Array(hw * hh), canvas: mkCanvas(hw, hh), max: 0 };
    const wall = new Path2D(), tarmac = new Path2D();
    for (const s of [1, -1]) { loopPath(wall, s, T.shoulder); loopPath(tarmac, s, 0); }
    ring = { wall, tarmac };
    findCorners();
    buildChunks();
    buildGround();
  }
  const tileC = (x) => Math.floor((x - tx0) / TILE_M);
  const tileR = (y) => Math.floor((y - ty0) / TILE_M);
  const mod = (i) => ((i % T.n) + T.n) % T.n;
  function loopPath(p, side, off) {
    for (let i = 0; i < T.n; i++) {
      const l = side * (T.hw[i] + off), x = T.cx[i] + T.nx[i] * l, y = T.cy[i] + T.ny[i] * l;
      i ? p.lineTo(x, y) : p.moveTo(x, y);
    }
    p.closePath();
  }

  function findCorners() {
    const n = T.n, k = new Float32Array(n), win = Math.round(4 / T.step);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = -win; j <= win; j++) s += T.curv[mod(i + j)];
      k[i] = s / (win * 2 + 1);
    }
    T_k = k;
    corners = [];
    const TH = 1 / 48;
    let start = 0;
    while (start < n && Math.abs(k[start]) > TH) start++;
    for (let q = 0; q < n;) {
      const i = mod(start + q);
      if (Math.abs(k[i]) <= TH) { q++; continue; }
      const sg = Math.sign(k[i]);
      let len = 0, mx = 0;
      while (q + len < n && Math.abs(k[mod(i + len)]) > TH && Math.sign(k[mod(i + len)]) === sg) { mx = Math.max(mx, Math.abs(k[mod(i + len)])); len++; }
      if (len * T.step > 7) corners.push({ i, len, sg, sev: clamp((mx - TH) / (1 / 15 - TH), 0, 1), r: 1 / mx });
      q += len;
    }
  }
  let T_k = null;

  const at = (i, lat, out) => { i = mod(Math.round(i)); out[0] = T.cx[i] + T.nx[i] * lat; out[1] = T.cy[i] + T.ny[i] * lat; return out; };
  const _p = [0, 0];
  let carK = 1; // car magnification, so it never drops below ~26 css px long on small landscape screens
  function chevron(path, i, lat, len, wid, thick) {
    // arrow-head strip pointing along the direction of travel
    i = mod(Math.round(i));
    const x = T.cx[i] + T.nx[i] * lat, y = T.cy[i] + T.ny[i] * lat, tx = T.tx[i], ty = T.ty[i], nx = T.nx[i], ny = T.ny[i];
    const P = (a, b) => [x + tx * a + nx * b, y + ty * a + ny * b];
    const pts = [P(len / 2, 0), P(-len / 2, wid), P(-len / 2 - thick, wid), P(len / 2 - thick, 0), P(-len / 2 - thick, -wid), P(-len / 2, -wid)];
    path.moveTo(pts[0][0], pts[0][1]);
    for (let q = 1; q < 6; q++) path.lineTo(pts[q][0], pts[q][1]);
    path.closePath();
  }
  function quadAlong(path, i0, i1, lat0, lat1) {
    // ribbon between sample indices with laterals as functions of sample
    const n = Math.max(1, Math.round(i1 - i0));
    for (let q = 0; q <= n; q++) { at(i0 + q, lat0(mod(Math.round(i0 + q))), _p); q ? path.lineTo(_p[0], _p[1]) : path.moveTo(_p[0], _p[1]); }
    for (let q = n; q >= 0; q--) { at(i0 + q, lat1(mod(Math.round(i0 + q))), _p); path.lineTo(_p[0], _p[1]); }
    path.closePath();
  }

  function buildChunks() {
    const n = T.n, st = T.step;
    const count = Math.max(1, Math.round(n / CHUNK));
    chunks = [];
    for (let c = 0; c < count; c++) {
      const a = Math.round((c * n) / count), b = Math.round(((c + 1) * n) / count);
      const ch = { a, b, x: 0, y: 0, r: 0, edge: new Path2D(), wall: new Path2D(), post: new Path2D(), dash: new Path2D(), kerbA: new Path2D(), kerbB: new Path2D(), chevA: new Path2D(), chevB: new Path2D(), warn: new Path2D(), has: {} };
      const m = mod((a + b) >> 1);
      ch.x = T.cx[m]; ch.y = T.cy[m];
      for (const s of [1, -1]) for (let i = a; i <= b; i++) {
        const j = mod(i), e = s * (T.hw[j] - 0.12), w = s * (T.hw[j] + T.shoulder + 0.18);
        const wx = T.cx[j] + T.nx[j] * w, wy = T.cy[j] + T.ny[j] * w;
        ch.r = Math.max(ch.r, Math.sqrt((wx - ch.x) ** 2 + (wy - ch.y) ** 2) + 2);
        if (i === a) { ch.edge.moveTo(T.cx[j] + T.nx[j] * e, T.cy[j] + T.ny[j] * e); ch.wall.moveTo(wx, wy); }
        else { ch.edge.lineTo(T.cx[j] + T.nx[j] * e, T.cy[j] + T.ny[j] * e); ch.wall.lineTo(wx, wy); }
      }
      chunks.push(ch);
    }
    const chunkOf = (i) => { i = mod(Math.round(i)); for (const ch of chunks) if (i >= ch.a && i < ch.b) return ch; return chunks[0]; };
    // light posts on the walls
    posts = [];
    const gap = Math.max(1, Math.round(n / Math.round((n * st) / 13)));
    for (let i = 0, q = 0; i < n - gap / 2; i += gap, q++) for (const s of [1, -1]) {
      const j = mod(i + (s < 0 ? gap >> 1 : 0));
      const l = s * (T.hw[j] + T.shoulder + 0.18);
      at(j, l, _p);
      posts.push({ x: _p[0], y: _p[1], i: j, s });
      const ch = chunkOf(j), p = ch.post, tx = T.tx[j], ty = T.ty[j], nx = T.nx[j] * s, ny = T.ny[j] * s;
      p.moveTo(_p[0] - tx * 0.75 - nx * 0.3, _p[1] - ty * 0.75 - ny * 0.3);
      p.lineTo(_p[0] + tx * 0.75 - nx * 0.3, _p[1] + ty * 0.75 - ny * 0.3);
      p.lineTo(_p[0] + tx * 0.75 + nx * 0.45, _p[1] + ty * 0.75 + ny * 0.45);
      p.lineTo(_p[0] - tx * 0.75 + nx * 0.45, _p[1] - ty * 0.75 + ny * 0.45);
      p.closePath();
      ch.has.post = true;
    }
    // corner furniture
    const inCorner = new Uint8Array(n);
    for (const c of corners) {
      for (let q = -Math.round(8 / st); q < c.len + 8 / st; q++) inCorner[mod(c.i + q)] = 1;
      // inside kerb: alternating blocks along the apex side
      const from = c.i - Math.round(3 / st), to = c.i + c.len + Math.round(3 / st), blk = Math.max(1, Math.round(2.4 / st));
      let odd = 0;
      for (let i = from; i < to; i += blk, odd ^= 1) {
        const ch = chunkOf(i), s = c.sg;
        quadAlong(odd ? ch.kerbA : ch.kerbB, i, i + blk, (j) => s * (T.hw[j] - 0.05), (j) => s * (T.hw[j] + 0.95));
        ch.has.kerb = true;
      }
      // outside chevron boards: spacing tightens & doubles with severity
      if (c.r < 40) {
        const tight = c.r < 24, sp = Math.round((tight ? 5.2 : 8) / st);
        for (let i = c.i - Math.round((tight ? 14 : 6) / st); i < c.i + c.len * 0.9; i += sp) {
          if (i < c.i && cornerBetween(mod(i), c)) continue; // no lead-in boards inside the previous bend
          const ch = chunkOf(i), j = mod(Math.round(i)), lat = -c.sg * (T.hw[j] + T.shoulder * 0.52);
          chevron(tight ? ch.chevB : ch.chevA, i, lat, 1.5, 1.05, 0.75);
          if (tight) chevron(ch.chevB, i + 1.7 / st, lat, 1.5, 1.05, 0.75);
          ch.has[tight ? 'chevB' : 'chevA'] = true;
        }
      }
      // countdown bars painted on the tarmac before tight corners: 3 · 2 · 1 on the outside half
      if (c.r < 30) {
        for (let b = 0; b < 3; b++) {
          const i = c.i - Math.round((16 + b * 13) / st), clear = !cornerBetween(mod(i), c);
          if (!clear) break;
          for (let k = 0; k <= b; k++) {
            const ii = i - Math.round((k * 1.7) / st), ch = chunkOf(ii), j = mod(ii), o = -c.sg;
            const p = ch.warn, h = T.hw[j], tx = T.tx[j] * 0.36, ty = T.ty[j] * 0.36;
            const ax = T.cx[j] + T.nx[j] * o * (h - 0.6), ay = T.cy[j] + T.ny[j] * o * (h - 0.6);
            const bx = T.cx[j] + T.nx[j] * o * (h - 2.8), by = T.cy[j] + T.ny[j] * o * (h - 2.8);
            p.moveTo(ax - tx, ay - ty); p.lineTo(bx - tx, by - ty); p.lineTo(bx + tx, by + ty); p.lineTo(ax + tx, ay + ty); p.closePath();
            ch.has.warn = true;
          }
        }
      }
    }
    // dashed centre guide where the road is straight
    const dl = Math.round(3 / st), dg = Math.round(9 / st);
    for (let i = Math.round(14 / st); i < n - 8 / st; i += dg) {
      if (inCorner[mod(i)] || Math.abs(T_k[mod(i)]) > 1 / 85) continue;
      const ch = chunkOf(i);
      quadAlong(ch.dash, i, i + dl, () => 0.11, () => -0.11);
      ch.has.dash = true;
    }
  }
  function cornerBetween(i, c) {
    for (const o of corners) { if (o === c) continue; const d = mod(i - o.i); if (d < o.len) return true; }
    return false;
  }

  function buildGround() {
    // Very dark terrain with faint star-trail arcs: the sky's own long exposure, turning around one point.
    const b = T.bounds, w = b.maxX - b.minX + GROUND_MARGIN * 2, h = b.maxY - b.minY + GROUND_MARGIN * 2;
    const c = mkCanvas(w * GROUND_PPM, h * GROUND_PPM), g = c.getContext('2d'), r = lcg((T.seed >>> 0) ^ 0x51a7);
    g.fillStyle = BG;
    g.fillRect(0, 0, c.width, c.height);
    g.scale(GROUND_PPM, GROUND_PPM);
    g.globalCompositeOperation = 'lighter';
    const blob = glowSprite([26, 38, 66], 128, 1.6), blobA = glowSprite(accent.map((v) => v * 0.2 | 0), 128, 1.6);
    for (let i = 0; i < 26; i++) {
      const s = 70 + r() * 150;
      g.globalAlpha = 0.1 + r() * 0.26;
      g.drawImage(r() < 0.3 ? blobA : blob, r() * w - s / 2, r() * h - s / 2, s, s);
    }
    const px = w * (0.3 + r() * 0.4), py = h * (0.3 + r() * 0.4), R = Math.sqrt(w * w + h * h) * 0.72;
    g.lineCap = 'round';
    for (let i = 0; i < 420; i++) {
      const rad = 8 + r() * R, a = r() * TAU, L = 0.25 + r() * 0.5, v = r();
      g.globalAlpha = v > 0.94 ? 0.14 : 0.05 + v * v * v * 0.3;
      g.strokeStyle = v > 0.94 ? sAccent.solid : v > 0.5 ? '#6f86b8' : '#495a80';
      g.lineWidth = 0.5 + v * 0.5;
      g.beginPath(); g.arc(px, py, rad, a, a + L); g.stroke();
    }
    g.setTransform(GROUND_PPM, 0, 0, GROUND_PPM, (GROUND_MARGIN - b.minX) * GROUND_PPM, (GROUND_MARGIN - b.minY) * GROUND_PPM);
    g.globalAlpha = 0.24;
    for (const p of posts) g.drawImage(glowAccent, p.x - 8, p.y - 8, 16, 16);
    g.setTransform(GROUND_PPM, 0, 0, GROUND_PPM, 0, 0);
    g.globalCompositeOperation = 'source-over';
    g.globalAlpha = 1;
    // fade to the flat background colour so the image border never shows
    const fade = (x0, y0, x1, y1, rx, ry, rw, rh) => {
      const gr = g.createLinearGradient(x0, y0, x1, y1);
      gr.addColorStop(0, 'rgba(4,6,11,1)'); gr.addColorStop(1, 'rgba(4,6,11,0)');
      g.fillStyle = gr; g.fillRect(rx, ry, rw, rh);
    };
    fade(0, 0, 60, 0, 0, 0, 60, h); fade(w, 0, w - 60, 0, w - 60, 0, 60, h);
    fade(0, 0, 0, 60, 0, 0, w, 60); fade(0, h, 0, h - 60, 0, h - 60, w, 60);
    ground = { c, x: b.minX - GROUND_MARGIN, y: b.minY - GROUND_MARGIN, w, h };
  }

  /* ------------------------------------------------------------ baked tiles */
  function buildBase(t) {
    const c = mkCanvas(TILE_PX, TILE_PX), g = c.getContext('2d'), ox = tx0 + t.c * TILE_M, oy = ty0 + t.r * TILE_M;
    t.base = c;
    g.setTransform(PPM, 0, 0, PPM, PAD - ox * PPM, PAD - oy * PPM);
    const near = (x, y, r) => x > ox - r && x < ox + TILE_M + r && y > oy - r && y < oy + TILE_M + r;
    paintSurface(g, 1 / PPM);
    // long, faint streaks along the direction of travel: rubbered-in racing surface
    g.lineWidth = 0.16;
    for (let q = 0; q < 9; q++) {
      const f = (q - 4) / 4.7;
      g.strokeStyle = q % 3 === 1 ? 'rgba(150,170,215,.055)' : 'rgba(5,7,12,.17)';
      g.lineWidth = q % 3 === 1 ? 0.14 : 0.5;
      g.beginPath();
      let pen = false;
      for (let i = 0; i <= T.n; i += 2) {
        const j = mod(i), l = T.hw[j] * f + Math.sin(i * 0.021 + q * 1.7) * 0.5, x = T.cx[j] + T.nx[j] * l, y = T.cy[j] + T.ny[j] * l;
        const gap = Math.sin(i * 0.05 + q * 2.3) < -0.45;
        if (near(x, y, 6) && !gap) { pen ? g.lineTo(x, y) : g.moveTo(x, y); pen = true; } else pen = false;
      }
      g.stroke();
    }
    // pad housings
    for (const p of T.pads) if (near(p.x, p.y, 16)) {
      g.save(); g.translate(p.x, p.y); g.rotate(p.heading);
      g.fillStyle = 'rgba(6,9,16,.82)';
      g.fillRect(-p.halfLen - 0.3, -p.halfWid - 0.3, p.halfLen * 2 + 0.6, p.halfWid * 2 + 0.6);
      g.restore();
    }
    // light: soft bloom under the edge lines, pools under the posts. Clipped to the road so tiles stay opaque or
    // empty (overlapping translucent borders would show as seams); the spill outside the wall is in the ground image.
    g.clip(ring.wall, 'evenodd');
    g.globalCompositeOperation = 'lighter';
    g.lineJoin = 'round';
    g.strokeStyle = sAccent.faint;
    for (const w of [2.6, 1.2]) { g.lineWidth = w; g.stroke(ring.tarmac); }
    for (const p of posts) if (near(p.x, p.y, 9)) {
      g.globalAlpha = 0.27;
      g.drawImage(glowAccent, p.x - 8, p.y - 8, 16, 16);
    }
    g.globalAlpha = 0.3;
    for (const p of T.pads) if (near(p.x, p.y, 16)) g.drawImage(glowAccent, p.x - 11, p.y - 11, 22, 22);
    if (near(T.cx[0], T.cy[0], 20)) { g.globalAlpha = 0.22; g.drawImage(GLOW_WHITE, T.cx[0] - 13, T.cy[0] - 13, 26, 26); }
    g.globalAlpha = 1;
  }
  function paintSurface(g, texScale) {
    const pg = g.createPattern(gravelTex, 'repeat'), pt = g.createPattern(tarmacTex, 'repeat');
    const m = new DOMMatrix([texScale, 0, 0, texScale, 0, 0]);
    pg.setTransform(m); pt.setTransform(m);
    g.fillStyle = pg; g.fill(ring.wall, 'evenodd');
    g.fillStyle = pt; g.fill(ring.tarmac, 'evenodd');
  }
  function ensureMark(t) {
    if (t.mark && !t.markDirty) return t;
    if (!t.mark) { t.mark = mkCanvas(TILE_PX, TILE_PX); t.mg = t.mark.getContext('2d'); }
    const g = t.mg, ox = tx0 + t.c * TILE_M, oy = ty0 + t.r * TILE_M;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, TILE_PX, TILE_PX);
    g.setTransform(PPM, 0, 0, PPM, PAD - ox * PPM, PAD - oy * PPM);
    g.lineCap = 'butt';
    t.markDirty = false;
    const s0 = skidLen < SKID_CAP ? 0 : skidHead;
    for (let q = 0; q < skidLen; q++) {
      const o = ((s0 + q) % SKID_CAP) * 5;
      if (skid[o] > ox - 3 && skid[o] < ox + TILE_M + 3 && skid[o + 1] > oy - 3 && skid[o + 1] < oy + TILE_M + 3) strokeSkid(g, o);
    }
    const bin = crashBins[t.id];
    if (bin) for (const cr of bin) paintDecal(g, cr, 1);
    return t;
  }
  function strokeSkid(g, o) {
    g.strokeStyle = SKID_STYLE[skid[o + 4] | 0];
    g.lineWidth = 0.36;
    g.beginPath(); g.moveTo(skid[o], skid[o + 1]); g.lineTo(skid[o + 2], skid[o + 3]); g.stroke();
  }
  const SKID_STYLE = [];
  for (let i = 0; i <= 10; i++) SKID_STYLE.push(`rgba(4,5,9,${(i * 0.062).toFixed(3)})`);

  // `n` is the crash's order within its 3 m cell: crowded spots char and glow instead of piling up chalk.
  function paintDecal(g, cr, k) {
    const x = cr.x / 10, y = cr.y / 10, id = (cr.x * 7 + cr.y * 13) >>> 0;
    g.save();
    g.translate(x, y);
    g.rotate((cr.h * Math.PI) / 180);
    if (cr.k === 's') {
      g.globalAlpha = cr._n < 5 ? 0.8 : 0.3;
      g.drawImage(SCRAPE[id % 3], -2.6 * k, -0.8 * k, 5.2 * k, 1.6 * k);
    } else {
      const s = 6 * k;
      g.globalAlpha = cr._n < 3 ? 0.85 : 0.2;
      g.drawImage(SCORCH[id % 4], -s / 2, -s / 2, s, s);
      if (cr._n < 2) { g.globalAlpha = cr._n ? 0.35 : 0.62; g.drawImage(CHALK[id % 3], -s / 2, -s / 2, s, s); }
    }
    g.restore();
  }
  function tilesAround(x, y, r, fn) {
    for (let c = tileC(x - r); c <= tileC(x + r); c++) for (let q = tileR(y - r); q <= tileR(y + r); q++) {
      if (c < 0 || q < 0 || c >= tCols || q >= tRows) continue;
      const t = tiles[q * tCols + c];
      if (t) fn(t);
    }
  }
  function register(cr) {
    if (!cr || !Number.isFinite(cr.x) || !Number.isFinite(cr.y)) return null;
    const o = { x: cr.x, y: cr.y, h: +cr.h || 0, k: cr.k === 's' ? 's' : 'w', _n: 0 };
    const key = Math.floor(o.x / 30) * 65536 + Math.floor(o.y / 30) + (o.k === 's' ? 0.5 : 0);
    o._n = cellCount.get(key) || 0;
    cellCount.set(key, o._n + 1);
    crashes.push(o);
    tilesAround(o.x / 10, o.y / 10, 4, (t) => (crashBins[t.id] ||= []).push(o));
    splatHeat(o);
    return o;
  }
  function setDecals(list) {
    if (!T) return;
    crashes = []; crashBins = []; cellCount = new Map();
    heat.d.fill(0); heat.max = 0; heatDirty = true;
    for (const c of list || []) register(c);
    for (const t of trackTiles) t.markDirty = !!(t.mark || crashBins[t.id]);
    decalRev++;
  }
  function addDecal(cr) {
    if (!T) return;
    const o = register(cr);
    if (!o) return;
    tilesAround(o.x / 10, o.y / 10, 4, (t) => { if (t.mark && !t.markDirty) paintDecal(t.mg, o, 1); else t.markDirty = true; });
    decalRev++;
  }

  /* ------------------------------------------------------------ heat map */
  function splatHeat(o) {
    const h = heat, w = o.k === 's' ? 0.35 : 1, cx = (o.x / 10 - h.x) / HEAT_CELL, cy = (o.y / 10 - h.y) / HEAT_CELL;
    for (let y = Math.max(0, Math.floor(cy - 5)); y <= Math.min(h.h - 1, cy + 5); y++)
      for (let x = Math.max(0, Math.floor(cx - 5)); x <= Math.min(h.w - 1, cx + 5); x++) {
        const d2 = (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2;
        const v = (h.d[y * h.w + x] += w * Math.exp(-d2 / 6.5));
        if (v > h.max) h.max = v;
      }
    heatDirty = true;
  }
  function refreshHeat() {
    heatDirty = false;
    const h = heat, g = h.canvas.getContext('2d'), im = g.createImageData(h.w, h.h), d = im.data;
    const k = Math.max(3.5, h.max * 0.3);
    for (let i = 0; i < h.d.length; i++) {
      const v = h.d[i];
      if (v < 0.35) continue;
      const t = 1 - Math.exp(-(v - 0.35) / k), o = i * 4;
      // crimson → orange → pale yellow
      d[o] = Math.min(255, 130 + t * 230);
      d[o + 1] = t < 0.45 ? 14 + t * 90 : 54 + (t - 0.45) * 300;
      d[o + 2] = t < 0.7 ? 34 - t * 20 : 20 + (t - 0.7) * 330;
      d[o + 3] = Math.min(255, t * 285);
    }
    g.putImageData(im, 0, 0);
    // the worst spots, for the overview call-outs
    clusters = [];
    const tmp = Float32Array.from(h.d);
    for (let q = 0; q < 3; q++) {
      let bi = -1, bv = 2.5;
      for (let i = 0; i < tmp.length; i++) if (tmp[i] > bv) { bv = tmp[i]; bi = i; }
      if (bi < 0) break;
      const x = h.x + ((bi % h.w) + 0.5) * HEAT_CELL, y = h.y + (((bi / h.w) | 0) + 0.5) * HEAT_CELL;
      let cnt = 0;
      for (const c of crashes) if (c.k === 'w' && (c.x / 10 - x) ** 2 + (c.y / 10 - y) ** 2 < 400) cnt++;
      const R = 34 / HEAT_CELL;
      for (let yy = 0; yy < h.h; yy++) for (let xx = 0; xx < h.w; xx++) if ((xx - (bi % h.w)) ** 2 + (yy - ((bi / h.w) | 0)) ** 2 < R * R) tmp[yy * h.w + xx] = 0;
      if (cnt >= 5 && (q === 0 || cnt > clusters[0]?.count * 0.2)) clusters.push({ x, y, count: cnt, label: `${cnt} WRECKED HERE` });
    }
  }

  /* ------------------------------------------------------------ run state */
  const trailP = new Trail(170), trailG = new Trail(140), trailX = [];
  let clock = 0, camSnap = true;
  const cam = { x: 0, y: 0, a: 0, av: 0, z: 0, zv: 0, kick: 0, ay: 0.62, side: 0, sv: 0 };
  let trauma = 0, flash = 0, flashX = 0, flashY = 0, boostCi = 4, finishFlash = 0, padFlash = 0, tierPop = 0, tierPopCi = 0;
  const cpFlash = [0, 0];
  const wheel = { on: false, lx: 0, ly: 0, rx: 0, ry: 0 };
  let attractS = -1;
  // particles (struct of arrays): kind 1 spark, 2 debris, 3 smoke, 4 dust
  const pk = new Uint8Array(PART_CAP);
  const [pxA, pyA, pvx, pvy, plife, pmax, psize, prot] = Array.from({ length: 8 }, () => new Float32Array(PART_CAP));
  let pHead = 0, smokeAcc = 0;

  function resetRun() {
    trailP.clear(); trailG.clear();
    for (const t of trailX) t.clear();
    pk.fill(0);
    trauma = flash = finishFlash = padFlash = tierPop = 0;
    cpFlash[0] = cpFlash[1] = 0;
    cam.kick = 0; boostCi = 4;
    wheel.on = false;
    camSnap = true;
  }
  function emit(kind, x, y, vx, vy, life, size) {
    const i = pHead;
    pHead = (pHead + 1) % PART_CAP;
    pk[i] = kind; pxA[i] = x; pyA[i] = y; pvx[i] = vx; pvy[i] = vy; plife[i] = pmax[i] = life; psize[i] = size; prot[i] = rnd() * TAU;
  }

  function handleEvents(events, car) {
    if (!events) return;
    const low = quality === 'low' ? 0.5 : 1;
    for (let q = 0; q < events.length; q++) {
      const e = events[q];
      switch (e.t) {
        case 'cp': if (e.i < 2) cpFlash[e.i] = 1; break;
        case 'finish': finishFlash = 1; cam.kick = Math.max(cam.kick, 0.5); break;
        case 'boost': {
          boostCi = clamp(e.tier | 0, 0, 3) || 4;
          cam.kick = Math.max(cam.kick, 0.35 + 0.22 * (e.tier | 0));
          break;
        }
        case 'pad': boostCi = 4; padFlash = 1; cam.kick = Math.max(cam.kick, 0.7); break;
        case 'tier': tierPop = 1; tierPopCi = clamp(e.tier | 0, 0, 3); break;
        case 'scrape': {
          trauma = Math.min(1, trauma + 0.18);
          const n = 14 * low, vx = car ? car.vx : 0, vy = car ? car.vy : 0;
          for (let i = 0; i < n; i++) {
            const a = rnd() * TAU, s = 3 + rnd() * 10, f = 0.25 + rnd() * 0.6;
            emit(1, e.x, e.y, vx * f + Math.cos(a) * s, vy * f + Math.sin(a) * s, 0.25 + rnd() * 0.35, 1);
          }
          break;
        }
        case 'wreck': {
          trauma = 1; flash = 1; flashX = e.x; flashY = e.y;
          const h = e.h || 0;
          for (let i = 0; i < 46 * low; i++) {
            const a = rnd() * TAU, s = 6 + rnd() * 26;
            emit(1, e.x, e.y, Math.cos(a) * s - Math.cos(h) * 4, Math.sin(a) * s - Math.sin(h) * 4, 0.3 + rnd() * 0.6, 1.5);
          }
          for (let i = 0; i < 16 * low; i++) {
            const a = rnd() * TAU, s = 3 + rnd() * 13;
            emit(2, e.x, e.y, Math.cos(a) * s, Math.sin(a) * s, 0.9 + rnd() * 0.9, 0.35 + rnd() * 0.6);
          }
          for (let i = 0; i < 10 * low; i++) {
            const a = rnd() * TAU, s = 1 + rnd() * 5;
            emit(3, e.x, e.y, Math.cos(a) * s, Math.sin(a) * s, 0.9 + rnd() * 0.8, 3 + rnd() * 2.5);
          }
          break;
        }
      }
    }
  }

  /* ------------------------------------------------------------ per-frame simulation of effects */
  function trailFor(trail, car, isGhost, dt) {
    if (car.wrecked) return;
    const sp = car.speed || 0;
    if (sp < 1.5) return;
    const boosting = car.boost > 0, tier = car.drifting ? car.chargeTier | 0 : 0;
    if (isGhost) trail.add(car, clock, boosting ? 0.35 : car.drifting ? 0.15 : 0, clamp(sp / 28, 0.35, 1) * (boosting ? 1.25 : 1), 5);
    else {
      const ci = boosting ? boostCi : car.drifting ? tier : 0;
      const w = boosting ? 0.62 : car.drifting ? 0.14 + tier * 0.2 : 0;
      trail.add(car, clock, w, clamp(sp / 30, 0.3, 1) * (boosting ? 1.35 : car.drifting ? 1.1 : 0.72), ci);
    }
  }
  function layRubber(car, dt) {
    const hard = !car.wrecked && car.speed > 6 && (car.drifting || Math.abs(car.slip) > 0.2);
    const on = hard || (car.wrecked && car.speed > 3);
    const c = Math.cos(car.heading), s = Math.sin(car.heading), bx = car.x - c * 1.5, by = car.y - s * 1.5;
    const lx = bx + s * 0.78, ly = by - c * 0.78, rx = bx - s * 0.78, ry = by + c * 0.78;
    if (!on) { wheel.on = false; return; }
    const d2 = (lx - wheel.lx) ** 2 + (ly - wheel.ly) ** 2;
    if (wheel.on && d2 < 0.3) return;
    if (wheel.on && d2 < 64) {
      const a = Math.round(clamp(3.5 + Math.abs(car.slip) * 9, 3, 10) * (car.surface ? 0.55 : 1));
      addSkid(wheel.lx, wheel.ly, lx, ly, a);
      addSkid(wheel.rx, wheel.ry, rx, ry, a);
    }
    wheel.on = true; wheel.lx = lx; wheel.ly = ly; wheel.rx = rx; wheel.ry = ry;
  }
  function addSkid(x0, y0, x1, y1, a) {
    const o = skidHead * 5;
    skid[o] = x0; skid[o + 1] = y0; skid[o + 2] = x1; skid[o + 3] = y1; skid[o + 4] = a;
    skidHead = (skidHead + 1) % SKID_CAP;
    if (skidLen < SKID_CAP) skidLen++;
    tilesAround(x1, y1, 0.5, (t) => { if (t.mark && !t.markDirty) strokeSkid(t.mg, o); else t.markDirty = true; });
  }
  function carEffects(car, dt) {
    const moving = car.speed > 8 && !car.wrecked;
    if (moving && (car.drifting || car.surface === 1)) {
      smokeAcc += dt * (quality === 'low' ? 14 : car.surface ? 34 : 26);
      while (smokeAcc > 1) {
        smokeAcc -= 1;
        const side = rnd() < 0.5 ? -1 : 1, c = Math.cos(car.heading), s = Math.sin(car.heading);
        emit(car.surface ? 4 : 3, car.x - c * 1.7 - s * side * 0.9, car.y - s * 1.7 + c * side * 0.9,
          car.vx * 0.16 + (rnd() - 0.5) * 3, car.vy * 0.16 + (rnd() - 0.5) * 3, 0.4 + rnd() * 0.4, 1.3 + rnd());
      }
    }
    if (car.wrecked && rnd() < dt * 16) emit(3, car.x, car.y, (rnd() - 0.5) * 2, (rnd() - 0.5) * 2 - 1, 1 + rnd(), 2 + rnd() * 2);
  }
  function stepParticles(dt) {
    for (let i = 0; i < PART_CAP; i++) {
      if (!pk[i]) continue;
      if ((plife[i] -= dt) <= 0) { pk[i] = 0; continue; }
      const drag = Math.exp(-dt * (pk[i] === 1 ? 2.6 : pk[i] === 2 ? 3 : 1.8));
      pvx[i] *= drag; pvy[i] *= drag;
      pxA[i] += pvx[i] * dt; pyA[i] += pvy[i] * dt;
      if (pk[i] === 2) prot[i] += dt * 9;
    }
  }

  /* ------------------------------------------------------------ view transform */
  let mA = 1, mB = 0, mE = 0, mF = 0, vS = 1, vX = 0, vY = 0, vR = 1e9;
  function setView(cx, cy, rot, scale, ax, ay) { // world (cx,cy) lands on backing px (ax,ay)
    const c = Math.cos(rot) * scale, s = Math.sin(rot) * scale;
    mA = c; mB = s; vS = scale;
    mE = ax - (c * cx - s * cy); mF = ay - (s * cx + c * cy);
    // world position of the screen centre + covering radius, for culling
    const dx = (W / 2 - mE) / scale, dy = (H / 2 - mF) / scale, cr = c / scale, sr = s / scale;
    vX = cr * dx + sr * dy; vY = -sr * dx + cr * dy;
    vR = Math.sqrt(W * W + H * H) / 2 / scale;
  }
  const useWorld = () => ctx.setTransform(mA, mB, -mB, mA, mE, mF);
  const useScreen = () => ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const sx = (x, y) => (mA * x - mB * y + mE) / dpr;
  const sy = (x, y) => (mB * x + mA * y + mF) / dpr;
  // rotated-rect visibility test for a circle
  function visible(x, y, r) {
    const X = mA * x - mB * y + mE, Y = mB * x + mA * y + mF, R = r * vS;
    return X > -R && X < W + R && Y > -R && Y < H + R;
  }

  function damp(cur, vel, target, omega, dt) { // critically damped spring, exact step → out[0], out[1]
    const d = cur - target, tmp = (vel + omega * d) * dt, e = Math.exp(-omega * dt);
    dampV = (vel - omega * tmp) * e;
    return target + (d + tmp) * e;
  }
  let dampV = 0;

  function chaseCamera(car, dt, north) {
    const portrait = cssH >= cssW, sp = car.speed || 0, f = clamp(sp / 46, 0, 1.25);
    let target = cam.a;
    if (!car.wrecked) {
      const v = sp > 3 ? Math.atan2(car.vy, car.vx) : car.heading;
      target = v;
      if (T && car.idx >= 0 && sp > 3) { // lean a little toward where the road goes, so corners open up early
        const j = mod(car.idx + Math.round((8 + sp * 0.45) / T.step));
        target = v + clamp(wrap(Math.atan2(T.ty[j], T.tx[j]) - v), -1, 1) * 0.34;
      }
    }
    // metres visible ahead of the car; fewer in landscape, where height is scarce
    const ahead = (portrait ? 70 : clamp(40 + cssH * 0.03, 48, 70)) * (1 + 0.2 * f) + cam.kick * (reduced ? 1.5 : 7);
    const ay = (portrait ? 0.62 : 0.66) + 0.08 * f;
    let z = (cssH * ay) / ahead;
    z = Math.min(z, cssW / 40); // never narrower than ~40 m
    // slide the frame sideways toward where the road goes, so a hairpin is not hidden off the edge
    let side = 0;
    if (T && car.idx >= 0) {
      const j = mod(car.idx + Math.round((24 + sp * 0.75) / T.step)), ca = Math.cos(target), sa = Math.sin(target);
      side = clamp(((T.cy[j] - car.y) * ca - (T.cx[j] - car.x) * sa) * z * 0.6, -cssW * (portrait ? 0.24 : 0.16), cssW * (portrait ? 0.24 : 0.16));
    }
    if (camSnap) {
      cam.a = target; cam.av = 0; cam.z = z; cam.zv = 0; cam.ay = ay; cam.side = side; cam.sv = 0; camSnap = false;
    } else {
      const rel = wrap(cam.a - target);
      const nr = damp(rel, cam.av, 0, 7.5, dt);
      cam.av = dampV; cam.a = wrap(target + nr);
      cam.z = damp(cam.z, cam.zv, z, 4.5, dt); cam.zv = dampV;
      cam.side = damp(cam.side, cam.sv, side, 3.2, dt); cam.sv = dampV;
      cam.ay += (ay - cam.ay) * (1 - Math.exp(-dt * 3));
    }
    cam.x = car.x; cam.y = car.y;
    let ox = 0, oy = 0, rj = 0;
    if (trauma > 0 && !reduced) {
      const t2 = trauma * trauma, q = clock * 34;
      ox = (Math.sin(q * 1.3) + Math.sin(q * 2.7)) * 7 * t2 * dpr; oy = (Math.cos(q * 1.7) + Math.sin(q * 2.2)) * 7 * t2 * dpr;
      rj = Math.sin(q * 1.1) * 0.018 * t2;
    }
    if (north) {
      const lx = clamp(car.vx * 0.42, -20, 20), ly = clamp(car.vy * 0.42, -20, 20);
      setView(cam.x + lx, cam.y + ly, rj, cam.z * dpr * 0.8, W / 2 + ox, H / 2 + oy);
    } else setView(cam.x, cam.y, -cam.a - Math.PI / 2 + rj, cam.z * dpr, W / 2 - cam.side * dpr + ox, H * cam.ay + oy);
  }

  function attractCamera(lead, dt) {
    const n = T.n;
    let s;
    if (lead && lead.idx >= 0) {
      s = lead.idx;
      if (attractS < 0) attractS = s;
      let d = s - attractS;
      d -= Math.round(d / n) * n;
      if (Math.abs(d) > 120 / T.step) attractS = s;
      else attractS += d * (1 - Math.exp(-dt * 2.2));
    } else {
      if (attractS < 0) attractS = 0;
      attractS += (15 * dt) / T.step;
    }
    attractS = ((attractS % n) + n) % n;
    const i0 = Math.floor(attractS), f = attractS - i0, a = mod(i0), b = mod(i0 + 1), la = mod(i0 + Math.round(16 / T.step));
    const x = T.cx[a] + (T.cx[b] - T.cx[a]) * f, y = T.cy[a] + (T.cy[b] - T.cy[a]) * f;
    const tgt = Math.atan2(T.ty[la], T.tx[la]) + Math.sin(clock * 0.13) * 0.5;
    if (camSnap) { cam.a = tgt; cam.av = 0; cam.x = x; cam.y = y; camSnap = false; }
    const rel = wrap(cam.a - tgt), nr = damp(rel, cam.av, 0, 1.5, dt);
    cam.av = dampV; cam.a = wrap(tgt + nr);
    const k = 1 - Math.exp(-dt * 5);
    cam.x += (x - cam.x) * k; cam.y += (y - cam.y) * k;
    const z = Math.max(cssH / 105, cssW / 125) * (1 + Math.sin(clock * 0.21) * 0.07);
    cam.z = z; cam.zv = 0;
    setView(cam.x, cam.y, -cam.a - Math.PI / 2, z * dpr, W / 2, H * 0.6);
  }

  /* ------------------------------------------------------------ world drawing */
  function drawTrack() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);
    if (!T) return;
    useWorld();
    ctx.drawImage(ground.c, ground.x, ground.y, ground.w, ground.h);
    const half = TILE_M / 2, R = TILE_M * 0.71, pm = PAD / PPM;
    let built = 0;
    for (let i = 0; i < trackTiles.length; i++) {
      const t = trackTiles[i], x = tx0 + t.c * TILE_M, y = ty0 + t.r * TILE_M;
      if (!visible(x + half, y + half, R)) continue;
      if (!t.base) { buildBase(t); built++; }
      ctx.drawImage(t.base, x - pm, y - pm, TILE_M + pm * 2, TILE_M + pm * 2);
    }
    if (heatDirty) refreshHeat();
    if (crashes.length) {
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = 0.55;
      ctx.drawImage(heat.canvas, heat.x, heat.y, heat.w * HEAT_CELL, heat.h * HEAT_CELL);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }
    for (let i = 0; i < trackTiles.length; i++) {
      const t = trackTiles[i], x = tx0 + t.c * TILE_M, y = ty0 + t.r * TILE_M;
      if ((!t.mark && !t.markDirty) || !visible(x + half, y + half, R)) continue;
      ensureMark(t);
      ctx.drawImage(t.mark, PAD, PAD, TILE_M * PPM, TILE_M * PPM, x, y, TILE_M, TILE_M);
    }
    // bake the remaining tiles one per frame, before the car gets there
    while (!built && prefetch < trackTiles.length) {
      const t = trackTiles[prefetch++];
      if (!t.base) { buildBase(t); built++; }
    }
    useWorld();
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      if (!visible(c.x, c.y, c.r)) continue;
      const h = c.has;
      if (h.dash) { ctx.fillStyle = 'rgba(190,205,240,.34)'; ctx.fill(c.dash); }
      if (h.warn) { ctx.fillStyle = 'rgba(255,196,170,.62)'; ctx.fill(c.warn); }
      if (h.kerb) { ctx.fillStyle = '#c9d2e6'; ctx.fill(c.kerbA); ctx.fillStyle = sAccent.mid; ctx.fill(c.kerbB); }
      if (h.chevA) { ctx.fillStyle = sAccent.line; ctx.fill(c.chevA); }
      if (h.chevB) { ctx.fillStyle = '#ff6a4d'; ctx.fill(c.chevB); }
      ctx.lineWidth = 0.3; ctx.strokeStyle = sAccent.line; ctx.stroke(c.edge);
      ctx.lineWidth = 0.5; ctx.strokeStyle = '#8b96b0'; ctx.stroke(c.wall);
      if (h.post) { ctx.fillStyle = sAccent.hi; ctx.fill(c.post); }
    }
  }

  function gate(i, thick, style, alpha, bloom) {
    if (!visible(T.cx[i], T.cy[i], 26)) return;
    const h = T.hw[i], nx = T.nx[i], ny = T.ny[i], x = T.cx[i], y = T.cy[i];
    ctx.strokeStyle = style;
    if (bloom > 0.01) {
      ctx.globalCompositeOperation = 'lighter';
      const w = 1.6 + bloom * 3.2;
      ctx.save();
      ctx.transform(T.tx[i], T.ty[i], nx, ny, x, y);
      ctx.globalAlpha = Math.min(0.85, bloom * 0.42);
      ctx.drawImage(i ? barAccent : BAR_WHITE, -w, -h - 0.6, w * 2, h * 2 + 1.2);
      ctx.restore();
      ctx.globalCompositeOperation = 'source-over';
    }
    ctx.globalAlpha = alpha;
    ctx.lineWidth = thick;
    ctx.beginPath(); ctx.moveTo(x + nx * h, y + ny * h); ctx.lineTo(x - nx * h, y - ny * h); ctx.stroke();
    ctx.globalAlpha = 1;
  }
  function drawGates() {
    for (let q = 0; q < T.checkpoints.length; q++) gate(T.checkpoints[q], 0.22, sAccent.hi, 0.5 + 0.5 * cpFlash[q], 0.35 + cpFlash[q] * 2.2);
    gateFinish();
  }
  function gateFinish() {
    if (!visible(T.cx[0], T.cy[0], 26)) return;
    gate(0, 0.3, '#ffffff', 0.95, 0.9 + finishFlash * 2.5);
    // two rows of light squares behind the line
    const h = T.hw[0], n = 10, cw = (h * 2) / n;
    ctx.save();
    ctx.transform(T.tx[0], T.ty[0], T.nx[0], T.ny[0], T.cx[0], T.cy[0]);
    ctx.beginPath();
    for (let q = 0; q < n; q++) ctx.rect(-0.35 - (q & 1 ? 1 : 2) * 1.05, -h + q * cw, 1.05, cw);
    ctx.fillStyle = 'rgba(236,241,255,.82)'; ctx.fill();
    ctx.restore();
  }
  function drawPads() {
    for (let q = 0; q < T.pads.length; q++) {
      const p = T.pads[q];
      if (!visible(p.x, p.y, 10)) continue;
      ctx.save();
      ctx.translate(p.x, p.y); ctx.rotate(p.heading);
      const L = p.halfLen, B = p.halfWid, n = 4, sp = (L * 2) / n, ph = (clock * 2.6) % 1;
      ctx.beginPath(); ctx.rect(-L, -B, L * 2, B * 2); ctx.clip();
      ctx.globalCompositeOperation = 'lighter';
      for (let k = -1; k <= n; k++) {
        const x = -L + (k + ph) * sp, a = clamp(0.35 + 0.65 * ((x + L) / (2 * L)), 0.25, 1);
        ctx.globalAlpha = a;
        ctx.fillStyle = sAccent.hi;
        ctx.beginPath();
        ctx.moveTo(x + 1.3, 0); ctx.lineTo(x, B * 0.92); ctx.lineTo(x - 0.85, B * 0.92); ctx.lineTo(x + 0.45, 0); ctx.lineTo(x - 0.85, -B * 0.92); ctx.lineTo(x, -B * 0.92);
        ctx.closePath(); ctx.fill();
      }
      ctx.restore();
      ctx.save();
      ctx.translate(p.x, p.y); ctx.rotate(p.heading);
      ctx.strokeStyle = sAccent.solid; ctx.lineWidth = 0.18;
      ctx.beginPath(); ctx.moveTo(-L, -B); ctx.lineTo(L, -B); ctx.moveTo(-L, B); ctx.lineTo(L, B); ctx.stroke();
      ctx.restore();
      if (padFlash > 0.02) { ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = padFlash * 0.5; ctx.drawImage(glowAccent, p.x - 9, p.y - 9, 18, 18); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; }
    }
  }

  // Trails are additive ribbons whose quads share edges exactly, so the joints never bead or gap.
  // Runs of equal colour/alpha are batched into one fill.
  const live = { lx: 0, ly: 0, rx: 0, ry: 0, nx: 0, ny: 0, ok: false };
  function trailBand(tr, which, half, gain, solid) {
    const n = tr.len, cap = tr.cap;
    let key = -1, open = false;
    const start = tr.head - n + cap;
    for (let q = 1; q < n + (live.ok ? 1 : 0); q++) {
      const j = (start + q - 1) % cap, head = q === n, i = head ? j : (start + q) % cap;
      if (!head && tr.brk[i]) continue;
      const age = (clock - tr.t[i]) / TRAIL_LIFE;
      if (age >= 1) continue;
      const ci = solid >= 0 ? solid : tr.ci[i], f = 1 - age;
      const lv = Math.min(LEVELS, Math.round(f * Math.sqrt(f) * tr.e[i] * gain * LEVELS));
      if (lv <= 0) continue;
      const k = ci * 128 + lv;
      if (k !== key) {
        if (open) ctx.fill();
        ctx.fillStyle = PAL[ci][lv];
        ctx.beginPath(); open = true; key = k;
      }
      const lx0 = tr.lx[j], ly0 = tr.ly[j], rx0 = tr.rx[j], ry0 = tr.ry[j], nx0 = tr.nx[j], ny0 = tr.ny[j];
      const S = head ? live : null;
      const lx1 = S ? S.lx : tr.lx[i], ly1 = S ? S.ly : tr.ly[i], rx1 = S ? S.rx : tr.rx[i], ry1 = S ? S.ry : tr.ry[i], nx1 = S ? S.nx : tr.nx[i], ny1 = S ? S.ny : tr.ny[i];
      if (which === 0) { // sheet spanning both tail lights
        const w0 = half + tr.w[j] * 1.1, w1 = half + tr.w[i] * 1.1;
        const mx0 = (lx0 + rx0) / 2, my0 = (ly0 + ry0) / 2, mx1 = (lx1 + rx1) / 2, my1 = (ly1 + ry1) / 2;
        ctx.moveTo(mx0 + nx0 * w0, my0 + ny0 * w0); ctx.lineTo(mx1 + nx1 * w1, my1 + ny1 * w1);
        ctx.lineTo(mx1 - nx1 * w1, my1 - ny1 * w1); ctx.lineTo(mx0 - nx0 * w0, my0 - ny0 * w0); ctx.closePath();
      } else {
        const w0 = half + tr.w[j] * 0.34, w1 = half + tr.w[i] * 0.34;
        ctx.moveTo(lx0 + nx0 * w0, ly0 + ny0 * w0); ctx.lineTo(lx1 + nx1 * w1, ly1 + ny1 * w1);
        ctx.lineTo(lx1 - nx1 * w1, ly1 - ny1 * w1); ctx.lineTo(lx0 - nx0 * w0, ly0 - ny0 * w0); ctx.closePath();
        ctx.moveTo(rx0 + nx0 * w0, ry0 + ny0 * w0); ctx.lineTo(rx1 + nx1 * w1, ry1 + ny1 * w1);
        ctx.lineTo(rx1 - nx1 * w1, ry1 - ny1 * w1); ctx.lineTo(rx0 - nx0 * w0, ry0 - ny0 * w0); ctx.closePath();
      }
    }
    if (open) ctx.fill();
  }
  function drawTrail(tr, car, isGhost) {
    if (tr.len < 1) return;
    live.ok = false;
    if (car && !car.wrecked && car.speed > 1.5) {
      const c = Math.cos(car.heading), s = Math.sin(car.heading), bx = car.x - c * 2.1, by = car.y - s * 2.1;
      if ((car.x - tr.px) ** 2 + (car.y - tr.py) ** 2 < 25) {
        live.lx = bx + s * 0.8; live.ly = by - c * 0.8; live.rx = bx - s * 0.8; live.ry = by + c * 0.8;
        live.nx = car.vy / car.speed; live.ny = -car.vx / car.speed; live.ok = true;
      }
    }
    ctx.globalCompositeOperation = 'lighter';
    if (isGhost) {
      trailBand(tr, 0, 1.25, 0.12, -1);
      trailBand(tr, 0, 0.6, 0.16, -1);
      trailBand(tr, 1, 0.09, 0.5, -1);
    } else {
      if (quality === 'high') trailBand(tr, 0, 1.7, 0.09, -1);
      trailBand(tr, 0, 0.95, 0.2, -1);
      trailBand(tr, 1, 0.24, 0.42, -1);
      trailBand(tr, 1, 0.1, 0.85, -1);
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  function drawPlayer(car) {
    const boosting = car.boost > 0, tier = car.chargeTier | 0;
    const c = Math.cos(car.heading), s = Math.sin(car.heading);
    // lights on the ground
    ctx.globalCompositeOperation = 'lighter';
    if (!car.wrecked) {
      ctx.save();
      ctx.translate(car.x, car.y); ctx.rotate(car.heading);
      ctx.drawImage(BEAM, 1.6, -11, 33, 22);
      ctx.restore();
      const g = boosting ? (boostCi === 4 ? glowAccent : GLOW_TIER[boostCi]) : car.drifting ? GLOW_TIER[tier] : null;
      if (g) {
        const r = boosting ? 5.4 : 3.2 + tier * 0.9 + tierPop * 3;
        ctx.globalAlpha = boosting ? 0.8 : 0.4 + tier * 0.13;
        ctx.drawImage(g, car.x - c * 2 - r, car.y - s * 2 - r, r * 2, r * 2);
        ctx.globalAlpha = 1;
      }
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.save();
    ctx.translate(car.x, car.y); ctx.rotate(car.heading); ctx.scale(CAR_SX * carK, CAR_SY * carK);
    ctx.fillStyle = 'rgba(2,3,7,.62)'; ctx.fill(CAR_SHADOW);
    ctx.fillStyle = car.wrecked ? '#596072' : '#f7f9ff'; ctx.fill(CAR_BODY);
    ctx.fillStyle = car.wrecked ? '#30343f' : sAccent.solid; ctx.fill(CAR_STRIPE);
    ctx.fillStyle = '#0b1020'; ctx.fill(CAR_GLASS);
    if (!car.wrecked) {
      ctx.fillStyle = boosting ? '#fff6dc' : car.drifting && tier > 0 ? PAL[tier][LEVELS] : '#ff3b3b';
      ctx.fill(CAR_TAIL);
      ctx.fillStyle = '#fffbe8'; ctx.fill(CAR_NOSE);
      if (boosting) { // exhaust flame
        const l = 1.8 + Math.sin(clock * 70) * 0.5 + Math.min(1, car.boost) * 1.6;
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = PAL[boostCi][LEVELS * 0.66 | 0];
        ctx.beginPath(); ctx.moveTo(-1.8, -0.62); ctx.lineTo(-1.8 - l * 1.5, 0); ctx.lineTo(-1.8, 0.62); ctx.closePath(); ctx.fill();
        ctx.fillStyle = PAL[6][LEVELS * 0.92 | 0];
        ctx.beginPath(); ctx.moveTo(-1.8, -0.34); ctx.lineTo(-1.8 - l * 0.8, 0); ctx.lineTo(-1.8, 0.34); ctx.closePath(); ctx.fill();
      }
    }
    ctx.restore();
  }
  function drawGhostCar(g, alpha) {
    if (!visible(g.x, g.y, 8)) return;
    ctx.save();
    ctx.translate(g.x, g.y);
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = alpha * 0.5;
    ctx.drawImage(glowGhost, -5, -5, 10, 10);
    ctx.rotate(g.heading); ctx.scale(CAR_SX * carK, CAR_SY * carK);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = sGhost.fill; ctx.fill(CAR_BODY);
    ctx.lineJoin = 'round';
    ctx.strokeStyle = sGhost.soft; ctx.lineWidth = 0.62; ctx.stroke(CAR_BODY);
    ctx.strokeStyle = sGhost.solid; ctx.lineWidth = 0.19; ctx.stroke(CAR_BODY);
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 0.06; ctx.stroke(CAR_BODY);
    ctx.restore();
  }

  function drawParticles(top) {
    for (let i = 0; i < PART_CAP; i++) {
      const k = pk[i];
      if (!k || (k <= 2) !== top) continue;
      const f = plife[i] / pmax[i], x = pxA[i], y = pyA[i];
      if (k === 1) {
        ctx.strokeStyle = f > 0.6 ? '#fff3cf' : f > 0.3 ? '#ffb347' : '#e2542a';
        ctx.lineWidth = 0.1 + 0.1 * psize[i] * f;
        ctx.globalAlpha = Math.min(1, f * 1.8);
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - pvx[i] * 0.045, y - pvy[i] * 0.045); ctx.stroke();
      } else if (k === 2) {
        const s = psize[i], a = prot[i], c = Math.cos(a) * s, d = Math.sin(a) * s;
        ctx.globalAlpha = Math.min(1, f * 2.5);
        ctx.fillStyle = i % 3 ? '#dfe6f5' : sAccent.solid;
        ctx.beginPath(); ctx.moveTo(x + c, y + d); ctx.lineTo(x - d * 0.6, y + c * 0.6); ctx.lineTo(x - c * 0.7, y - d * 0.7); ctx.closePath(); ctx.fill();
      } else {
        const r = psize[i] * (1 + (1 - f) * 1.5);
        ctx.globalAlpha = f * (k === 3 ? 0.24 : 0.34);
        ctx.drawImage(k === 3 ? SMOKE : DUST, x - r, y - r, r * 2, r * 2);
      }
    }
    ctx.globalAlpha = 1;
  }

  /* ------------------------------------------------------------ screen-space overlays */
  let distKey = NaN, distText = '';
  let spacingOK = false;
  function label(text, x, y, size, color, align, alpha) {
    ctx.font = `600 ${size}px ${FONT}`;
    if (spacingOK) ctx.letterSpacing = '1px';
    ctx.textAlign = align; ctx.textBaseline = 'middle';
    ctx.globalAlpha = alpha;
    ctx.lineJoin = 'round'; ctx.lineWidth = 3.5; ctx.strokeStyle = 'rgba(3,5,10,.85)';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color; ctx.fillText(text, x, y);
    ctx.globalAlpha = 1;
    if (spacingOK) ctx.letterSpacing = '0px';
  }
  spacingOK = 'letterSpacing' in ctx;
  let lblSrc = null, lblUp = '';

  function ghostOverlay(car, ghost, text, safe) {
    if (text !== lblSrc) { lblSrc = text; lblUp = String(text || 'GHOST').toUpperCase(); }
    useScreen();
    const gx = sx(ghost.x, ghost.y), gy = sy(ghost.x, ghost.y), px = car ? sx(car.x, car.y) : cssW / 2, py = car ? sy(car.x, car.y) : cssH / 2;
    const portrait = cssH >= cssW;
    const top = safe?.top ?? (portrait ? 118 : 64), bot = cssH - (safe?.bottom ?? (portrait ? 110 : 40));
    const left = safe?.left ?? 14, right = cssW - (safe?.right ?? 14);
    if (gx > 6 && gx < cssW - 6 && gy > 6 && gy < cssH - 6) {
      const dx = gx - px, dy = gy - py, d = Math.sqrt(dx * dx + dy * dy), len = 2.6 * cam.z;
      // above by default; when the ghost sits right below/behind the player, the tag steps out to the side
      let lx = gx, ly = gy - len - 11, al = 'center', a = 0.95;
      if (d < len * 5 && dy > -len * 0.6) {
        const side = dx >= 0 ? 1 : -1;
        lx = gx + side * (len * 0.8 + 8); ly = gy + 2; al = side > 0 ? 'left' : 'right';
        a = d < len ? 0.55 : 0.95;
      }
      label(lblUp, clamp(lx, 40, cssW - 40), Math.max(12, ly), 13, sGhost.solid, al, a);
      return;
    }
    const cx = (left + right) / 2, cy = clamp(py, top + 40, bot - 40), dx = gx - cx, dy = gy - cy;
    const m = 16;
    const k = Math.min(dx > 0 ? (right - m - cx) / dx : dx < 0 ? (left + m - cx) / dx : 9, dy > 0 ? (bot - m - cy) / dy : dy < 0 ? (top + m - cy) / dy : 9);
    const ax = cx + dx * k, ay = cy + dy * k, an = Math.atan2(dy, dx);
    let gap = car && Number.isFinite(ghost.progress) && Number.isFinite(car.progress) ? ghost.progress - car.progress : NaN;
    const euclid = car ? Math.sqrt((ghost.x - car.x) ** 2 + (ghost.y - car.y) ** 2) : 0;
    const dist = Math.round(Number.isFinite(gap) && Math.abs(gap) > 1 ? gap : euclid);
    if (dist !== distKey) { distKey = dist; distText = Number.isFinite(gap) ? `${Math.abs(dist)} M ${dist >= 0 ? 'AHEAD' : 'BEHIND'}` : `${dist} M`; }
    ctx.save();
    ctx.translate(ax, ay); ctx.rotate(an);
    ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = 0.55; ctx.drawImage(glowGhost, -26, -26, 52, 52);
    ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
    ctx.fillStyle = sGhost.solid; ctx.strokeStyle = 'rgba(3,5,10,.9)'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(12, 0); ctx.lineTo(-7, 8.5); ctx.lineTo(-3, 0); ctx.lineTo(-7, -8.5); ctx.closePath(); ctx.stroke(); ctx.fill();
    ctx.restore();
    const al = ax > cssW * 0.72 ? 'right' : ax < cssW * 0.28 ? 'left' : 'center';
    const lx = al === 'center' ? ax : al === 'right' ? Math.min(ax + 12, cssW - 10) : Math.max(ax - 12, 10);
    const up = Math.sin(an) > 0.3 ? -1 : 1;
    label(lblUp, lx, ay + up * (up < 0 ? 40 : 25), 12, sGhost.solid, al, 0.8);
    label(distText, lx, ay + up * (up < 0 ? 24 : 41), 15, '#ffffff', al, 1);
  }

  function screenFx(car) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(VIGNETTE, 0, 0, W, H);
    if (!car || reduced || quality === 'low' || car.wrecked) return;
    const v = clamp((car.speed - 38) / 19, 0, 1) * 0.55 + (car.boost > 0 ? 0.45 : 0);
    if (v < 0.03) return;
    // light streaks rushing past in the outer thirds
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineWidth = 1.3 * dpr;
    ctx.strokeStyle = car.boost > 0 ? sAccent.hi : '#9fb4e6';
    const span = H * 1.4;
    for (let q = 0; q < 14; q++) {
      const u = ((q * 0.618034) % 1), side = q & 1 ? 1 : -1, x = W / 2 + side * W * (0.33 + u * 0.19);
      const y = ((q * 0.37 * span + clock * (2.2 + u) * H) % span) - H * 0.2, l = H * (0.06 + 0.1 * u) * (0.6 + v);
      ctx.globalAlpha = v * (0.1 + 0.16 * u);
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + side * l * 0.1, y + l); ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  /* ------------------------------------------------------------ overview */
  function pathOf(an) {
    if (!an || !an.px || !an.px.length) return null;
    const p = new Path2D();
    p.moveTo(an.px[0], an.py[0]);
    for (let i = 2; i < an.px.length; i += 2) p.lineTo(an.px[i], an.py[i]);
    return p;
  }
  function setGhostPath(an) { ghostPathObj = an || null; ghostPath = pathOf(an); }

  function buildOverviewLayer(scale) {
    // static world image at (approximately) screen resolution; rebuilt when decals or size change
    const b = T.bounds, m = 46, w = b.maxX - b.minX + m * 2, h = b.maxY - b.minY + m * 2;
    scale = Math.min(scale, 2800 / Math.max(w, h));
    const c = mkCanvas(w * scale, h * scale), g = c.getContext('2d');
    g.setTransform(scale, 0, 0, scale, -(b.minX - m) * scale, -(b.minY - m) * scale);
    g.lineJoin = 'round';
    g.globalCompositeOperation = 'lighter';
    for (const p of posts) { g.globalAlpha = 0.16; g.drawImage(glowAccent, p.x - 13, p.y - 13, 26, 26); }
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = '#151922'; g.fill(ring.wall, 'evenodd');
    g.fillStyle = '#323c52'; g.fill(ring.tarmac, 'evenodd');
    const px = 1 / scale;
    g.lineWidth = Math.max(0.5, 1.1 * dpr * px); g.strokeStyle = '#8e9ab6'; g.stroke(ring.wall);
    g.lineWidth = Math.max(0.35, 0.9 * dpr * px); g.strokeStyle = sAccent.mid; g.stroke(ring.tarmac);
    if (crashes.length) {
      if (heatDirty) refreshHeat();
      g.globalCompositeOperation = 'source-over';
      g.globalAlpha = 0.5;
      g.drawImage(heat.canvas, heat.x, heat.y, heat.w * HEAT_CELL, heat.h * HEAT_CELL);
      g.globalCompositeOperation = 'lighter';
      g.globalAlpha = 0.55;
      g.drawImage(heat.canvas, heat.x, heat.y, heat.w * HEAT_CELL, heat.h * HEAT_CELL);
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
      // one broad ember glow per hot corner, scaled by how much of the damage happened there
      g.globalCompositeOperation = 'lighter';
      for (const c of clusters) {
        const q = 26 + 22 * (c.count / clusters[0].count);
        g.globalAlpha = 0.28 + 0.34 * (c.count / clusters[0].count);
        g.drawImage(GLOW_FIRE, c.x - q, c.y - q, q * 2, q * 2);
      }
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
      // individual marks as plain chalk crosses / ticks, legible at map scale
      const s = Math.max(0.85, 2.1 * dpr * px);
      g.lineCap = 'round';
      for (const k of ['s', 'w']) {
        g.beginPath();
        for (const o of crashes) {
          if (o.k !== k || o._n > 4) continue;
          const x = o.x / 10, y = o.y / 10;
          if (k === 'w') { g.moveTo(x - s, y - s); g.lineTo(x + s, y + s); g.moveTo(x + s, y - s); g.lineTo(x - s, y + s); }
          else { const a = (o.h * Math.PI) / 180, c2 = Math.cos(a) * s, s2 = Math.sin(a) * s; g.moveTo(x - c2, y - s2); g.lineTo(x + c2, y + s2); }
        }
        g.lineWidth = (k === 'w' ? 1 : 0.8) * dpr * px;
        g.strokeStyle = k === 'w' ? 'rgba(255,240,226,.8)' : 'rgba(190,200,222,.42)';
        g.stroke();
      }
    }
    ov.c = c; ov.x = b.minX - m; ov.y = b.minY - m; ov.w = w; ov.h = h;
  }

  function overview(f) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = BG; ctx.fillRect(0, 0, W, H);
    if (!T) return;
    const s = f.safe || {}, pad = Math.max(18, Math.min(cssW, cssH) * 0.055);
    const L = (s.left ?? 0) + pad, Rr = (s.right ?? 0) + pad, Tp = (s.top ?? 0) + pad, B = (s.bottom ?? 0) + pad;
    const aw = Math.max(40, cssW - L - Rr) * dpr, ah = Math.max(40, cssH - Tp - B) * dpr;
    const b = T.bounds, w = b.maxX - b.minX, h = b.maxY - b.minY;
    const z0 = Math.min(aw / w, ah / h), z1 = Math.min(aw / h, ah / w), turn = z1 > z0 * 1.04;
    const fit = turn ? z1 : z0;
    if (!ov || ov.rev !== decalRev || Math.abs(ov.fit / fit - 1) > 0.02) { ov = { rev: decalRev, fit }; buildOverviewLayer(fit); }
    const br = reduced ? 0 : 1, z = fit * (0.985 + 0.012 * Math.sin(clock * 0.35) * br), rot = (turn ? -Math.PI / 2 : 0) + Math.sin(clock * 0.19) * 0.012 * br;
    setView((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, rot, z, L * dpr + aw / 2, Tp * dpr + ah / 2);
    cam.z = z / dpr;
    useWorld();
    ctx.drawImage(ground.c, ground.x, ground.y, ground.w, ground.h);
    ctx.drawImage(ov.c, ov.x, ov.y, ov.w, ov.h);
    const px = dpr / z; // one css px in metres
    // start line and direction of travel
    ctx.lineCap = 'butt'; ctx.lineJoin = 'round';
    gate(0, 2.2 * px, '#ffffff', 1, 0);
    for (const q of T.checkpoints) gate(q, 1 * px, sAccent.hi, 0.7, 0);
    ctx.fillStyle = '#fff';
    {
      const o = T.hw[0] + T.shoulder + 7 * px, x = T.cx[0] + T.nx[0] * o, y = T.cy[0] + T.ny[0] * o, tx = T.tx[0] * px, ty = T.ty[0] * px, nx = T.nx[0] * px, ny = T.ny[0] * px;
      ctx.beginPath(); ctx.moveTo(x + tx * 9, y + ty * 9); ctx.lineTo(x + nx * 4.5, y + ny * 4.5); ctx.lineTo(x - nx * 4.5, y - ny * 4.5); ctx.closePath(); ctx.fill();
    }
    if (f.playerPath !== playerPathObj) { playerPathObj = f.playerPath || null; playerPath = pathOf(playerPathObj); }
    ctx.globalCompositeOperation = 'lighter';
    if (playerPath) {
      ctx.strokeStyle = sAccent.soft; ctx.lineWidth = 6 * px; ctx.stroke(playerPath);
      ctx.strokeStyle = sAccent.solid; ctx.lineWidth = 2.4 * px; ctx.stroke(playerPath);
      ctx.strokeStyle = 'rgba(255,255,255,.4)'; ctx.lineWidth = 0.8 * px; ctx.stroke(playerPath);
    }
    if (ghostPath) { // dashed over the player's line, so both stay readable where they coincide
      ctx.strokeStyle = sGhost.soft; ctx.lineWidth = 5 * px; ctx.stroke(ghostPath);
      ctx.globalCompositeOperation = 'source-over';
      if (playerPath) ctx.setLineDash([7 * px, 7 * px]);
      ctx.strokeStyle = sGhost.solid; ctx.lineWidth = 1.9 * px; ctx.stroke(ghostPath);
      ctx.setLineDash([]);
      ctx.globalCompositeOperation = 'lighter';
    }
    if (f.extras) for (const e of f.extras) if (e) dot(e, glowGhost, sGhost.solid, 3 * px);
    if (f.ghost) dot(f.ghost, glowGhost, sGhost.solid, 4 * px);
    if (f.car) dot(f.car, GLOW_WHITE, '#fff', 4.5 * px);
    ctx.globalCompositeOperation = 'source-over';
    if (f.callouts !== false && clusters.length) drawCallouts(s);
  }
  function dot(c, g, col, r) {
    ctx.globalAlpha = 0.9; ctx.drawImage(g, c.x - r * 4, c.y - r * 4, r * 8, r * 8);
    ctx.globalAlpha = 1; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(c.x, c.y, r, 0, TAU); ctx.fill();
  }
  function drawCallouts(s) {
    useScreen();
    const L = (s.left ?? 0) + 8, Rr = cssW - (s.right ?? 0) - 8, Tp = (s.top ?? 0) + 8, B = cssH - (s.bottom ?? 0) - 8;
    for (let q = 0; q < clusters.length; q++) {
      const c = clusters[q], x = sx(c.x, c.y), y = sy(c.x, c.y), r = 15 + 2 * Math.sin(clock * 2.4 + q), size = q ? 13 : 16;
      ctx.strokeStyle = q ? 'rgba(255,190,140,.8)' : '#ffe2bd'; ctx.lineWidth = q ? 1.2 : 1.8;
      ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.stroke();
      if (c.lw !== size) { ctx.font = `600 ${size}px ${FONT}`; c.tw = ctx.measureText(c.label).width + c.label.length; c.lw = size; }
      if (c.pos === undefined || c.vw !== cssW || c.vh !== cssH || c.vs !== s.bottom) { // pick the corner that covers least track
        let best = 1e9;
        c.vw = cssW; c.vh = cssH; c.vs = s.bottom;
        for (let k = 0; k < 4; k++) {
          const dx = k & 1 ? -1 : 1, dy = k & 2 ? 1 : -1, x0 = x + dx * 22 + (dx < 0 ? -c.tw : 0), y0 = y + dy * 27;
          let cost = Math.max(0, L - x0) + Math.max(0, x0 + c.tw - Rr) + 3 * Math.max(0, Tp - y0 + 10) + 3 * Math.max(0, y0 + 10 - B);
          for (let i = 0; i < T.n; i += 5) {
            const X = sx(T.cx[i], T.cy[i]), Y = sy(T.cx[i], T.cy[i]);
            if (X > x0 - 8 && X < x0 + c.tw + 8 && Y > y0 - 15 && Y < y0 + 15) cost += 9;
          }
          for (let p = 0; p < q; p++) if (Math.abs(clusters[p].ty - y0) < 24 && Math.abs(clusters[p].cx - x0 - c.tw / 2) < (clusters[p].tw + c.tw) / 2) cost += 200;
          if (cost < best) { best = cost; c.pos = k; c.ty = y0; c.cx = x0 + c.tw / 2; }
        }
      }
      const dx = c.pos & 1 ? -1 : 1, dy = c.pos & 2 ? 1 : -1;
      const tx = clamp(x + dx * 22, dx < 0 ? L + c.tw : L, dx > 0 ? Rr - c.tw : Rr), ty = y + dy * 27;
      ctx.beginPath(); ctx.moveTo(x + dx * r * 0.6, y + dy * r * 0.8); ctx.lineTo(tx + dx * 6, ty - dy * 9); ctx.stroke();
      label(c.label, tx, ty, size, q ? '#ffc79a' : '#fff0d8', dx > 0 ? 'left' : 'right', 1);
    }
  }

  /* ------------------------------------------------------------ public */
  function resize() {
    const w = canvas.clientWidth || 0, h = canvas.clientHeight || 0;
    dpr = Math.min(level === 0 ? 2 : level === 1 ? 1.5 : 1, window.devicePixelRatio || 1);
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    cssW = w; cssH = h;
    if (bw !== canvas.width || bh !== canvas.height) { canvas.width = bw; canvas.height = bh; }
    W = bw; H = bh;
  }
  function setLevel(l) { level = l; quality = l ? 'low' : 'high'; resize(); }
  function setQuality(q) { qualityLocked = true; setLevel(q === 'low' ? 1 : 0); } // manual choice stops auto-tuning
  // Judge 1.5 s windows of race frames. Slow → DPR 1.5 with fewer particles, still slow → DPR 1. If even that did not
  // help, the browser is capped (e.g. 30 Hz battery saver), so go back to full quality and stop trying.
  function autoTune(dtMs) {
    if (dtMs <= 0 || dtMs > 250) return;
    winMs += dtMs; winN++;
    if (winMs < 1500 || winN < 8) return;
    const avg = winMs / winN;
    winMs = winN = 0;
    if (avg <= 20) return;
    if (level === 0) { baseAvg = avg; setLevel(1); }
    else if (level === 1) setLevel(2);
    else { if (avg > baseAvg * 0.93) setLevel(0); qualityLocked = true; }
  }

  let lastMode = '';
  function frame(f) {
    if (!W || !H) { if (canvas.clientWidth) resize(); if (!W || !H) return; }
    let dtMs = Number.isFinite(f.dtMs) ? f.dtMs : 16.7;
    if (!qualityLocked && f.mode === 'race') autoTune(dtMs);
    const dt = clamp(dtMs, 0, 50) / 1000;
    clock += dt;
    if (f.mode !== lastMode) { camSnap = true; lastMode = f.mode; }
    trauma = Math.max(0, trauma - dt * 1.9);
    flash = Math.max(0, flash - dt * 3.2);
    finishFlash = Math.max(0, finishFlash - dt * 1.1);
    padFlash = Math.max(0, padFlash - dt * 2.4);
    tierPop = Math.max(0, tierPop - dt * 4);
    cpFlash[0] = Math.max(0, cpFlash[0] - dt * 1.3); cpFlash[1] = Math.max(0, cpFlash[1] - dt * 1.3);
    cam.kick *= Math.exp(-dt * 2.3);
    ctx.lineCap = 'butt';

    if (f.mode === 'overview') { overview(f); return; }
    const attract = f.mode === 'attract';
    const car = f.car || null, ghost = f.ghost || null, extras = f.extras || null;
    if (!T) { drawTrack(); screenFx(null); return; }

    handleEvents(f.events, car);
    if (car) { if (dt > 0) { trailFor(trailP, car, false, dt); layRubber(car, dt); carEffects(car, dt); } }
    if (ghost && dt > 0) trailFor(trailG, ghost, true, dt);
    if (extras) for (let i = 0; i < extras.length; i++) if (extras[i] && dt > 0) trailFor((trailX[i] ||= new Trail(110)), extras[i], true, dt);
    stepParticles(dt);

    if (attract) attractCamera(f.follow === false ? null : car || ghost || (extras && extras[0]) || null, dt);
    else if (car || ghost) chaseCamera(car || ghost, dt, f.cameraMode === 'north');
    else attractCamera(null, dt);

    carK = clamp(26 / (5 * cam.z), 1, 1.3);
    drawTrack();
    drawPads();
    drawGates();
    if (extras) for (let i = 0; i < extras.length; i++) if (extras[i]) drawTrail(trailX[i] || trailG, extras[i], true);
    if (ghost) drawTrail(trailG, ghost, true);
    drawParticles(false);
    if (car) drawTrail(trailP, car, false);
    if (extras) for (let i = 0; i < extras.length; i++) if (extras[i]) drawGhostCar(extras[i], 0.9);
    if (ghost) {
      let a = 1;
      if (car) a = clamp(0.4 + ((ghost.x - car.x) ** 2 + (ghost.y - car.y) ** 2) / 30, 0.4, 1);
      drawGhostCar(ghost, a);
    }
    if (car) drawPlayer(car);
    drawParticles(true);
    if (flash > 0.01) {
      const r = 6 + (1 - flash) * 15;
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = flash; ctx.drawImage(GLOW_FIRE, flashX - r * 1.5, flashY - r * 1.5, r * 3, r * 3);
      ctx.globalAlpha = flash * flash; ctx.drawImage(GLOW_WHITE, flashX - r, flashY - r, r * 2, r * 2);
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    }
    screenFx(attract ? null : car);
    if (ghost && !attract && f.ghostLabel !== null) ghostOverlay(car, ghost, f.ghostLabel, f.safe);
  }

  resize();
  return {
    resize, setTrack, setDecals, addDecal, setGhostPath, resetRun, frame, setQuality,
    setFont(family) { FONT = family; },
    get quality() { return quality; },
    get ghostColor() { return rgba(ghostRgb, 1); },
    get accentColor() { return rgba(accent, 1); },
    get tierColors() { return TIER_RGB.map((c) => rgba(c, 1)); },
    get hotspots() { if (heat && heatDirty) refreshHeat(); return clusters.map(({ x, y, count }) => ({ x, y, count })); },
    // bake every tile now (e.g. behind a title screen); returns ms spent. Optional: tiles also bake lazily.
    prebake(budgetMs = Infinity) { const t0 = performance.now(); while (T && prefetch < trackTiles.length && performance.now() - t0 < budgetMs) { const t = trackTiles[prefetch++]; if (!t.base) buildBase(t); } return performance.now() - t0; },
  };
}
