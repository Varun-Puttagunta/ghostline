// GHOSTLINE renderer — real-time 3D via a vendored three.js (../vendor/three.module.min.js).
//
// World mapping: sim x → three x, sim y → three z, y is up, metres everywhere. The circuit is flat, so everything
// painted on it (lines, rubber, crash memory, shadows) is a flat layer at LAYER_Y sorted by renderOrder, and shadows
// are simply the scene's own geometry flattened along the sun direction in the vertex shader (stencil = no double
// darkening). Static scenery is merged into a handful of meshes; a race frame is ~40 draw calls.
// If WebGL is unavailable, createFallback() at the bottom draws a plain top-down view with the same API.
import * as THREE from '../vendor/three.module.min.js';

const TAU = Math.PI * 2, PI = Math.PI;
const LAYER_Y = 0.055; //    height of all flat paint/skid/decal/shadow layers (just above the kerbs)
const HEAT_CELL = 2; //      metres
const SKID_CAP = 3000; //    quads
const DECAL_CAP = 1600; //   crashes kept on the ground
const PART_CAP = 360, GLOW_CAP = 72;
const TIER_RGB = [[236, 240, 255], [40, 214, 255], [255, 172, 28], [255, 48, 168]];

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const wrap = (a) => { a %= TAU; return a > PI ? a - TAU : a <= -PI ? a + TAU : a; };
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
const num = (v, d) => (Number.isFinite(v) ? v : d);
function hsl(h, s, l) {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const t = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [Math.round((t[0] + m) * 255), Math.round((t[1] + m) * 255), Math.round((t[2] + m) * 255)];
}
function lcg(seed) {
  let s = (seed >>> 0) || 1;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}
function mkCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  return c;
}
/** sRGB colour (hex number or [r,g,b] 0..255) → linear [r,g,b] 0..1 */
const _col = new THREE.Color();
function lin(c, k = 1) {
  if (typeof c === 'number') _col.setHex(c); else _col.setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace);
  return [_col.r * k, _col.g * k, _col.b * k];
}
const v3 = (a) => new THREE.Vector3(a[0], a[1], a[2]);

/** The day's palette: accent + a ghost colour that never blends into it. Shared by the 3D and the fallback view. */
function dayColors(hue) {
  return {
    accent: hsl(hue, 0.95, hue > 212 && hue < 285 ? 0.69 : 0.6),
    paint: hsl(hue, 0.88, hue > 45 && hue < 190 ? 0.4 : hue > 212 && hue < 285 ? 0.56 : 0.5),
    ghost: hue > 208 && hue < 312 ? [150, 255, 214] : [190, 170, 255],
  };
}

/* ------------------------------------------------------------------ the day's sky, light and air */

const LOOKS = [
  { name: 'golden hour', top: 0x3b69ad, mid: 0xd9a585, hor: 0xffcf96, elev: 17, sun: 0xffb469, sunI: 1.15, amb: 0xa9a3c4, gnd: 0x6b5a42, ambI: 0.8, fog: 0xe9b98f, fogD: 0.00125, light: [1.06, 0.83, 0.64], shadow: 0.46, shadowC: 0x231c38, cloud: 0.55, cloudC: 0xffd9b8, disc: 1, flood: 0, stars: 0, grass: 0x6d7a35 },
  { name: 'night', top: 0x04060f, mid: 0x0c1428, hor: 0x24365c, elev: 58, sun: 0xc8d6ff, sunI: 0.62, amb: 0x7f95c8, gnd: 0x2b2f3a, ambI: 0.62, fog: 0x141f38, fogD: 0.0015, light: [0.2, 0.24, 0.34], shadow: 0.3, shadowC: 0x02030a, cloud: 0.12, cloudC: 0x2b3a5e, disc: 0, flood: 1, stars: 1, grass: 0x4f7038 },
  { name: 'clear noon', top: 0x2468c0, mid: 0x74ade2, hor: 0xcfe4f2, elev: 50, sun: 0xfff3d8, sunI: 1.1, amb: 0xb4d2f2, gnd: 0x74804f, ambI: 0.78, fog: 0xc2daea, fogD: 0.00095, light: [1, 0.98, 0.93], shadow: 0.5, shadowC: 0x0c1830, cloud: 0.5, cloudC: 0xffffff, disc: 1, flood: 0, stars: 0, grass: 0x5d8a34 },
  { name: 'dusk', top: 0x1a2150, mid: 0x7d4a78, hor: 0xff9868, elev: 24, sun: 0xff9a78, sunI: 0.6, amb: 0x9088c4, gnd: 0x4a3f4a, ambI: 0.75, fog: 0x8a5a72, fogD: 0.00135, light: [0.5, 0.43, 0.52], shadow: 0.38, shadowC: 0x120c24, cloud: 0.6, cloudC: 0xe07a72, disc: 0.6, flood: 0.62, stars: 0.25, grass: 0x5c7038 },
  { name: 'overcast', top: 0x8494a3, mid: 0xaab6bf, hor: 0xd3dade, elev: 65, sun: 0xe8eef2, sunI: 0.42, amb: 0xd4dee6, gnd: 0x6e7568, ambI: 1.0, fog: 0xc0cad0, fogD: 0.0021, light: [0.76, 0.79, 0.81], shadow: 0, shadowC: 0x101418, cloud: 0.95, cloudC: 0xeef2f5, disc: 0, flood: 0.1, stars: 0, grass: 0x55793a },
];
function lookFor(track) {
  const l = LOOKS[(((track.day | 0) - 1) % LOOKS.length + LOOKS.length) % LOOKS.length];
  const az = lcg((track.seed >>> 0) ^ 0x5a17)() * TAU, e = (l.elev * PI) / 180;
  return { ...l, dir: [Math.cos(az) * Math.cos(e), Math.sin(e), Math.sin(az) * Math.cos(e)] };
}

/* ------------------------------------------------------------------ geometry builder */

/** Triangle soup with normals, vertex colours, uvs and a gloss channel. */
class Soup {
  constructor() { this.p = []; this.n = []; this.c = []; this.u = []; this.g = []; }
  v(p, n, c, u, v, g) { this.p.push(p[0], p[1], p[2]); this.n.push(n[0], n[1], n[2]); this.c.push(c[0], c[1], c[2]); this.u.push(u, v); this.g.push(g); }
  tri(a, b, c, na, nb, nc, col, g = 0) { this.v(a, na, col, 0, 0, g); this.v(b, nb, col, 0, 0, g); this.v(c, nc, col, 0, 0, g); }
  /** a,b,c,d = bottom-left, bottom-right, top-right, top-left seen from the front. uv = [u0,v0,u1,v1] */
  quad(a, b, c, d, col, uv = WHITE_UV, g = 0) {
    const n = nrm(cross(sub(b, a), sub(d, a)));
    this.v(a, n, col, uv[0], uv[1], g); this.v(b, n, col, uv[2], uv[1], g); this.v(c, n, col, uv[2], uv[3], g);
    this.v(a, n, col, uv[0], uv[1], g); this.v(c, n, col, uv[2], uv[3], g); this.v(d, n, col, uv[0], uv[3], g);
  }
  /** Box centred at (x,y,z), half sizes, local +x along `h`. tex: {back (faces -x), front, left, right, top} → uv rects */
  box(x, y, z, hx, hy, hz, h, col, tex = null, g = 0, bottom = false) {
    const c = Math.cos(h), s = Math.sin(h);
    const P = (a, b, e) => [x + c * a * hx - s * e * hz, y + b * hy, z + s * a * hx + c * e * hz];
    const t = (k) => (tex && tex[k]) || WHITE_UV, k = (q) => (tex && tex[q] ? LIT : col);
    this.quad(P(-1, -1, -1), P(-1, -1, 1), P(-1, 1, 1), P(-1, 1, -1), k('back'), t('back'), g);
    this.quad(P(1, -1, 1), P(1, -1, -1), P(1, 1, -1), P(1, 1, 1), k('front'), t('front'), g);
    this.quad(P(1, -1, -1), P(-1, -1, -1), P(-1, 1, -1), P(1, 1, -1), k('left'), t('left'), g);
    this.quad(P(-1, -1, 1), P(1, -1, 1), P(1, 1, 1), P(-1, 1, 1), k('right'), t('right'), g);
    this.quad(P(-1, 1, -1), P(-1, 1, 1), P(1, 1, 1), P(1, 1, -1), k('top'), t('top'), g);
    if (bottom) this.quad(P(1, -1, -1), P(1, -1, 1), P(-1, -1, 1), P(-1, -1, -1), col, WHITE_UV, g);
  }
  /** Convex 8-corner solid: q = lower/inner ring of 4, r = the opposite ring. Faces orient themselves outward. */
  hexa(q, r, col, g = 0) {
    const m = [0, 0, 0];
    for (const p of [...q, ...r]) for (let i = 0; i < 3; i++) m[i] += p[i] / 8;
    const f = (a, b, c, d) => {
      const n = cross(sub(b, a), sub(d, a)), e = [(a[0] + c[0]) / 2 - m[0], (a[1] + c[1]) / 2 - m[1], (a[2] + c[2]) / 2 - m[2]];
      if (dot(n, e) >= 0) this.quad(a, b, c, d, col, WHITE_UV, g); else this.quad(d, c, b, a, col, WHITE_UV, g);
    };
    f(q[0], q[1], q[2], q[3]); f(r[0], r[1], r[2], r[3]);
    for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; f(q[i], q[j], r[j], r[i]); }
  }
  /** Super-elliptic loft along x. secs: [x, y0, y1, halfWidth, z=0, exponent=2.6, topNarrow=0]; color(xMid, yMid, up −1..1) → [rgb, gloss] */
  loft(secs, seg, color, capA, capB) {
    const N = secs.length, P = [], C = [];
    for (const [x, y0, y1, w, z = 0, e = 2.6, t = 0] of secs) {
      const row = [], k = 2 / e, ym = (y0 + y1) / 2, h = (y1 - y0) / 2;
      for (let i = 0; i < seg; i++) {
        const a = ((i + 0.5) / seg) * TAU, c = Math.cos(a), s = Math.sin(a);
        row.push([x, ym + Math.sign(s) * Math.abs(s) ** k * h, z + Math.sign(c) * Math.abs(c) ** k * w * (1 - t * Math.max(0, s))]);
      }
      P.push(row); C.push([x, ym, z]);
    }
    const nr = (i, k) => {
      const a = P[Math.min(N - 1, i + 1)][k], b = P[Math.max(0, i - 1)][k], c = P[i][(k + 1) % seg], d = P[i][(k + seg - 1) % seg];
      const n = nrm(cross(sub(a, b), sub(c, d)));
      return dot(n, sub(P[i][k], C[i])) < 0 ? [-n[0], -n[1], -n[2]] : n;
    };
    const Nn = P.map((r, i) => r.map((_, k) => nr(i, k)));
    const face = (a, b, c, na, nb, nc, o, [col, g]) => {
      const m = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
      if (dot(cross(sub(b, a), sub(c, a)), sub(m, o)) >= 0) this.tri(a, b, c, na, nb, nc, col, g); else this.tri(a, c, b, na, nc, nb, col, g);
    };
    for (let i = 0; i < N - 1; i++) for (let k = 0; k < seg; k++) {
      const j = (k + 1) % seg, a = P[i][k], b = P[i][j], c = P[i + 1][j], d = P[i + 1][k];
      const o = [(C[i][0] + C[i + 1][0]) / 2, (C[i][1] + C[i + 1][1]) / 2, (C[i][2] + C[i + 1][2]) / 2];
      const cg = color(o[0], (a[1] + b[1] + c[1] + d[1]) / 4, Math.sin(((k + 1) / seg) * TAU));
      face(a, b, c, Nn[i][k], Nn[i][j], Nn[i + 1][j], o, cg); face(a, c, d, Nn[i][k], Nn[i + 1][j], Nn[i + 1][k], o, cg);
    }
    for (const [i, cap, nx] of [[0, capA, Math.sign(secs[0][0] - secs[1][0])], [N - 1, capB, Math.sign(secs[N - 1][0] - secs[N - 2][0])]]) {
      if (!cap) continue;
      const n = [nx, 0, 0];
      for (let k = 0; k < seg; k++) {
        const a = P[i][k], b = P[i][(k + 1) % seg], c = C[i];
        if (cross(sub(a, c), sub(b, c))[0] * nx > 0) this.tri(c, a, b, n, n, n, cap[0], cap[1]); else this.tri(c, b, a, n, n, n, cap[0], cap[1]);
      }
    }
  }
  tube(path, r, sides, col, g = 0) {
    let prev = null;
    for (let i = 0; i < path.length; i++) {
      const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i + 1)], t = nrm(sub(b, a));
      const u = nrm(cross(Math.abs(t[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0], t)), w = cross(t, u), ring = [];
      for (let k = 0; k < sides; k++) {
        const q = (k / sides) * TAU, n = [0, 1, 2].map((m) => u[m] * Math.cos(q) + w[m] * Math.sin(q));
        ring.push([[0, 1, 2].map((m) => path[i][m] + n[m] * r), n]);
      }
      if (prev) for (let k = 0; k < sides; k++) {
        const j = (k + 1) % sides, A = prev[k], B = prev[j], C = ring[j], D = ring[k];
        this.tri(A[0], B[0], C[0], A[1], B[1], C[1], col, g); this.tri(A[0], C[0], D[0], A[1], C[1], D[1], col, g);
      }
      prev = ring;
    }
  }
  /** Surface of revolution about the z axis. prof: [z, r, rgb, gloss] — the colour applies to the band after the point. */
  lathe(prof, seg, mark) {
    for (let i = 0; i < prof.length - 1; i++) {
      const [z0, r0, col, g] = prof[i], [z1, r1] = prof[i + 1], l = Math.hypot(z1 - z0, r1 - r0) || 1, nr = (z1 - z0) / l, nz = -(r1 - r0) / l;
      for (let k = 0; k < seg; k++) {
        const a = (k / seg) * TAU, b = ((k + 1) / seg) * TAU, ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
        const A = [ca * r0, sa * r0, z0], B = [cb * r0, sb * r0, z0], C = [cb * r1, sb * r1, z1], D = [ca * r1, sa * r1, z1];
        const na = [ca * nr, sa * nr, nz], nb = [cb * nr, sb * nr, nz], cc = (mark && mark(i, k, seg)) || col;
        this.tri(A, B, C, na, nb, nb, cc, g); this.tri(A, C, D, na, nb, na, cc, g);
      }
    }
  }
  sphere(x, y, z, r, seg, rows, color, sy = 1) {
    const P = (i, k) => { const a = (i / rows) * PI, b = (k / seg) * TAU; return [Math.sin(a) * Math.cos(b), Math.cos(a), Math.sin(a) * Math.sin(b)]; };
    const W = (n) => [x + n[0] * r, y + n[1] * r * sy, z + n[2] * r];
    for (let i = 0; i < rows; i++) for (let k = 0; k < seg; k++) {
      const a = P(i, k), b = P(i, k + 1), c = P(i + 1, k + 1), d = P(i + 1, k), [col, g] = color((a[0] + c[0]) / 2, (a[1] + c[1]) / 2, (a[2] + c[2]) / 2);
      if (i) this.tri(W(a), W(b), W(c), a, b, c, col, g);
      if (i < rows - 1) this.tri(W(a), W(c), W(d), a, c, d, col, g);
    }
  }
  geometry(withUv = true) {
    const o = new THREE.BufferGeometry();
    o.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    o.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    o.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    if (withUv) o.setAttribute('uv', new THREE.Float32BufferAttribute(this.u, 2));
    else o.setAttribute('gloss', new THREE.Float32BufferAttribute(this.g, 1));
    return o;
  }
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const nrm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const LIT = [1, 1, 1];

/* ------------------------------------------------------------------ texture atlas for the static props */

const ATLAS = 1024;
const REG = { //  x, y, w, h in px
  white: [4, 4, 16, 16], crowd: [0, 512, 512, 256], crowd2: [512, 512, 512, 256], name: [0, 32, 512, 84], lap: [512, 32, 512, 84],
  chev: [0, 128, 256, 64], stripe: [256, 128, 256, 64], garage: [0, 768, 512, 128], glass: [512, 768, 512, 128], roofline: [0, 900, 512, 60],
  b150: [512, 128, 96, 128], b100: [612, 128, 96, 128], b50: [712, 128, 96, 128], drs: [812, 128, 128, 128],
  s1: [0, 200, 96, 128], s2: [100, 200, 96, 128], lamp: [200, 200, 128, 64], chevL: [340, 200, 128, 128], chevR: [470, 264, 128, 128], circuit: [0, 340, 512, 84], tall: [620, 264, 100, 240],
};
const inset = (r, m = 1.5) => [(r[0] + m) / ATLAS, 1 - (r[1] + r[3] - m) / ATLAS, (r[0] + r[2] - m) / ATLAS, 1 - (r[1] + m) / ATLAS];
const UV = Object.fromEntries(Object.entries(REG).map(([k, r]) => [k, inset(r)]));
const WHITE_UV = [10 / ATLAS, 1 - 10 / ATLAS, 10 / ATLAS, 1 - 10 / ATLAS];
const COND = "'Barlow Condensed','Oswald','Arial Narrow','Roboto Condensed','Helvetica Neue',Arial,sans-serif";

function fitText(g, text, x, y, w, size, weight = 700) {
  g.font = `italic ${weight} ${size}px ${COND}`;
  const m = g.measureText(text).width || 1, k = Math.min(1, w / m);
  g.save(); g.translate(x, y); g.scale(k, 1); g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(text, 0, size * 0.06); g.restore();
}
function buildAtlas(track, pal, r) {
  const c = mkCanvas(ATLAS, ATLAS), g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, ATLAS, ATLAS);
  const R = (k, col) => { const q = REG[k]; g.fillStyle = col; g.fillRect(q[0], q[1], q[2], q[3]); return q; };
  const acc = rgba(pal.paint, 1), ink = '#0b0e16', gh = rgba(pal.ghost, 1);
  const word = (k, bg, fg, text, bar) => {
    const [x, y, w, h] = R(k, bg);
    if (bar) { g.fillStyle = bar; for (let i = 0; i < 3; i++) { g.beginPath(); g.moveTo(x + 14 + i * 20, y + h); g.lineTo(x + 34 + i * 20, y); g.lineTo(x + 44 + i * 20, y); g.lineTo(x + 24 + i * 20, y + h); g.fill(); } }
    g.fillStyle = fg; fitText(g, text, x + w / 2 + (bar ? 34 : 0), y + h / 2, w - (bar ? 130 : 30), h * 0.86);
  };
  word('name', ink, '#fff', 'GHOSTLINE', gh);
  word('lap', acc, '#fff', `DAILY LAP #${track.day}`, 'rgba(0,0,0,.45)');
  word('circuit', '#f2f4f8', ink, String(track.name || 'CIRCUIT').toUpperCase(), acc);
  { const [x, y, w, h] = R('chev', ink); g.save(); g.beginPath(); g.rect(x, y, w, h); g.clip(); g.fillStyle = acc; for (let i = -1; i < 5; i++) { const o = x + i * 64; g.beginPath(); g.moveTo(o, y); g.lineTo(o + 32, y); g.lineTo(o + 64, y + h / 2); g.lineTo(o + 32, y + h); g.lineTo(o, y + h); g.lineTo(o + 32, y + h / 2); g.fill(); } g.restore(); }
  { const [x, y, w, h] = R('stripe', '#e9ecf2'); g.fillStyle = acc; for (let i = 0; i < 4; i++) g.fillRect(x + i * 64, y, 32, h); }
  for (const [k, t] of [['b150', '150'], ['b100', '100'], ['b50', '50']]) {
    const [x, y, w, h] = R(k, '#f7f8fa'); g.fillStyle = ink; g.fillRect(x, y, w, 10); g.fillRect(x, y + h - 10, w, 10); g.fillStyle = ink; g.font = `700 62px ${COND}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.save(); g.translate(x + w / 2, y + h / 2 + 4); g.scale(Math.min(1, 80 / g.measureText(t).width), 1); g.fillText(t, 0, 0); g.restore();
  }
  { const [x, y, w, h] = R('drs', '#0a7d46'); g.strokeStyle = '#fff'; g.lineWidth = 6; g.strokeRect(x + 6, y + 6, w - 12, h - 12); g.fillStyle = '#fff'; g.font = `700 56px ${COND}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('DRS', x + w / 2, y + h / 2 + 4); }
  for (const [k, t] of [['s1', '1'], ['s2', '2']]) { const [x, y, w, h] = R(k, ink); g.fillStyle = '#fff'; g.font = `700 78px ${COND}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(t, x + w / 2, y + h / 2 + 14); g.fillStyle = gh; g.font = `600 22px ${COND}`; g.fillText('SECTOR', x + w / 2, y + 22); }
  for (const [k, d] of [['chevR', 1], ['chevL', -1]]) {
    const [x, y, w, h] = R(k, '#c8202a'); g.save(); g.translate(x + w / 2, y + h / 2); g.scale(d, 1); g.fillStyle = '#fff'; g.beginPath(); g.moveTo(-40, -52); g.lineTo(-4, -52); g.lineTo(40, 0); g.lineTo(-4, 52); g.lineTo(-40, 52); g.lineTo(4, 0); g.fill(); g.restore();
  }
  { const [x, y, w, h] = R('lamp', '#fffbe8'); g.fillStyle = '#9aa'; for (let i = 0; i <= 4; i++) g.fillRect(x + i * 31, y, 3, h); g.fillRect(x, y + 30, w, 3); }
  { const [x, y, w, h] = R('tall', ink); g.fillStyle = acc; g.fillRect(x, y, w, 26); g.fillRect(x, y + h - 26, w, 26); g.save(); g.translate(x + w / 2, y + h / 2); g.rotate(-PI / 2); g.fillStyle = '#fff'; fitText(g, 'GHOSTLINE', 0, 0, h - 70, 62); g.restore(); }
  // crowd: rows of seats, dark aisles, thousands of coloured dots
  for (const [k, full] of [['crowd', 0.93], ['crowd2', 0.72]]) {
    const [x, y, w, h] = R(k, '#2a2f3c'), rows = 16, rh = h / rows;
    const shirts = ['#e8eaf0', '#c9ced8', '#d8452f', '#2f5fbf', '#e7b93a', '#3c4254', '#7f8aa0', acc, acc, '#1b2030', '#4fa36a', '#efe3cf'];
    for (let q = 0; q < rows; q++) {
      g.fillStyle = q & 1 ? '#3a4152' : '#333949'; g.fillRect(x, y + q * rh, w, rh - 3);
      for (let i = 0; i < 74; i++) {
        const px = x + i * (w / 74) + r() * 2, py = y + q * rh;
        if (i % 25 === 12 || i % 25 === 13 || r() > full) continue;
        g.fillStyle = shirts[(r() * shirts.length) | 0]; g.fillRect(px, py + 6, 5.4, rh - 7);
        g.fillStyle = r() < 0.7 ? '#e3b793' : '#7c5238'; g.fillRect(px + 1, py + 1 + r() * 1.5, 3.6, 5);
      }
    }
  }
  { // pit garages: bright interiors between dark pillars
    const [x, y, w, h] = R('garage', '#cfd5de');
    for (let i = 0; i < 4; i++) { const o = x + 10 + i * 126; g.fillStyle = '#12151d'; g.fillRect(o, y + 26, 106, h - 26); const gr = g.createLinearGradient(0, y + 30, 0, y + h); gr.addColorStop(0, '#fdf6de'); gr.addColorStop(0.25, '#8d98ab'); gr.addColorStop(1, '#3a4252'); g.fillStyle = gr; g.fillRect(o + 6, y + 32, 94, h - 32); g.fillStyle = i & 1 ? acc : '#dfe4ec'; g.fillRect(o + 14, y + 66, 30, h - 66); g.fillStyle = '#20242f'; g.fillRect(o + 54, y + 74, 34, h - 74); g.fillStyle = i & 1 ? ink : acc; g.fillRect(o, y + 6, 106, 14); }
  }
  { const [x, y, w, h] = R('glass', '#c4ccd7'); for (let i = 0; i < 16; i++) { const gr = g.createLinearGradient(0, y + 10, 0, y + h - 16); gr.addColorStop(0, '#2d4560'); gr.addColorStop(0.5, r() < 0.3 ? '#a9bdcc' : '#5e7c96'); gr.addColorStop(1, '#22303f'); g.fillStyle = gr; g.fillRect(x + 3 + i * 32, y + 12, 27, h - 28); } }
  { const [x, y, w, h] = R('roofline', ink); g.fillStyle = '#fff'; for (let i = 0; i < 2; i++) fitText(g, i ? `DAILY LAP #${track.day}` : 'GHOSTLINE', x + w * (0.25 + i * 0.5), y + h / 2, w * 0.4, h * 0.72); g.fillStyle = acc; g.fillRect(x, y + h - 6, w, 6); }
  g.fillStyle = '#fff'; g.fillRect(0, 0, 26, 26);
  return c;
}

/** Barrier strip: 4 rows (steel rail, painted concrete, tyres, boards), 16 m per repeat. */
const WALL_ROWS = { rail: 0, concrete: 1, tyre: 2, board: 3 };
function buildWallTex(track, pal, r) {
  const W = 1024, H = 256, c = mkCanvas(W, H), g = c.getContext('2d'), acc = rgba(pal.paint, 1);
  { // steel rail: three corrugations and posts
    const gr = g.createLinearGradient(0, 0, 0, 64);
    for (let i = 0; i < 3; i++) { const o = i / 3; gr.addColorStop(o + 0.01, '#5c636e'); gr.addColorStop(o + 0.1, '#e3e8ee'); gr.addColorStop(o + 0.2, '#a4acb8'); gr.addColorStop(o + 0.3, '#4c525d'); }
    g.fillStyle = gr; g.fillRect(0, 0, W, 64);
    for (let i = 0; i < 8; i++) { g.fillStyle = 'rgba(40,44,54,.75)'; g.fillRect(i * 128 + 60, 0, 9, 64); }
    g.fillStyle = acc; g.fillRect(0, 0, 128, 14); g.fillRect(512, 0, 128, 14);
  }
  { g.fillStyle = '#c9cdd3'; g.fillRect(0, 64, W, 64); for (let i = 0; i < 900; i++) { g.fillStyle = `rgba(60,64,72,${r() * 0.16})`; g.fillRect(r() * W, 64 + r() * 64, 3 + r() * 30, 1 + r() * 2); } for (let i = 0; i < 4; i++) { g.fillStyle = i & 1 ? '#f4f5f7' : acc; g.fillRect(i * 256, 64, 256, 20); g.fillStyle = 'rgba(30,34,40,.7)'; g.fillRect(i * 256, 64, 4, 64); } }
  { // tyres behind a painted belt
    g.fillStyle = '#15161a'; g.fillRect(0, 128, W, 64);
    for (let i = 0; i < 32; i++) for (let q = 0; q < 4; q++) { g.fillStyle = q & 1 ? '#26282e' : '#1d1f24'; g.fillRect(i * 32 + 2, 129 + q * 16, 28, 13); g.fillStyle = '#3b3e46'; g.fillRect(i * 32 + 2, 129 + q * 16, 28, 2); }
    for (let i = 0; i < 16; i++) { g.fillStyle = i & 1 ? '#f1f2f5' : '#cf2430'; g.fillRect(i * 64, 144, 64, 26); }
    g.fillStyle = 'rgba(0,0,0,.3)'; g.fillRect(0, 166, W, 4);
  }
  { // boards
    const t = [['#0b0e16', '#fff', 'GHOSTLINE'], [acc, '#fff', `DAILY LAP #${track.day}`], ['#eef0f4', '#0b0e16', 'HUNT THE GHOST'], [rgba(pal.ghost, 1), '#0b0e16', 'GHOSTLINE']];
    t.forEach(([bg, fg, s], i) => { g.fillStyle = bg; g.fillRect(i * 256, 192, 256, 64); g.fillStyle = fg; fitText(g, s, i * 256 + 128, 225, 216, 50); });
  }
  return c;
}
function buildFenceTex() {
  const c = mkCanvas(256, 256), g = c.getContext('2d');
  g.strokeStyle = 'rgba(205,212,222,.5)'; g.lineWidth = 1.6;
  for (let i = -8; i < 16; i++) { g.beginPath(); g.moveTo(i * 32, 256); g.lineTo(i * 32 + 256, 0); g.moveTo(i * 32 + 256, 256); g.lineTo(i * 32, 0); g.stroke(); }
  g.fillStyle = 'rgba(150,158,170,.95)'; g.fillRect(0, 0, 9, 256); g.fillRect(0, 0, 256, 5); g.fillRect(0, 128, 256, 3);
  return c;
}
function buildNoise(r) { // R: tileable fbm, G: fine grain, B: longitudinal streaks
  const S = 256, im = new ImageData(S, S), d = im.data, oct = [];
  for (const [f, a] of [[4, 0.5], [8, 0.26], [16, 0.14], [32, 0.1]]) oct.push([f, a, Float32Array.from({ length: f * f }, r)]);
  const s = (t) => t * t * (3 - 2 * t);
  const at = (o, x, y) => { const f = o[0], X = (x / S) * f, Y = (y / S) * f, i = Math.floor(X), j = Math.floor(Y), u = s(X - i), v = s(Y - j), q = (a, b) => o[2][((b % f) * f + (a % f)) | 0]; return lerp(lerp(q(i, j), q(i + 1, j), u), lerp(q(i, j + 1), q(i + 1, j + 1), u), v); };
  const col = Float32Array.from({ length: S }, r);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    let v = 0; for (const o of oct) v += o[1] * at(o, x, y);
    const i = (y * S + x) * 4;
    d[i] = clamp((v - 0.5) * 1.9 + 0.5, 0, 1) * 255; d[i + 1] = r() * 255;
    d[i + 2] = clamp(0.5 + (col[x] - 0.5) * 0.7 + (at(oct[2], x, y) - 0.5) * 0.8, 0, 1) * 255; d[i + 3] = 255;
  }
  const c = mkCanvas(S, S); c.getContext('2d').putImageData(im, 0, 0);
  return c;
}

/** Crash memory marks, 4×2 cells of 128 px: 4 scorches, 2 chalk outlines, 2 scrapes. Each cell covers 6 × 6 m. */
function buildMarks(r) {
  const c = mkCanvas(1024, 512), g = c.getContext('2d'); g.scale(2, 2);
  const cell = (i, fn) => { g.save(); g.beginPath(); g.rect((i % 4) * 128, (i >> 2) * 128, 128, 128); g.clip(); g.translate((i % 4) * 128 + 64, (i >> 2) * 128 + 64); fn(); g.restore(); };
  for (let q = 0; q < 4; q++) cell(q, () => {
    const gr = g.createRadialGradient(0, 0, 2, 0, 0, 46);
    gr.addColorStop(0, 'rgba(8,7,8,.9)'); gr.addColorStop(0.45, 'rgba(10,8,8,.55)'); gr.addColorStop(1, 'rgba(10,8,8,0)');
    g.fillStyle = gr; g.fillRect(-64, -64, 128, 128); g.lineCap = 'round';
    for (let i = 0; i < 12; i++) { const a = r() * TAU, l = 24 + r() * 32; g.strokeStyle = `rgba(8,7,8,${0.15 + r() * 0.3})`; g.lineWidth = 3 + r() * 7; g.beginPath(); g.moveTo(Math.cos(a) * 8, Math.sin(a) * 8); g.lineTo(Math.cos(a) * l, Math.sin(a) * l); g.stroke(); }
    for (let i = 0; i < 14; i++) { const a = r() * TAU, l = 12 + r() * 40; g.fillStyle = i % 3 ? 'rgba(190,196,206,.7)' : 'rgba(214,96,40,.8)'; g.fillRect(Math.cos(a) * l, Math.sin(a) * l, 2 + r() * 3, 2); }
  });
  for (let q = 4; q < 6; q++) cell(q, () => {
    const j = () => (r() - 0.5) * 4; g.lineCap = g.lineJoin = 'round';
    for (let p = 0; p < 2; p++) { g.strokeStyle = `rgba(250,250,246,${p ? 0.5 : 0.95})`; g.lineWidth = p ? 2 : 3.6; g.beginPath(); g.moveTo(56 + j(), j()); g.lineTo(14 + j(), -13 + j()); g.lineTo(6 + j(), -22 + j()); g.lineTo(-52 + j(), -22 + j()); g.lineTo(-52 + j(), 22 + j()); g.lineTo(6 + j(), 22 + j()); g.lineTo(14 + j(), 13 + j()); g.closePath(); g.stroke(); }
    g.lineWidth = 6; g.strokeStyle = 'rgba(252,252,248,.95)'; g.beginPath(); g.moveTo(-34, -11); g.lineTo(-12, 11); g.moveTo(-12, -11); g.lineTo(-34, 11); g.stroke();
  });
  for (let q = 6; q < 8; q++) cell(q, () => {
    g.lineCap = 'round';
    for (let i = 0; i < 11; i++) { const y = (r() - 0.5) * 34, x = -56 + r() * 40, l = 34 + r() * 56, w = i < 4; g.strokeStyle = w ? `rgba(226,229,236,${0.35 + r() * 0.35})` : `rgba(12,12,14,${0.45 + r() * 0.35})`; g.lineWidth = w ? 1.6 : 4; g.beginPath(); g.moveTo(x, y); g.lineTo(Math.min(60, x + l), y + (r() - 0.5) * 5); g.stroke(); }
  });
  return c;
}
/** Particle sprites, 4 cells of 64 px: smoke, glow, shard, streak. */
function buildSprites(r) {
  const c = mkCanvas(256, 64), g = c.getContext('2d'), im = g.createImageData(256, 64), d = im.data;
  const blobs = Array.from({ length: 9 }, () => [32 + (r() - 0.5) * 26, 32 + (r() - 0.5) * 26, 9 + r() * 9]);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 256; x++) {
    const k = x >> 6, u = (x & 63) + 0.5, v = y + 0.5, q = Math.hypot(u - 32, v - 32) / 31;
    let a = 0;
    if (k === 0) { for (const b of blobs) a += Math.exp(-((u - b[0]) ** 2 + (v - b[1]) ** 2) / (b[2] * b[2])) * 0.42; a = Math.min(1, a) * clamp((1 - q) * 3, 0, 1); }
    else if (k === 1) a = Math.max(0, 1 - q) ** 2.2;
    else if (k === 2) a = Math.abs(u - 32) / 26 + Math.abs(v - 32) / (12 + u * 0.12) < 1 ? 1 : 0;
    else a = clamp(1 - Math.abs(v - 32) / 14, 0, 1) ** 1.5 * clamp(1 - Math.abs(u - 32) / 31, 0, 1) ** 0.6;
    const i = (y * 256 + x) * 4; d[i] = d[i + 1] = d[i + 2] = 255; d[i + 3] = a * 255;
  }
  g.putImageData(im, 0, 0);
  return c;
}

function buildContact() {
  const c = mkCanvas(128, 64), g = c.getContext('2d');
  g.filter = 'blur(5px)'; g.fillStyle = 'rgba(4,5,10,.72)'; g.fillRect(16, 21, 90, 22);
  for (const x of [23, 90]) for (const y of [10, 44]) g.fillRect(x, y, 16, 10);
  return c;
}

/* ------------------------------------------------------------------ the car (metres, nose +x, y up, driver's right +z) */

const AXLE_F = 1.72, AXLE_R = -1.72, TRACK_F = 0.8, TRACK_R = 0.77, WHEEL_R = 0.36;
function buildCar(pal) {
  const A = [lin(pal.paint), 0.9], W = [lin(0xf2f4f8), 0.8], D = [lin(0x10131c), 0.75], C = [lin(0x17181c), 0.35], K = [lin(0x08090b), 0], G = [lin(0xb9bec8), 0.6];
  const s = new Soup();
  const paint = (x, y, up) => (up < -0.55 ? C : x > 2.28 ? W : x > 2.18 ? D : up < -0.05 ? D : A);
  // survival cell + nose, running back under the engine cover
  s.loft([[2.66, 0.2, 0.27, 0.07, 0, 2.6], [2.58, 0.175, 0.31, 0.12, 0, 3], [2.28, 0.18, 0.385, 0.15, 0, 3.2], [2.18, 0.185, 0.41, 0.158, 0, 3.2], [1.9, 0.19, 0.475, 0.18, 0, 3.4], [1.5, 0.18, 0.555, 0.22, 0, 3.4], [1.1, 0.15, 0.62, 0.275, 0, 3.4], [0.75, 0.12, 0.66, 0.325, 0, 3.4], [0.4, 0.09, 0.685, 0.36, 0, 3.4], [0, 0.08, 0.695, 0.375, 0, 3.4], [-0.5, 0.08, 0.68, 0.36, 0, 3], [-1.05, 0.1, 0.56, 0.3, 0, 2.6], [-1.6, 0.14, 0.46, 0.21], [-2.2, 0.24, 0.4, 0.11]], 20, paint, W, C);
  // cockpit opening, head rest, driver
  s.loft([[0.7, 0.655, 0.67, 0.06], [0.6, 0.655, 0.69, 0.15], [0.3, 0.66, 0.712, 0.21], [-0.05, 0.66, 0.724, 0.21], [-0.18, 0.66, 0.73, 0.19]], 12, () => K);
  s.loft([[0.12, 0.66, 0.79, 0.045, 0.235], [-0.2, 0.66, 0.84, 0.07, 0.21], [-0.45, 0.62, 0.84, 0.06, 0.17]], 8, () => D);
  s.loft([[0.12, 0.66, 0.79, 0.045, -0.235], [-0.2, 0.66, 0.84, 0.07, -0.21], [-0.45, 0.62, 0.84, 0.06, -0.17]], 8, () => D);
  s.sphere(0.02, 0.815, 0, 0.135, 14, 10, (x, y, z) => (x > 0.45 && y > -0.32 && y < 0.3 ? [lin(0x05060a), 1] : Math.abs(z) < 0.22 && y > 0 ? [lin(pal.ghost), 0.7] : W), 1.05);
  // engine cover, airbox and fin
  s.loft([[-0.2, 0.74, 0.985, 0.105, 0, 2.6], [-0.3, 0.66, 1.0, 0.135, 0, 2.6, 0.1], [-0.52, 0.55, 0.99, 0.16, 0, 2.5, 0.3], [-0.62, 0.52, 0.98, 0.168, 0, 2.5, 0.35], [-0.95, 0.42, 0.9, 0.185, 0, 2.4, 0.5], [-1.35, 0.33, 0.77, 0.175, 0, 2.3, 0.55], [-1.75, 0.29, 0.62, 0.135, 0, 2.2, 0.5], [-1.85, 0.29, 0.585, 0.12, 0, 2.2, 0.4], [-2.3, 0.31, 0.45, 0.07]], 18, (x) => (x > -0.3 ? D : x < -1.75 ? D : x > -0.62 && x < -0.52 ? W : A), K, K);
  s.hexa([[-0.85, 0.88, -0.012], [-0.85, 0.88, 0.012], [-2.05, 0.46, 0.012], [-2.05, 0.46, -0.012]], [[-0.95, 0.98, -0.008], [-0.95, 0.98, 0.008], [-2.12, 0.8, 0.008], [-2.12, 0.8, -0.008]], D[0], 0.6);
  for (const q of [1, -1]) {
    const side = (x, y, up) => (up < -0.5 ? C : x > 0.3 ? D : x > 0.2 && x < 0.3 ? W : up < 0.1 ? D : A);
    s.loft([[0.48, 0.38, 0.6, 0.19, q * 0.52, 4], [0.3, 0.3, 0.63, 0.24, q * 0.52, 4], [0.2, 0.26, 0.632, 0.25, q * 0.525, 4], [-0.15, 0.19, 0.61, 0.262, q * 0.52, 3.8], [-0.55, 0.14, 0.525, 0.255, q * 0.49, 3.6], [-0.95, 0.12, 0.42, 0.215, q * 0.43, 3.2], [-1.35, 0.115, 0.32, 0.14, q * 0.35, 2.8], [-1.7, 0.11, 0.25, 0.07, q * 0.27]], 16, side, K, C);
    // floor with raised edge, bargeboards, diffuser
    s.hexa([[0.95, 0.045, q * 0.2], [0.8, 0.045, q * 0.62], [-1.25, 0.045, q * 0.8], [-1.25, 0.045, 0]], [[0.95, 0.075, q * 0.2], [0.8, 0.075, q * 0.62], [-1.25, 0.075, q * 0.8], [-1.25, 0.075, 0]], C[0], 0.3);
    s.hexa([[-1.25, 0.045, 0], [-1.25, 0.045, q * 0.8], [-1.42, 0.045, q * 0.52], [-1.9, 0.045, q * 0.48]], [[-1.25, 0.08, 0], [-1.25, 0.08, q * 0.8], [-1.42, 0.08, q * 0.52], [-1.9, 0.08, q * 0.48]], C[0], 0.3);
    s.hexa([[0.8, 0.075, q * 0.6], [0.8, 0.075, q * 0.62], [0.35, 0.075, q * 0.73], [0.35, 0.075, q * 0.71]], [[0.72, 0.3, q * 0.58], [0.72, 0.3, q * 0.6], [0.4, 0.2, q * 0.73], [0.4, 0.2, q * 0.71]], C[0], 0.4);
    s.hexa([[-1.8, 0.05, q * 0.02], [-1.8, 0.05, q * 0.47], [-2.18, 0.17, q * 0.47], [-2.18, 0.17, q * 0.02]], [[-1.8, 0.08, q * 0.02], [-1.8, 0.08, q * 0.47], [-2.18, 0.195, q * 0.47], [-2.18, 0.195, q * 0.02]], C[0], 0.3);
    for (const z of [0.16, 0.32, 0.47]) s.hexa([[-1.8, 0.05, q * z], [-1.8, 0.05, q * (z + 0.012)], [-2.14, 0.09, q * (z + 0.012)], [-2.14, 0.09, q * z]], [[-1.8, 0.08, q * z], [-1.8, 0.08, q * (z + 0.012)], [-2.18, 0.19, q * (z + 0.012)], [-2.18, 0.19, q * z]], C[0], 0.2);
    // mirrors
    s.box(0.64, 0.765, q * 0.46, 0.035, 0.036, 0.078, 0, D[0], null, 0.9, true); s.box(0.603, 0.765, q * 0.46, 0.003, 0.028, 0.068, 0, lin(0x8fa3b8), null, 1); s.box(0.66, 0.803, q * 0.46, 0.03, 0.006, 0.078, 0, A[0], null, 0.9, true);
    s.tube([[0.6, 0.66, q * 0.28], [0.61, 0.75, q * 0.42]], 0.012, 5, C[0]);
    // suspension: front and rear wishbones + push rods
    for (const [ax, tr, bw, h1] of [[AXLE_F, TRACK_F, 0.17, 0.44], [AXLE_R, TRACK_R, 0.2, 0.4]]) {
      const zo = q * (tr - 0.17), zi = q * bw;
      for (const dx of [-0.32, 0.32]) { s.tube([[ax + dx, h1, zi], [ax, 0.47, zo]], 0.017, 5, C[0]); s.tube([[ax + dx, 0.2, zi], [ax, 0.24, zo]], 0.017, 5, C[0]); }
      s.tube([[ax + 0.1, h1 + 0.02, zi], [ax, 0.25, zo]], 0.014, 5, C[0]);
    }
    // rear wing endplate
    s.hexa([[-2.3, 0.42, q * 0.485], [-2.3, 0.42, q * 0.505], [-2.74, 0.5, q * 0.505], [-2.74, 0.5, q * 0.485]], [[-2.22, 0.93, q * 0.485], [-2.22, 0.93, q * 0.505], [-2.76, 0.97, q * 0.505], [-2.76, 0.97, q * 0.485]], D[0], 0.7);
    s.hexa([[-2.27, 0.8, q * 0.506], [-2.27, 0.8, q * 0.512], [-2.75, 0.84, q * 0.512], [-2.75, 0.84, q * 0.506]], [[-2.23, 0.92, q * 0.506], [-2.23, 0.92, q * 0.512], [-2.755, 0.96, q * 0.512], [-2.755, 0.96, q * 0.506]], A[0], 0.8);
    s.tube([[-2.2, 0.4, q * 0.05], [-2.42, 0.76, q * 0.05]], 0.016, 5, C[0]);
  }
  // halo
  s.tube([[0.72, 0.66, 0], [0.6, 0.8, 0], [0.52, 0.895, 0]], 0.018, 7, D[0], 0.6);
  { const hoop = []; for (let i = 0; i <= 14; i++) { const a = (i / 14 - 0.5) * PI; hoop.push([-0.16 + Math.cos(a) * 0.69, 0.895 - (1 - Math.cos(a)) * 0.1, Math.sin(a) * 0.255]); } s.tube(hoop, 0.025, 7, D[0], 0.6); }
  // rear wing main plane + beam wing, exhaust, light housing
  s.hexa([[-2.3, 0.755, -0.49], [-2.3, 0.755, 0.49], [-2.56, 0.8, 0.49], [-2.56, 0.8, -0.49]], [[-2.3, 0.785, -0.49], [-2.3, 0.785, 0.49], [-2.56, 0.815, 0.49], [-2.56, 0.815, -0.49]], W[0], 0.8);
  s.hexa([[-2.3, 0.44, -0.48], [-2.3, 0.44, 0.48], [-2.52, 0.5, 0.48], [-2.52, 0.5, -0.48]], [[-2.3, 0.46, -0.48], [-2.3, 0.46, 0.48], [-2.52, 0.515, 0.48], [-2.52, 0.515, -0.48]], C[0], 0.4);
  s.tube([[-2.1, 0.47, 0], [-2.4, 0.5, 0]], 0.045, 8, G[0], 0.5);
  s.box(-2.42, 0.36, 0, 0.13, 0.085, 0.06, 0, C[0], null, 0.2, true);
  s.box(-0.3, 1.03, 0, 0.07, 0.035, 0.04, 0, lin(pal.ghost), null, 0.5, true); // camera pod

  // front wing: separate mesh, it comes off in a wreck
  const f = new Soup();
  for (const q of [1, -1]) {
    const plane = (x0i, x1i, x0o, x1o, yi, yo, zi, zo, th, rise, col) => f.hexa(
      [[x0i, yi, q * zi], [x0o, yo, q * zo], [x1o, yo + rise, q * zo], [x1i, yi + rise, q * zi]],
      [[x0i, yi + th, q * zi], [x0o, yo + th, q * zo], [x1o, yo + rise + th * 0.5, q * zo], [x1i, yi + rise + th * 0.5, q * zi]], col[0], col[1]);
    plane(2.76, 2.55, 2.6, 2.4, 0.1, 0.085, 0, 0.94, 0.022, 0.02, W);
    plane(2.56, 2.42, 2.42, 2.3, 0.15, 0.12, 0.13, 0.94, 0.018, 0.04, D);
    plane(2.43, 2.32, 2.32, 2.2, 0.21, 0.175, 0.17, 0.94, 0.016, 0.055, A);
    plane(2.33, 2.25, 2.22, 2.12, 0.28, 0.24, 0.2, 0.94, 0.014, 0.05, A);
    f.hexa([[2.66, 0.05, q * 0.935], [2.66, 0.05, q * 0.955], [2.08, 0.05, q * 0.975], [2.08, 0.05, q * 0.955]], [[2.6, 0.16, q * 0.935], [2.6, 0.16, q * 0.955], [2.08, 0.33, q * 0.975], [2.08, 0.33, q * 0.955]], D[0], 0.7);
    f.hexa([[2.6, 0.12, q * 0.07], [2.6, 0.12, q * 0.09], [2.42, 0.12, q * 0.09], [2.42, 0.12, q * 0.07]], [[2.58, 0.24, q * 0.07], [2.58, 0.24, q * 0.09], [2.36, 0.24, q * 0.09], [2.36, 0.24, q * 0.07]], C[0], 0.3);
  }
  // DRS flap, hinged at its rear top edge (origin)
  const d = new Soup();
  d.hexa([[0.22, -0.13, -0.485], [0.22, -0.13, 0.485], [0, -0.01, 0.485], [0, -0.01, -0.485]], [[0.21, -0.105, -0.485], [0.21, -0.105, 0.485], [0, 0.005, 0.485], [0, 0.005, -0.485]], A[0], 0.9);
  // wheel: slick with coloured shoulder ring, dished cover with two marks so the spin reads
  const w = new Soup(), tyre = lin(0x141416), wall = lin(0x1e1f22), ring = lin(pal.accent), rim = lin(0x2a2d34), cap = lin(0x7d8592), hw = 0.18;
  const face = (q) => [[q * (hw - 0.05), 0.0, cap, 0.5], [q * (hw - 0.05), 0.045, rim, 0.5], [q * (hw - 0.025), 0.2, rim, 0.6], [q * hw, 0.225, wall, 0], [q * hw, 0.262, ring, 0], [q * hw, 0.288, wall, 0], [q * (hw - 0.012), 0.325, tyre, 0], [q * (hw - 0.05), 0.355, tyre, 0], [q * (hw - 0.1), WHEEL_R, tyre, 0], [0, WHEEL_R, tyre, 0]];
  const mark = (i, k) => (i === 1 && k % 12 < 2 ? cap : i === 4 && (k % 12) > 4 ? wall : null);
  w.lathe(face(-1), 24, mark); // -z half
  { // +z half: mirror the finished half so the winding and normals stay right
    const n = w.p.length / 3;
    for (let i = 0; i < n; i += 3) for (const k of [0, 2, 1]) { const o = i + k; w.v([w.p[o * 3], w.p[o * 3 + 1], -w.p[o * 3 + 2]], [w.n[o * 3], w.n[o * 3 + 1], -w.n[o * 3 + 2]], [w.c[o * 3], w.c[o * 3 + 1], w.c[o * 3 + 2]], 0, 0, w.g[o]); }
  }
  return { body: s.geometry(false), wing: f.geometry(false), flap: d.geometry(false), wheel: w.geometry(false) };
}

/* ------------------------------------------------------------------ shaders */

const FOG_V = 'varying float vFogZ;', FOG_F = 'uniform vec3 uFog; uniform float uFogD; varying float vFogZ; vec3 fogged(vec3 c){ float f=1.-exp(-uFogD*uFogD*vFogZ*vFogZ); return mix(c,uFog,f); } float fogK(){ return exp(-uFogD*uFogD*vFogZ*vFogZ); }';
const GROUND_V = `attribute vec4 aG; attribute vec4 aE; varying vec4 vG; varying vec4 vE; varying vec3 vW; ${FOG_V}
void main(){ vec4 w=modelMatrix*vec4(position,1.); vW=w.xyz; vG=aG; vE=aE; vec4 m=viewMatrix*w; vFogZ=-m.z; gl_Position=projectionMatrix*m; }`;
// vG = s, lateral, hw, gravel   vE = racing line lateral, flood light, terrain shade, painted verge
const GROUND_F = `precision highp float; varying vec4 vG; varying vec4 vE; varying vec3 vW; ${FOG_F}
uniform sampler2D tN; uniform vec3 uLight,uFlood,uTar,uGrass,uGravel,uPaint,uSun,uSunC; uniform float uSheen;
void main(){
  vec4 n1=texture2D(tN,vW.xz*.013), n2=texture2D(tN,vW.xz*.23), n3=texture2D(tN,vW.zx*.057);
  float far=clamp(vFogZ/140.,0.,1.), lat=vG.y, d=abs(lat)-vG.z, aa=fwidth(d)+.0001;
  // grass: broad mown bands + tufts
  float band=sin(vG.x*.3927), bw=fwidth(vG.x)*.3927; band=smoothstep(-bw,bw,band)*clamp(1.6-bw,0.,1.);
  float nr=clamp(1.-vFogZ/45.,0.,1.); vec3 col=uGrass*(.72+.5*n1.r)*mix(.78+.44*n2.r,1.,far)*mix(1.,.72+.56*texture2D(tN,vW.xz*1.1).g,nr*.8)*(.9+.17*band)*(.86+.28*n3.r);
  col=mix(col,col*vec3(1.35,1.12,.72),smoothstep(.55,.9,n3.r)*.45)*vE.z;
  // gravel with a ragged edge
  float gv=smoothstep(.44,.56,vG.w+(n3.r-.5)*.3);
  vec3 gr=uGravel*(.78+.3*n1.r)*mix(.72+.56*n2.g,1.,far)*(.93+.07*sin(lat*5.+n3.r*3.));
  col=mix(col,gr,gv);
  // painted verge right behind the kerbs
  float pv=vE.w*(1.-smoothstep(1.9-aa,1.9+aa,d));
  col=mix(col,mix(uPaint,vec3(.05),.45)*(.6+.35*n2.r),pv*.9);
  // tarmac: aggregate, patches, streaks along the lap, rubbered line
  float onT=1.-smoothstep(-aa,aa,d);
  if(onT>0.){
    vec3 st=texture2D(tN,vec2(lat*.105,vG.x*.0045)).rgb;
    vec3 t=uTar*(.86+.3*n1.r)*mix(.8+.4*n2.g,1.,clamp(far*2.5,0.,1.))*(.86+.28*st.b);
    float q=(lat-vE.x)/2.1, q2=(lat-vE.x)/.95;
    float rub=exp(-q*q)*.26+exp(-q2*q2)*.12;
    t*=1.-rub*(.7+.6*st.r);
    float seam=1.-smoothstep(.03,.03+aa,abs(lat+.4)); t*=1.-.22*seam*(1.-far);
    float ln=(1.-smoothstep(.085,.085+aa,abs(d+.2)));
    ln*=min(1.,.17/aa+.25); t=mix(t,vec3(.86)*(.84+.24*n2.r),ln);
    vec3 V=normalize(cameraPosition-vW); vec3 R=reflect(-V,vec3(0.,1.,0.));
    float sh=pow(max(dot(R,uSun),0.),22.)*uSheen*(.35+rub*2.2)*(.6+.8*n2.g);
    float fr=pow(1.-max(V.y,0.),6.);
    t+=uSunC*sh+uFog*fr*.10*uSheen;
    col=mix(col,t,onT);
  }
  col*=uLight+uFlood*vE.y;
  gl_FragColor=vec4(fogged(col),1.);
  #include <colorspace_fragment>
}`;
// flat paint / decals / skids / ribbons: vertex colour × alpha, optionally textured, lit by the ground light
const FLAT_V = `attribute vec4 aC; attribute vec2 uv2d; varying vec4 vC; varying vec2 vU; ${FOG_V} uniform float uY;
void main(){ vC=aC; vU=uv2d; vec4 m=viewMatrix*modelMatrix*vec4(position.x,position.y+uY,position.z,1.); vFogZ=-m.z; gl_Position=projectionMatrix*m; gl_Position.z-=.0004*gl_Position.w*uBias; }`.replace('uniform float uY;', 'uniform float uY; uniform float uBias;');
const FLAT_F = `varying vec4 vC; varying vec2 vU; ${FOG_F} uniform vec3 uLit; uniform float uA;
#ifdef TEX
uniform sampler2D tMap;
#endif
void main(){ vec4 c=vC;
#ifdef TEX
c*=texture2D(tMap,vU);
#endif
c.a*=uA; if(c.a<.004) discard;
#ifdef ADD
gl_FragColor=vec4(c.rgb*fogK(),c.a);
#else
gl_FragColor=vec4(fogged(c.rgb*uLit),c.a);
#endif
#include <colorspace_fragment>
}`;
const SHADOW_V = `${FOG_V} uniform vec3 uSunD;
void main(){ vec4 p=vec4(position,1.);
#ifdef USE_INSTANCING
p=instanceMatrix*p;
#endif
p=modelMatrix*p; float h=max(p.y,0.); p.xz-=uSunD.xz/uSunD.y*h; p.y=${LAYER_Y.toFixed(3)}+.004; vec4 m=viewMatrix*p; vFogZ=-m.z; gl_Position=projectionMatrix*m; gl_Position.z-=.0004*gl_Position.w*.5; }`;
const SHADOW_F = `${FOG_F} uniform vec3 uShC; uniform float uShA; void main(){ gl_FragColor=vec4(uShC,uShA*fogK());
#include <colorspace_fragment>
}`;
const GHOST_V = `attribute float gloss; varying vec3 vN,vP; ${FOG_V}
void main(){ vec4 p=vec4(position,1.); vec3 n=normal;
#ifdef USE_INSTANCING
p=instanceMatrix*p; n=mat3(instanceMatrix)*n;
#endif
vec4 m=modelViewMatrix*p; vP=m.xyz; vN=normalMatrix*n; vFogZ=-m.z; gl_Position=projectionMatrix*m; }`;
const GHOST_F = `varying vec3 vN,vP; ${FOG_F} uniform vec3 uG; uniform float uA;
void main(){ float r=1.-abs(dot(normalize(vN),normalize(vP))); r=pow(r,1.7); vec3 c=mix(uG*.75,mix(uG,vec3(1.),.55)*1.15,r);
gl_FragColor=vec4(mix(c,uFog,(1.-fogK())*.35),uA*(.34+.66*r));
#include <colorspace_fragment>
}`;
const SKY_V = 'varying vec3 vD; void main(){ vD=position; vec4 p=projectionMatrix*vec4(mat3(viewMatrix)*position,1.); gl_Position=p.xyww; }';
const SKY_F = `precision highp float; varying vec3 vD; uniform vec3 uTop,uMid,uHor,uFog,uSun,uSunC,uCloudC; uniform float uCloud,uDisc,uStars,uT; uniform sampler2D tN;
void main(){ vec3 d=normalize(vD); float h=max(d.y,0.), s=max(dot(d,uSun),0.);
  vec3 c=mix(uHor,uMid,smoothstep(0.,.2,h)); c=mix(c,uTop,smoothstep(.1,.62,h));
  c+=uSunC*(pow(s,6.)*.16+pow(s,48.)*.3)*uDisc;
  vec2 p=d.xz/(d.y+.12); float n=texture2D(tN,p*.055+uT*.0006).r*.62+texture2D(tN,p*.17+.3-uT*.0011).r*.3+texture2D(tN,p*.6).r*.08;
  float cl=smoothstep(1.-uCloud*.72,1.12-uCloud*.38,n)*smoothstep(.015,.2,d.y);
  c=mix(c,mix(uCloudC,uCloudC*.72,smoothstep(.5,.85,n))+uSunC*pow(s,10.)*.35*uDisc,cl*.86);
  c+=uSunC*(smoothstep(.9994,.99985,s)*1.4+pow(s,900.)*.8)*uDisc*(1.-cl*.6);
  if(uStars>0.){ vec2 q=d.xz/(d.y+.35)*46.; vec2 i=floor(q); vec2 f=fract(q)-.5; float r=fract(sin(dot(i,vec2(12.9898,78.233)))*43758.5453); float st=step(.965,r)*smoothstep(.13,.0,length(f+(r-.98)*9.)); c+=vec3(.8,.88,1.)*st*uStars*smoothstep(.03,.3,d.y)*(1.-cl); }
  // two ridgelines of distant hills
  float a=atan(d.z,d.x); float r1=.034+.012*sin(a*5.+1.)+.008*sin(a*13.)+.004*sin(a*31.+2.), r2=.017+.007*sin(a*8.+4.)+.005*sin(a*19.+1.);
  float w=fwidth(d.y)+.0006; c=mix(c,mix(uFog,uMid*.6+uTop*.2,.32),1.-smoothstep(r1-w,r1+w,d.y)); c=mix(c,mix(uFog,uTop*.5,.34),1.-smoothstep(r2-w,r2+w,d.y));
  c=mix(c,uFog,1.-smoothstep(-.012,.012,d.y));
  gl_FragColor=vec4(c,1.);
  #include <colorspace_fragment>
}`;
const PART_V = `attribute vec4 iP; attribute vec4 iV; attribute vec4 iC; attribute vec2 iK; varying vec4 vC; varying vec2 vU; varying float vAdd; ${FOG_V}
void main(){ vec4 m=viewMatrix*vec4(iP.xyz,1.); vec2 q=position.xy;
  if(iV.w>.5){ vec4 e=viewMatrix*vec4(iP.xyz-iV.xyz,1.); vec2 a=m.xy-e.xy; float l=length(a); vec2 u=l>1e-4?a/l:vec2(1.,0.); m.xyz=mix(m.xyz,e.xyz,.5); m.xy+=u*q.x*(l+iP.w*.5)+vec2(-u.y,u.x)*q.y*iP.w; }
  else { float c=cos(iV.x),s=sin(iV.x); m.xy+=vec2(c*q.x-s*q.y,s*q.x+c*q.y)*iP.w; }
  vC=iC; vAdd=iK.y; vU=vec2((position.x+.5+iK.x)*.25,position.y+.5); vFogZ=-m.z; gl_Position=projectionMatrix*m;
  if(iV.w<.5&&iV.y>0.){ vec4 z=projectionMatrix*vec4(m.xy,min(m.z+iV.y,-.4),1.); gl_Position.z=z.z/z.w*gl_Position.w; } }`;
const PART_F = `varying vec4 vC; varying vec2 vU; varying float vAdd; ${FOG_F} uniform sampler2D tMap;
void main(){ float a=texture2D(tMap,vU).a*vC.a*mix(smoothstep(1.5,6.,vFogZ),1.,vAdd); if(a<.003) discard; float k=fogK(); vec3 c=mix(mix(uFog,vC.rgb,k),vC.rgb*k,vAdd);
gl_FragColor=vec4(c,1.);
#include <colorspace_fragment>
gl_FragColor=vec4(gl_FragColor.rgb*a,a*(1.-vAdd)); }`;

/* ------------------------------------------------------------------ circuit analysis (no three.js) */

function analyse(T) {
  const n = T.n, st = T.step || 1, mod = (i) => ((Math.round(i) % n) + n) % n;
  const k = new Float32Array(n), win = Math.max(1, Math.round(5 / st));
  let acc = 0;
  for (let j = -win; j <= win; j++) acc += T.curv[mod(j)];
  for (let i = 0; i < n; i++) { k[i] = acc / (win * 2 + 1); acc += T.curv[mod(i + win + 1)] - T.curv[mod(i - win)]; }
  // corners
  const corners = [], TH = 1 / 170;
  let o = 0;
  while (o < n && Math.abs(k[o]) > TH) o++;
  for (let q = 0; q < n;) {
    const i = mod(o + q);
    if (Math.abs(k[i]) <= TH) { q++; continue; }
    const sg = Math.sign(k[i]);
    let len = 0, mx = 0, apex = i;
    while (q + len < n && Math.abs(k[mod(i + len)]) > TH && Math.sign(k[mod(i + len)]) === sg) { const a = Math.abs(k[mod(i + len)]); if (a > mx) { mx = a; apex = mod(i + len); } len++; }
    if (len * st > 10) corners.push({ i, len, sg, r: 1 / mx, apex });
    q += len;
  }
  // speed profile → braking zones
  const v = new Float32Array(n);
  for (let i = 0; i < n; i++) v[i] = Math.min(88, Math.sqrt(30 / Math.max(0.0008, Math.abs(k[i]) - 0.0045)));
  for (let q = 2 * n; q > 0; q--) { const i = mod(q), j = mod(q + 1); v[i] = Math.min(v[i], Math.sqrt(v[j] * v[j] + 2 * 38 * st)); }
  for (const c of corners) { // heavy stop: fast arrival, slow apex
    let vmax = 0; for (let q = 0; q < 170 / st; q++) { const j = mod(c.i - q); if (q > 25 / st && Math.abs(k[j]) > 1 / 90) break; vmax = Math.max(vmax, v[j]); }
    c.v = v[c.apex]; c.drop = Math.min(88, vmax) - c.v;
    c.free = 0; while (c.free < 200 / st && Math.abs(k[mod(c.i - 2 - c.free)]) < 1 / 110) c.free++;
  }
  const slow = corners.filter((c) => c.r < 60);
  const kerbs = Array.isArray(T.kerbs) && T.kerbs.length ? T.kerbs : corners.filter((c) => c.r < 130).flatMap((c) => [
    { from: mod(c.i - 6 / st), to: mod(c.i + c.len + 4 / st), side: c.sg },
    { from: mod(c.i + c.len * 0.75), to: mod(c.i + c.len + 34 / st), side: -c.sg },
  ]);
  const drs = Array.isArray(T.drs) ? T.drs : [];
  // racing line: relax a coarse elastic strip toward minimum curvature
  const m = Math.max(24, Math.round((n * st) / 5)), idx = Int32Array.from({ length: m }, (_, i) => mod((i * n) / m)), l = new Float32Array(m), px = new Float64Array(m), py = new Float64Array(m);
  const put = (i) => { const j = idx[i]; px[i] = T.cx[j] + T.nx[j] * l[i]; py[i] = T.cy[j] + T.ny[j] * l[i]; };
  for (let i = 0; i < m; i++) put(i);
  for (let it = 0; it < 260; it++) for (let i = 0; i < m; i++) {
    const a = (i + m - 2) % m, b = (i + m - 1) % m, c = (i + 1) % m, d = (i + 2) % m, j = idx[i], lim = T.hw[j] - 1.7;
    const X = (-px[a] + 4 * px[b] + 4 * px[c] - px[d]) / 6, Y = (-py[a] + 4 * py[b] + 4 * py[c] - py[d]) / 6;
    l[i] = clamp(l[i] + ((X - px[i]) * T.nx[j] + (Y - py[i]) * T.ny[j]) * 0.85, -lim, lim); put(i);
  }
  const line = new Float32Array(n);
  for (let i = 0; i < n; i++) { const f = (i * m) / n, a = Math.floor(f) % m; line[i] = lerp(l[a], l[(a + 1) % m], f - Math.floor(f)); }
  return { n, st, mod, k, corners, slow, kerbs, drs, line, v };
}
const inRange = (i, from, to) => (from <= to ? i >= from && i <= to : i >= from || i <= to);

/** Crash clustering shared by 3D and fallback views. */
class CrashMemory {
  constructor() { this.clear(null); }
  clear(T) {
    this.list = []; this.cells = new Map(); this.dirty = true; this.clusters = []; this.max = 0;
    if (T) { const b = T.bounds; this.x = b.minX - 20; this.y = b.minY - 20; this.w = Math.ceil((b.maxX - b.minX + 40) / HEAT_CELL); this.h = Math.ceil((b.maxY - b.minY + 40) / HEAT_CELL); this.d = new Float32Array(this.w * this.h); } else this.d = null;
  }
  add(cr) {
    if (!this.d || !cr || !Number.isFinite(cr.x) || !Number.isFinite(cr.y)) return null;
    const o = { x: cr.x / 10, y: cr.y / 10, h: ((+cr.h || 0) * PI) / 180, k: cr.k === 's' ? 's' : 'w', n: 0, crowd: 0, id: (Math.abs(cr.x * 7 + cr.y * 13) | 0) };
    const key = Math.floor(o.x / 3) * 65536 + Math.floor(o.y / 3) + (o.k === 's' ? 0.5 : 0);
    const wide = `${Math.floor(o.x / 7)},${Math.floor(o.y / 7)}${o.k}`; o.crowd = this.cells.get(wide) || 0; this.cells.set(wide, o.crowd + 1); // busy spots fade instead of turning into tar
    o.n = this.cells.get(key) || 0; this.cells.set(key, o.n + 1);
    if (this.list.length >= 6000) return null;
    this.list.push(o);
    const w = o.k === 's' ? 0.35 : 1, cx = (o.x - this.x) / HEAT_CELL, cy = (o.y - this.y) / HEAT_CELL;
    for (let y = Math.max(0, Math.floor(cy - 5)); y <= Math.min(this.h - 1, cy + 5); y++) for (let x = Math.max(0, Math.floor(cx - 5)); x <= Math.min(this.w - 1, cx + 5); x++) {
      const v = (this.d[y * this.w + x] += w * Math.exp(-((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2) / 6.5));
      if (v > this.max) this.max = v;
    }
    this.dirty = true;
    return o;
  }
  /** heat canvas + the worst spots */
  refresh(canvas) {
    this.dirty = false;
    const { w, h, d } = this;
    if (canvas) {
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      const g = canvas.getContext('2d'), im = g.createImageData(w, h), p = im.data, k = Math.max(3.5, this.max * 0.3);
      for (let i = 0; i < d.length; i++) {
        const v = d[i], t = v < 0.25 ? 0 : 1 - Math.exp(-(v - 0.25) / k), o = i * 4;
        p[o] = Math.min(255, 190 + t * 90); p[o + 1] = t < 0.45 ? 24 + t * 150 : 92 + (t - 0.45) * 260; p[o + 2] = t < 0.7 ? 30 : 30 + (t - 0.7) * 330; p[o + 3] = Math.min(255, t * 330);
      }
      g.putImageData(im, 0, 0);
    }
    this.clusters = [];
    const tmp = Float32Array.from(d), R = Math.ceil(34 / HEAT_CELL);
    for (let q = 0; q < 3; q++) {
      let bi = -1, bv = 2.5;
      for (let i = 0; i < tmp.length; i++) if (tmp[i] > bv) { bv = tmp[i]; bi = i; }
      if (bi < 0) break;
      const X = bi % w, Y = (bi / w) | 0, x = this.x + (X + 0.5) * HEAT_CELL, y = this.y + (Y + 0.5) * HEAT_CELL;
      let count = 0;
      for (const c of this.list) if (c.k === 'w' && (c.x - x) ** 2 + (c.y - y) ** 2 < 400) count++;
      for (let yy = Math.max(0, Y - R); yy < Math.min(h, Y + R); yy++) for (let xx = Math.max(0, X - R); xx < Math.min(w, X + R); xx++) if ((xx - X) ** 2 + (yy - Y) ** 2 < R * R) tmp[yy * w + xx] = 0;
      if (count >= 5 && (q === 0 || count > (this.clusters[0]?.count || 0) * 0.2)) this.clusters.push({ x, y, count, label: `${count} WRECKED HERE` });
    }
  }
}

/* ================================================================== renderer */

export function createRenderer(canvas) {
  // a 2D layer stacked right over the WebGL canvas: names, arrows, call-outs
  const hud = document.createElement('canvas');
  hud.setAttribute('aria-hidden', 'true');
  hud.style.cssText = 'position:absolute;pointer-events:none;left:0;top:0;width:0;height:0;display:block';
  const attach = () => { if (canvas.parentNode && hud.parentNode !== canvas.parentNode) canvas.parentNode.insertBefore(hud, canvas.nextSibling); };
  attach();
  let gl = null;
  try {
    const weak = (navigator.deviceMemory || 8) <= 2 || (navigator.hardwareConcurrency || 8) <= 2 && /Android|iPhone/.test(navigator.userAgent);
    gl = new THREE.WebGLRenderer({ canvas, antialias: !weak, alpha: false, stencil: true, powerPreference: 'high-performance' });
  } catch (err) {
    console.warn('GHOSTLINE: no WebGL, using the flat view', err?.message || err);
  }
  return gl ? create3D(canvas, hud, attach, gl) : createFallback(canvas, hud, attach);
}

function watchReducedMotion(set) {
  try {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    set(mq.matches);
    mq.addEventListener?.('change', (e) => set(e.matches));
  } catch { /* no matchMedia */ }
}

function create3D(canvas, hud, attach, gl) {
  gl.outputColorSpace = THREE.SRGBColorSpace;
  gl.toneMapping = THREE.NoToneMapping;
  gl.info.autoReset = false;
  const rnd = lcg(0x6c057), scene = new THREE.Scene(), g2 = hud.getContext('2d');
  scene.matrixWorldAutoUpdate = true;
  const persp = new THREE.PerspectiveCamera(60, 1, 0.25, 4200), ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 4000);
  let view = persp;
  let FONT = COND, W = 0, H = 0, cssW = 0, cssH = 0, dpr = 1, reduced = false;
  let quality = 'high', qualityLocked = false, level = 0, winMs = 0, winN = 0, baseAvg = 0;
  watchReducedMotion((v) => { reduced = v; });

  /* ------------------------------------------------------------ shared uniforms and materials */
  const U = {
    uFog: { value: new THREE.Vector3() }, uFogD: { value: 0.001 }, uLight: { value: new THREE.Vector3(1, 1, 1) }, uFlood: { value: new THREE.Vector3() }, uLit: { value: new THREE.Vector3(1, 1, 1) },
    uSun: { value: new THREE.Vector3(0, 1, 0) }, uSunD: { value: new THREE.Vector3(0, 1, 0) }, uSunC: { value: new THREE.Vector3(1, 1, 1) }, uSheen: { value: 1 },
    uTar: { value: new THREE.Vector3() }, uGrass: { value: new THREE.Vector3() }, uGravel: { value: new THREE.Vector3() }, uPaint: { value: new THREE.Vector3() },
    uShC: { value: new THREE.Vector3() }, uShA: { value: 0.4 }, uG: { value: new THREE.Vector3() },
    uTop: { value: new THREE.Vector3() }, uMid: { value: new THREE.Vector3() }, uHor: { value: new THREE.Vector3() }, uCloudC: { value: new THREE.Vector3() }, uCloud: { value: 0 }, uDisc: { value: 0 }, uStars: { value: 0 }, uT: { value: 0 },
  };
  const tex = (c, o = {}) => { const t = new THREE.CanvasTexture(c); t.colorSpace = o.raw ? THREE.NoColorSpace : THREE.SRGBColorSpace; if (o.wrap) t.wrapS = t.wrapT = THREE.RepeatWrapping; if (o.wrapS) t.wrapS = THREE.RepeatWrapping; t.anisotropy = Math.min(o.aniso || 1, gl.capabilities.getMaxAnisotropy()); return t; };
  const noise = tex(buildNoise(rnd), { raw: true, wrap: true, aniso: 4 });
  const marks = tex(buildMarks(rnd), { aniso: 4 }), sprites = tex(buildSprites(rnd), { raw: true });
  const fenceTex = tex(buildFenceTex(), { wrap: true, aniso: 4 });
  const shader = (vertexShader, fragmentShader, uniforms, o = {}) => new THREE.ShaderMaterial({ vertexShader, fragmentShader, uniforms: { ...U, ...uniforms }, fog: false, ...o });
  const mGround = shader(GROUND_V, GROUND_F, { tN: { value: noise } }, { side: THREE.DoubleSide });
  const flat = (o = {}) => shader(FLAT_V, FLAT_F, { uY: { value: o.y || 0 }, uBias: { value: o.bias || 0.3 }, uA: { value: 1 }, tMap: { value: o.map || null } }, {
    transparent: true, depthWrite: false, side: THREE.DoubleSide, depthTest: o.depthTest !== false, defines: { ...(o.map ? { TEX: 1 } : {}), ...(o.add ? { ADD: 1 } : {}) }, blending: o.add ? THREE.AdditiveBlending : THREE.NormalBlending });
  const mPaint = flat({ y: LAYER_Y - 0.004, bias: 0.15 }), mDecal = flat({ y: LAYER_Y, map: marks, bias: 0.25 }), mSkid = flat({ y: LAYER_Y + 0.001, bias: 0.3 }), mTrail = flat({ y: LAYER_Y + 0.02, add: true, bias: 0.6 });
  const mPath = flat({ y: 1.2, depthTest: false }), heatCanvas = mkCanvas(4, 4);
  const mShadow = shader(SHADOW_V, SHADOW_F, {}, { transparent: true, depthWrite: false, side: THREE.DoubleSide, stencilWrite: true, stencilFunc: THREE.EqualStencilFunc, stencilRef: 0, stencilZPass: THREE.IncrementStencilOp });
  const mSky = shader(SKY_V, SKY_F, { tN: { value: noise } }, { side: THREE.BackSide, depthWrite: false });
  const mGhost = shader(GHOST_V, GHOST_F, { uA: { value: 1 } }, { transparent: true, depthWrite: false });
  const mGhostPre = new THREE.MeshBasicMaterial({ colorWrite: false });
  const mPart = shader(PART_V, PART_F, { tMap: { value: sprites } }, { transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendEquation: THREE.AddEquation });
  const mProps = new THREE.MeshLambertMaterial({ vertexColors: true, emissive: 0xffffff, emissiveIntensity: 0.1 }), mWall = new THREE.MeshLambertMaterial({ vertexColors: true, emissive: 0xffffff, emissiveIntensity: 0.1 });
  const mFence = new THREE.MeshLambertMaterial({ map: fenceTex, transparent: true, depthWrite: false, side: THREE.DoubleSide, emissive: 0x333333, emissiveMap: fenceTex });
  const mTree = new THREE.MeshLambertMaterial({ vertexColors: true });
  const mKerb = new THREE.MeshLambertMaterial({ vertexColors: true });
  const mLamp = new THREE.MeshBasicMaterial({ vertexColors: true });
  const env = new THREE.CubeTexture(Array.from({ length: 6 }, () => mkCanvas(64, 64)));
  env.colorSpace = THREE.SRGBColorSpace;
  const mCar = new THREE.MeshPhongMaterial({ vertexColors: true, shininess: 70, specular: 0x555555, envMap: env, combine: THREE.MixOperation, reflectivity: 0.8 });
  mCar.onBeforeCompile = (s) => { // per-vertex gloss with a Fresnel falloff
    s.vertexShader = s.vertexShader.replace('#include <common>', 'attribute float gloss; varying float vGloss;\n#include <common>').replace('#include <begin_vertex>', '#include <begin_vertex>\nvGloss=gloss;');
    s.fragmentShader = s.fragmentShader.replace('#include <common>', 'varying float vGloss;\n#include <common>').replace('#include <specularmap_fragment>', 'float specularStrength=vGloss;')
      .replace('#include <envmap_fragment>', 'specularStrength*=.05+.5*pow(1.-clamp(abs(dot(normal,normalize(vViewPosition))),0.,1.),3.);\n#include <envmap_fragment>');
  };
  scene.fog = new THREE.FogExp2(0, 0.001);
  const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1), sun = new THREE.DirectionalLight(0xffffff, 1);
  scene.add(hemi, sun, sun.target);
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), mSky);
  sky.frustumCulled = false; sky.renderOrder = 5; mSky.transparent = false;
  scene.add(sky);

  let accent = [90, 200, 255], ghostRgb = [190, 170, 255], pal = dayColors(200), look = LOOKS[2];
  const aLin = new Float32Array(3), gLin = new Float32Array(3), smokeLin = new Float32Array(3), dustLin = new Float32Array(3);

  /* ------------------------------------------------------------ track state */
  let T = null, A = null, world = null; // world = THREE.Group of everything belonging to the current track
  const mem = new CrashMemory();
  let disposables = [], lampMesh = null, flagT = 0;
  const mesh = (geo, mat, order = 0, shadow = false) => {
    const m = new THREE.Mesh(geo, mat); m.renderOrder = order; m.frustumCulled = false; m.matrixAutoUpdate = false; world.add(m); disposables.push(geo);
    if (shadow && look.shadow) { const s = new THREE.Mesh(geo, mShadow); s.renderOrder = 14; s.frustumCulled = false; s.matrixAutoUpdate = false; world.add(s); }
    return m;
  };
  const px = (i, l) => T.cx[i] + T.nx[i] * l, pz = (i, l) => T.cy[i] + T.ny[i] * l;
  let near = null; // distance to the nearest centreline sample, metres
  function buildNear() {
    const pts = []; for (let i = 0; i < T.n; i += Math.max(1, Math.round(4 / A.st))) pts.push(T.cx[i], T.cy[i]);
    near = (x, y) => { let b = 1e18; for (let i = 0; i < pts.length; i += 2) { const dx = pts[i] - x, dy = pts[i + 1] - y, d = dx * dx + dy * dy; if (d < b) b = d; } return Math.sqrt(b); };
  }

  function setTrack(track) {
    if (track === T) return;
    if (world) { scene.remove(world); for (const d of disposables) d.dispose(); disposables = []; world = null; lampMesh = null; }
    T = track || null; A = null; near = null;
    mem.clear(T); decals.n = 0; decals.sync = true; skids.n = skids.head = 0; skids.mesh.geometry.setDrawRange(0, 0); decals.mesh.geometry.setDrawRange(0, 0);
    ghostAn = playerAn = null; pathRev++;
    mem.dirty = false; heatMesh.visible = false;
    resetRun();
    if (!T) return;
    A = analyse(T);
    look = lookFor(T);
    applyLook();
    world = new THREE.Group(); scene.add(world);
    buildNear();
    const r = lcg((T.seed >>> 0) ^ 0x51a7);
    const pylons = floodlights(r);
    buildGround(pylons); buildTerrain(r); buildKerbs(); buildWalls(); buildPaint(); buildProps(r, pylons); buildTrees(r);
    buildTvCams(r);
    setCars();
  }

  function applyLook() {
    pal = dayColors(T.hue); accent = pal.accent; ghostRgb = pal.ghost;
    aLin.set(lin(accent)); gLin.set(lin(ghostRgb));
    const L = look, set = (u, c, k) => U[u].value.fromArray(lin(c, k));
    set('uFog', L.fog); U.uFogD.value = L.fogD; U.uLight.value.fromArray(L.light);
    U.uFlood.value.set(1.0 * L.flood, 0.95 * L.flood, 0.84 * L.flood);
    U.uLit.value.fromArray(L.light).addScaledVector(U.uFlood.value, 0.55);
    U.uSun.value.fromArray(L.dir); set('uSunC', L.sun); U.uSheen.value = L.disc ? 0.75 : 0.3;
    U.uSunD.value.fromArray(L.dir);
    set('uTar', 0x55575e); set('uGrass', L.grass); set('uGravel', 0xc7ac7c); set('uPaint', pal.paint);
    dimmed = false; set('uShC', L.shadowC); U.uShA.value = L.shadow; U.uG.value.fromArray(gLin);
    set('uTop', L.top); set('uMid', L.mid); set('uHor', L.hor); set('uCloudC', L.cloudC); U.uCloud.value = L.cloud; U.uDisc.value = L.disc; U.uStars.value = L.stars;
    scene.fog.color.setHex(L.fog); scene.fog.density = L.fogD; scene.background = null; gl.setClearColor(L.fog, 1);
    hemi.color.setHex(L.amb); hemi.groundColor.setHex(L.gnd); hemi.intensity = PI * (L.ambI + L.flood * 0.12);
    sun.color.setHex(L.sun); sun.intensity = PI * (L.sunI + L.flood * 0.25);
    sun.position.set(L.dir[0] * 100, L.dir[1] * 100, L.dir[2] * 100);
    mProps.emissiveIntensity = mWall.emissiveIntensity = 0.1 + L.flood * 0.3;
    const smoke = lin(0xe6e8ec), dust = lin(0x9c8a5e), lit = U.uLit.value;
    smokeLin.set([smoke[0] * lit.x, smoke[1] * lit.y, smoke[2] * lit.z]); dustLin.set([dust[0] * lit.x, dust[1] * lit.y, dust[2] * lit.z]);
    // small painted reflection cube: sky gradient, bright horizon, dark ground, a soft sun
    const css = (c) => `#${c.toString(16).padStart(6, '0')}`;
    env.images.forEach((c, f) => {
      const g = c.getContext('2d');
      if (f === 2) { g.fillStyle = css(L.top); g.fillRect(0, 0, 64, 64); if (L.flood > 0.3) { g.fillStyle = '#fff'; for (let i = 0; i < 4; i++) g.fillRect(8 + i * 14, 28, 8, 5); } } else if (f === 3) { g.fillStyle = L.flood > 0.5 ? '#14181c' : '#3b3d3a'; g.fillRect(0, 0, 64, 64); } else {
        const gr = g.createLinearGradient(0, 0, 0, 64); gr.addColorStop(0, css(L.top)); gr.addColorStop(0.3, css(L.mid)); gr.addColorStop(0.49, css(L.hor)); gr.addColorStop(0.5, L.flood > 0.5 ? '#1c2126' : '#4c5144'); gr.addColorStop(1, L.flood > 0.5 ? '#0c0e11' : '#2c2e2c');
        g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
        if (L.flood > 0.3) { g.fillStyle = '#fffbe0'; for (let i = 0; i < 3; i++) g.fillRect(6 + i * 22, 20, 9, 4); }
      }
    });
    env.needsUpdate = true;
  }

  /* ------------------------------------------------------------ static world */
  function floodlights(r) {
    const out = [];
    if (look.flood < 0.3) return out;
    const gap = Math.round(62 / A.st);
    for (let i = 0, q = 0; i < A.n - gap / 2; i += gap, q++) {
      let side = q & 1 ? 1 : -1;
      for (const s of [side, -side]) { const l = s * (T.hw[i] + T.shoulder + 5), x = px(i, l), z = pz(i, l); if (near(x, z) > T.hw[i] + T.shoulder + 3) { out.push({ x, z, i, s, h: 17 }); break; } }
    }
    return out;
  }
  function floodAt(x, z, pylons) { // ground light from the pylons, aimed at the road
    if (!pylons.length) return 0;
    let v = 0.3;
    for (const p of pylons) { const tx = px(p.i, 0), tz = pz(p.i, 0), d2 = (x - tx) ** 2 + (z - tz) ** 2; if (d2 < 4900) v += 0.62 * Math.exp(-d2 / 620); }
    return Math.min(1.15, v);
  }
  /** Inside of tight corners the offset curve would fold over itself; stop at the centre of curvature. */
  function innerLimit(i, side, w) { const k = A.k[i] * side; return k > 0 ? Math.min(w, 0.96 / k) : w; }

  function buildGround(pylons) {
    const n = A.n, stp = Math.max(1, Math.round(2 / A.st)), rows = Math.floor(n / stp), cols = 9;
    const P = [], G = [], E = [], I = [];
    const gravel = [new Float32Array(n), new Float32Array(n)], verge = [new Float32Array(n), new Float32Array(n)];
    for (const c of A.corners) { // gravel trap on the outside of the slow ones, from the braking point through the exit
      if (c.r > 75) { continue; }
      const a = gravel[c.sg > 0 ? 1 : 0], from = -26 / A.st, to = c.len + 20 / A.st, ramp = 12 / A.st;
      for (let q = from; q < to; q++) { const j = A.mod(c.i + q), v = clamp(Math.min(q - from, to - q) / ramp, 0, 1); a[j] = Math.max(a[j], v); }
    }
    for (const kb of A.kerbs) { const a = verge[kb.side > 0 ? 0 : 1], len = A.mod(kb.to - kb.from); for (let q = 0; q <= len; q++) a[A.mod(kb.from + q)] = 1; }
    for (let q = 0; q <= rows; q++) {
      const i = A.mod(q === rows ? 0 : q * stp), s = q === rows ? n * A.st : i * A.st, hw = T.hw[i], w = hw + T.shoulder + 0.6;
      const L = innerLimit(i, 1, w), R = innerLimit(i, -1, w);
      const lats = [-R, -Math.min(R, hw + 3.2), -Math.min(R, hw + 0.01), -hw / 2, 0, hw / 2, Math.min(L, hw + 0.01), Math.min(L, hw + 3.2), L];
      for (let k = 0; k < cols; k++) {
        const l = lats[k], x = px(i, l), z = pz(i, l), sd = l > 0 ? 0 : 1;
        P.push(x, 0, z); G.push(s, l, hw, k === 0 || k === 8 ? gravel[sd][i] : gravel[sd][i] * (k === 1 || k === 7 ? 1 : 0.0)); E.push(A.line[i], floodAt(x, z, pylons), 1, verge[sd][i]);
      }
      if (q < rows) for (let k = 0; k < cols - 1; k++) { const a = q * cols + k, b = a + cols; I.push(a, a + 1, b + 1, a, b + 1, b); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3)); g.setAttribute('aG', new THREE.Float32BufferAttribute(G, 4)); g.setAttribute('aE', new THREE.Float32BufferAttribute(E, 4)); g.setIndex(I);
    mesh(g, mGround, 0);
  }
  let hill = () => 0;
  function buildTerrain(r) {
    const b = T.bounds, mx = (b.minX + b.maxX) / 2, mz = (b.minY + b.maxY) / 2, N = 84, R = 1900, ph = [r() * 9, r() * 9, r() * 9, r() * 9];
    hill = (x, z, d) => {
      const f = smooth(70, 420, d);
      return f <= 0 ? 0 : f * (16 + 15 * Math.sin(x * 0.0061 + ph[0]) * Math.cos(z * 0.0053 + ph[1]) + 9 * Math.sin(x * 0.0147 + z * 0.0101 + ph[2]) + d * 0.022);
    };
    const P = [], G = [], E = [], I = [], hs = [], c = (u) => Math.sign(u) * (Math.abs(u) ** 1.7 * 0.82 + Math.abs(u) * 0.18) * R;
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) { const x = mx + c((i / N) * 2 - 1), z = mz + c((j / N) * 2 - 1), h = hill(x, z, near(x, z)); P.push(x, h - 0.07, z); hs.push(h); }
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
      const q = j * (N + 1) + i, a = j * (N + 1) + Math.max(0, i - 1), e = j * (N + 1) + Math.min(N, i + 1), u = Math.max(0, j - 1) * (N + 1) + i, d = Math.min(N, j + 1) * (N + 1) + i;
      const gx = (hs[e] - hs[a]) / (P[e * 3] - P[a * 3]), gz = (hs[d] - hs[u]) / (P[d * 3 + 2] - P[u * 3 + 2]), n = nrm([-gx, 1, -gz]);
      G.push((P[q * 3] + P[q * 3 + 2]) * 0.35, 999, 0, 0); E.push(0, look.flood * 0.16, clamp(0.5 + 0.5 * dot(n, look.dir) / look.dir[1], 0.55, 1.35), 0);
      if (i < N && j < N) I.push(q, q + N + 1, q + N + 2, q, q + N + 2, q + 1);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3)); g.setAttribute('aG', new THREE.Float32BufferAttribute(G, 4)); g.setAttribute('aE', new THREE.Float32BufferAttribute(E, 4)); g.setIndex(I);
    mesh(g, mGround, 1);
  }
  function buildKerbs() {
    const s = new Soup(), red = lin(0xd21f2b), white = lin(0xf3f4f6), blk = Math.max(1, Math.round(1.6 / A.st));
    for (const kb of A.kerbs) {
      const len = A.mod(kb.to - kb.from), sd = kb.side > 0 ? 1 : -1;
      for (let q = 0; q < len; q += blk) {
        const a = A.mod(kb.from + q), b = A.mod(kb.from + Math.min(len, q + blk)), col = ((q / blk) | 0) & 1 ? white : red;
        const e0 = Math.min(1, q / (4 / A.st)), e1 = Math.min(1, (q + blk) / (4 / A.st)), f0 = Math.min(e0, (len - q) / (4 / A.st)), f1 = Math.max(0, Math.min(e1, (len - q - blk) / (4 / A.st)));
        const prof = [[-1.45, 0.004], [-0.95, 0.042], [0.45, 0.05], [0.82, 0.0]];
        for (let k = 0; k < 3; k++) {
          const [l0, h0] = prof[k], [l1, h1] = prof[k + 1], Q = (i, l, h, f) => { const o = lerp(-0.2, l, f); return [px(i, sd * (T.hw[i] + o)), h * f + 0.004, pz(i, sd * (T.hw[i] + o))]; };
          const p = [Q(a, l0, h0, f0), Q(b, l0, h0, f1), Q(b, l1, h1, f1), Q(a, l1, h1, f0)];
          if (sd > 0) s.quad(p[0], p[1], p[2], p[3], col); else s.quad(p[1], p[0], p[3], p[2], col);
        }
      }
    }
    if (s.p.length) mesh(s.geometry(), mKerb, 0);
  }
  function buildWalls() {
    const n = A.n, stp = Math.max(1, Math.round(2 / A.st)), s = new Soup(), f = new Soup();
    const wt = tex(buildWallTex(T, pal, rnd), { wrapS: true, aniso: 8 }); disposables.push(wt); mWall.map = mWall.emissiveMap = wt; mWall.needsUpdate = true;
    const slow = new Uint8Array(n), strt = new Uint8Array(n), fence = [new Uint8Array(n), new Uint8Array(n)];
    for (const c of A.corners) if (c.r < 75) for (let q = -34 / A.st; q < c.len + 14 / A.st; q++) slow[A.mod(c.i + q)] |= c.sg > 0 ? 2 : 1; // outside: 1 = left wall, 2 = right wall
    for (let i = 0; i < n; i++) strt[i] = Math.abs(A.k[i]) < 1 / 260 ? 1 : 0;
    for (const c of A.corners) if (c.r < 140) for (let q = -20 / A.st; q < c.len + 24 / A.st; q++) fence[c.sg > 0 ? 1 : 0][A.mod(c.i + q)] = 1;
    for (let q = -170 / A.st; q < 150 / A.st; q++) { const j = A.mod(q); if (strt[j]) fence[0][j] = fence[1][j] = 1; }
    walls = [];
    for (const side of [1, -1]) {
      const bit = side > 0 ? 1 : 2, pts = [];
      for (let i = 0; i < n; i += stp) { // drop samples whose wall point belongs to another part of the bend
        const w = T.hw[i] + T.shoulder + 0.1, x = px(i, side * w), z = pz(i, side * w);
        let ok = true;
        for (let q = -90; q <= 90 && ok; q += 2) { const j = A.mod(i + q), m = T.hw[j] + T.shoulder - 0.35; if ((T.cx[j] - x) ** 2 + (T.cy[j] - z) ** 2 < m * m) ok = false; }
        if (ok) pts.push({ x, z, i, nx: -T.nx[i] * side, nz: -T.ny[i] * side });
      }
      walls.push(pts);
      let u = 0;
      for (let q = 0; q < pts.length; q++) {
        const a = pts[q], b = pts[(q + 1) % pts.length], L = Math.hypot(b.x - a.x, b.z - a.z), u0 = u, u1 = u + L / 16; u = u1;
        const tyre = slow[a.i] & bit, cell = Math.floor(((a.i * A.st) / 96)) & 3, row = tyre ? 2 : strt[a.i] && (cell === 0 || cell === 2) ? 3 : cell === 3 ? 1 : 0;
        const h = tyre ? 1.15 : row === 3 ? 1.05 : 0.98, th = tyre ? 0.9 : 0.35, v0 = 1 - (row * 64 + 62) / 256, v1 = 1 - (row * 64 + 2) / 256;
        const A0 = [a.x, 0, a.z], B0 = [b.x, 0, b.z], A1 = [a.x, h, a.z], B1 = [b.x, h, b.z], A2 = [a.x - a.nx * th, h, a.z - a.nz * th], B2 = [b.x - b.nx * th, h, b.z - b.nz * th], A3 = [A2[0], 0, A2[2]], B3 = [B2[0], 0, B2[2]];
        const topC = tyre ? lin(0x202126) : lin(0xaeb4bd), bk = lin(0x7d838c), vt = 1 - (1 * 64 + 40) / 256;
        if (side > 0) { s.quad(A0, B0, B1, A1, LIT, [u0, v0, u1, v1]); s.quad(A1, B1, B2, A2, topC, [u0, vt, u1, vt]); s.quad(B3, A3, A2, B2, bk, [u0, vt, u1, vt]); } else { s.quad(B0, A0, A1, B1, LIT, [-u1, v0, -u0, v1]); s.quad(B1, A1, A2, B2, topC, [u0, vt, u1, vt]); s.quad(A3, B3, B2, A2, bk, [u0, vt, u1, vt]); }
        if (fence[side > 0 ? 0 : 1][a.i] && L < 8) {
          const fo = 0.45 + (tyre ? 0.6 : 0), F = (p, y) => [p.x - p.nx * fo, y, p.z - p.nz * fo], fu = [(u0 * 16) / 4, 0, (u1 * 16) / 4, 0.8];
          f.quad(F(a, 0.9), F(b, 0.9), F(b, 3.9), F(a, 3.9), LIT, fu);
        }
      }
    }
    mesh(s.geometry(), mWall, 0, true);
    if (f.p.length) fenceMesh = mesh(f.geometry(), mFence, 16);
  }
  let walls = [], fenceMesh = null;

  /** Flat quad soup for painted things. */
  class Flat {
    constructor() { this.p = []; this.c = []; this.u = []; }
    quad(a, b, c, d, col, al = 1) { for (const q of [a, b, c, a, c, d]) { this.p.push(q[0], 0, q[1]); this.c.push(col[0], col[1], col[2], al); this.u.push(0, 0); } }
    at(i, s0, s1, l0, l1, col, al) { // rectangle in track space around sample i: metres along / lateral
      const x = T.cx[i], z = T.cy[i], P = (s, l) => [x + T.tx[i] * s + T.nx[i] * l, z + T.ty[i] * s + T.ny[i] * l];
      this.quad(P(s0, l0), P(s1, l0), P(s1, l1), P(s0, l1), col, al);
    }
    geometry() { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3)); g.setAttribute('aC', new THREE.Float32BufferAttribute(this.c, 4)); g.setAttribute('uv2d', new THREE.Float32BufferAttribute(this.u, 2)); return g; }
  }
  function buildPaint() {
    const f = new Flat(), w = lin(0xeff1f4), k = lin(0x0c0d10), a = lin(accent), h = T.hw[0] - 0.28, sq = (h * 2) / Math.round((h * 2) / 0.8);
    for (let r = 0; r < 3; r++) for (let q = 0; q * sq < h * 2 - 0.01; q++) f.at(0, (r - 0.2) * 0.75, (r + 0.8) * 0.75, -h + q * sq, -h + (q + 1) * sq, (q + r) & 1 ? w : k, 0.94);
    // grid: the player's box is where the sim spawns the car, the rest staggers away behind it
    const sx = T.start?.x ?? T.cx[0], sy = T.start?.y ?? T.cy[0], back = Math.hypot(sx - T.cx[0], sy - T.cy[0]), lat0 = (sx - T.cx[0]) * T.nx[0] + (sy - T.cy[0]) * T.ny[0];
    const slot = (d, l, col) => { const i = A.mod(-Math.round(d / A.st)); if (Math.abs(A.k[i]) > 1 / 200) return; f.at(i, 2.95, 3.12, l - 1.25, l + 1.25, col); f.at(i, 1.4, 3.12, l - 1.25, l - 1.1, col); f.at(i, 1.4, 3.12, l + 1.1, l + 1.25, col); };
    if (back < 40) slot(back, lat0, w);
    for (let q = 1; q < 9; q++) slot(back + 4 + q * 8, (q & 1 ? -1 : 1) * T.hw[0] * 0.44, w);
    for (const c of T.checkpoints || []) f.at(A.mod(c), -0.16, 0.16, -T.hw[A.mod(c)] + 0.3, T.hw[A.mod(c)] - 0.3, a, 0.85);
    for (const z of A.drs) { const i = A.mod(z.from), g = lin(0x20d07a), hh = T.hw[i] - 0.4; f.at(i, -0.18, 0.18, -hh, hh, g, 0.95); for (let q = -3; q <= 3; q++) f.at(i, 0.8, 3, q * hh * 0.28 - 0.12, q * hh * 0.28 + 0.12, g, 0.75); }
    for (const c of A.corners) if (c.drop > 24 && c.free * A.st > 45) for (const d of [150, 100, 50]) if (c.free * A.st > d - 6) { const i = A.mod(c.i - d / A.st); f.at(i, -0.12, 0.12, T.hw[i] - 2.2, T.hw[i] - 0.4, w, 0.8); f.at(i, -0.12, 0.12, -T.hw[i] + 0.4, -T.hw[i] + 2.2, w, 0.8); }
    mesh(f.geometry(), mPaint, 10);
  }

  function buildProps(r, pylons) {
    const s = new Soup(), lamp = new Soup(), n = A.n, hd = (i) => Math.atan2(T.ty[i], T.tx[i]), taken = [];
    const at = tex(buildAtlas(T, pal, r), { aniso: 8 }); disposables.push(at); mProps.map = mProps.emissiveMap = at; mProps.needsUpdate = true;
    const con = lin(0xb9bec6), dark = lin(0x23262e), steel = lin(0x8a919c), white = lin(0xeceef2), acc = lin(pal.paint);
    const free = (x, z, rad) => near(x, z) > rad + 14 + T.shoulder + 1 && !taken.some((t) => (t[0] - x) ** 2 + (t[1] - z) ** 2 < (t[2] + rad) ** 2);
    const clearBox = (x, z, h, hx, hz) => { for (const a of [-1, -0.5, 0, 0.5, 1]) for (const b of [-1, 1]) if (near(x + Math.cos(h) * a * hx - Math.sin(h) * b * hz, z + Math.sin(h) * a * hx + Math.cos(h) * b * hz) < T.shoulder + 8.6) return false; return true; };
    const edge = (i) => T.hw[i] + T.shoulder;

    /* overhead gantries */
    const gantry = (i, h, front, backT, lights) => {
      const w = edge(i) + 1.3, hh = hd(i), x = T.cx[i], z = T.cy[i];
      for (const q of [1, -1]) { const X = px(i, q * w), Z = pz(i, q * w); s.box(X, h / 2 + 0.6, Z, 0.35, h / 2 + 0.6, 0.35, hh, dark); s.box(X, 0.5, Z, 0.7, 0.5, 0.7, hh, con); }
      s.box(x, h + 0.2, z, 0.5, 0.14, w, hh, steel); s.box(x, h + 1.35, z, 0.5, 0.1, w, hh, steel);
      for (let q = -6; q <= 6; q++) { const l = (q / 6) * w; s.box(px(i, l), h + 0.75, pz(i, l), 0.42, 0.55, 0.06, hh, steel); }
      s.box(x - T.tx[i] * 0.62, h + 0.8, z - T.ty[i] * 0.62, 0.08, 0.72, w * 0.62, hh, dark, { back: front }); s.box(x + T.tx[i] * 0.62, h + 0.8, z + T.ty[i] * 0.62, 0.08, 0.72, w * 0.62, hh, dark, { front: backT }, 0, true);
      if (lights) { s.box(x - T.tx[i] * 0.7, h - 0.55, z - T.ty[i] * 0.7, 0.16, 0.5, 3.1, hh, lin(0x0a0b0e), null, 0, true); for (let q = 0; q < 5; q++) { const l = (2 - q) * 1.2, X = px(i, l) - T.tx[i] * 0.88, Z = pz(i, l) - T.ty[i] * 0.88; disc(lamp, X, h - 0.55, Z, -T.tx[i], -T.ty[i], 0.36); } }
    };
    gantry(A.mod(15 / A.st), 6.6, UV.name, UV.lap, true);
    { // a second bridge on the longest other straight
      let best = null, run = 0;
      for (let q = 0; q < n * 2; q++) { const j = q % n; if (Math.abs(A.k[j]) < 1 / 300) run++; else { const m = A.mod(j - run / 2), away = Math.min(m, n - m) * A.st; if (away > 220 && (!best || run > best[1])) best = [m, run]; run = 0; } }
      if (best && best[1] * A.st > 60) gantry(best[0], 6.2, UV.circuit, UV.name, false);
    }

    /* grandstands, pit building */
    const stand = (i, side, len, big) => {
      const deep = big ? 13 : 10, top = big ? 9 : 6.5, w = edge(i) + 3.2 + deep / 2, h = hd(i), x = px(i, side * w), z = pz(i, side * w);
      if (!clearBox(x, z, h, len / 2, deep / 2) || taken.some((t) => (t[0] - x) ** 2 + (t[1] - z) ** 2 < (t[2] + len / 2) ** 2)) return false;
      taken.push([x, z, len / 2 + 2]);
      const tx = T.tx[i], tz = T.ty[i], ix = -T.nx[i] * side, iz = -T.ny[i] * side; // i* points at the track
      const P = (a, y, d) => [x + tx * a + ix * d, y, z + tz * a + iz * d], mods = Math.max(1, Math.round(len / 22)), L = len / mods;
      for (let m = 0; m < mods; m++) {
        const a0 = -len / 2 + m * L + 0.3, a1 = a0 + L - 0.6, uv = r() < 0.6 ? UV.crowd : UV.crowd2, f = deep / 2, q = [P(a0, 1.6, f), P(a1, 1.6, f), P(a1, top, -f + 1), P(a0, top, -f + 1)];
        if (side > 0) s.quad(q[0], q[1], q[2], q[3], LIT, uv); else s.quad(q[1], q[0], q[3], q[2], LIT, uv);
        const bd = [P(a0, 0, f), P(a1, 0, f), P(a1, 1.7, f), P(a0, 1.7, f)], bu = m % 3 === 0 ? UV.lap : m % 3 === 1 ? UV.name : UV.chev;
        if (side > 0) s.quad(bd[0], bd[1], bd[2], bd[3], LIT, bu); else s.quad(bd[1], bd[0], bd[3], bd[2], LIT, bu);
        for (const a of [a0 - 0.3]) { const c = P(a, 0, 0); s.box(c[0], (top + 3) / 2, c[2], 0.12, (top + 3) / 2, 0.2, h, dark); const e = P(a, 0, -f + 0.6); s.box(e[0], (top + 3.4) / 2, e[2], 0.2, (top + 3.4) / 2, 0.2, h, dark); }
      }
      const b = P(0, 0, -deep / 2 + 0.4); s.box(b[0], (top + 1) / 2, b[2], len / 2, (top + 1) / 2, 0.25, h, con);
      for (const e of [-1, 1]) { const q0 = P((e * len) / 2, 0, deep / 2), q1 = P((e * len) / 2, 0, -deep / 2), q2 = P((e * len) / 2, top, -deep / 2 + 1), q3 = P((e * len) / 2, 1.6, deep / 2); s.quad(q0, q1, q2, q3, con); s.quad(q1, q0, q3, q2, con); }
      const rf = P(0, 0, -0.6), slope = 0.6; // roof
      s.box(rf[0], top + 3.3, rf[2], len / 2 + 0.6, 0.16, deep / 2 + 0.4, h, white, null, 0, true);
      const fa = P(0, 0, deep / 2 - 0.1); s.box(fa[0], top + 3.3, fa[2], len / 2 + 0.6, 0.42 * slope + 0.2, 0.12, h, acc, null, 0, true);
      return true;
    };
    // which side of the start straight has room for the pits?
    const c0 = A.mod(-20 / A.st);
    let straight = 0; while (straight < n && Math.abs(A.k[A.mod(-straight)]) < 1 / 260) straight++;
    const pitLen = clamp(straight * A.st * 0.6, 48, 96);
    let pitSide = 0;
    for (const sd of [-1, 1]) {
      const w = edge(c0) + 11, i = A.mod(-(pitLen / 2 + 4) / A.st), x = px(i, sd * w), z = pz(i, sd * w), h = hd(i);
      if (pitSide || !clearBox(x, z, h, pitLen / 2, 6)) continue;
      pitSide = sd; taken.push([x, z, pitLen / 2 + 3]);
      const mods = Math.round(pitLen / 24), L = pitLen / mods, P = (a, y, d) => [x + T.tx[i] * a - T.nx[i] * sd * d, y, z + T.ty[i] * a - T.ny[i] * sd * d];
      const wallQ = (a0, a1, y0, y1, d, uv) => { const q = [P(a0, y0, d), P(a1, y0, d), P(a1, y1, d), P(a0, y1, d)]; if (sd > 0) s.quad(q[0], q[1], q[2], q[3], LIT, uv); else s.quad(q[1], q[0], q[3], q[2], LIT, uv); };
      s.box(x, 4.6, z, pitLen / 2, 4.6, 5.4, h, con);
      for (let m = 0; m < mods; m++) { const a0 = -pitLen / 2 + m * L, a1 = a0 + L; wallQ(a0, a1, 0, 4.3, 5.45, UV.garage); wallQ(a0, a1, 5.3, 8.6, 5.45, UV.glass); wallQ(a0, a1, 4.3, 5.3, 6.6, UV.roofline); }
      const lip = P(0, 0, 6); s.box(lip[0], 4.8, lip[2], pitLen / 2, 0.5, 0.58, h, dark, null, 0, true);
      s.box(x, 9.5, z, pitLen / 2 + 0.8, 0.25, 6.6, h, white, null, 0, true); s.box(x, 10.5, z, pitLen * 0.2, 0.9, 3, h, dark);
      const tw = P(pitLen / 2 + 5, 0, 0); if (clearBox(tw[0], tw[2], h, 4, 4)) { s.box(tw[0], 7, tw[2], 2.6, 7, 2.6, h, con, { left: UV.tall, right: UV.tall, back: UV.tall, front: UV.tall }); s.box(tw[0], 15.2, tw[2], 4, 1.4, 4, h, lin(0x2c4258)); s.box(tw[0], 16.9, tw[2], 4.4, 0.3, 4.4, h, white); taken.push([tw[0], tw[2], 6]); }
    }
    for (let q = 0; q < 4; q++) stand(A.mod((-22 - q * 48) / A.st), -(pitSide || 1), 44, true);
    stand(A.mod(34 / A.st), -(pitSide || 1), 44, true); stand(A.mod(40 / A.st), pitSide || 1, 44, false);
    const bySlow = [...A.corners].sort((a, b) => a.r - b.r);
    let placed = 0;
    for (const c of bySlow) { if (placed >= 5) break; for (const off of [c.len * 0.5, -30 / A.st, c.len + 26 / A.st]) if (stand(A.mod(c.i + off), -c.sg, c.r < 40 && off === c.len * 0.5 ? 22 : 33, false)) { placed++; break; } }

    /* boards */
    const post = (i, side, uv, bw, bh, y0, off = 1.4, uvB = null) => {
      const l = side * (edge(i) + off), x = px(i, l), z = pz(i, l), h = hd(i);
      if (near(x, z) < edge(i) + 0.4) return;
      for (const e of [-1, 1]) { const o = e * bw * 0.7; s.box(x - Math.sin(h) * o, (y0 + bh) / 2, z + Math.cos(h) * o, 0.05, (y0 + bh) / 2, 0.05, h, steel); }
      s.box(x, y0 + bh, z, 0.05, bh, bw, h, dark, { back: uv, ...(uvB ? { front: uvB } : {}) }, 0, true);
    };
    for (const c of A.corners) {
      if (c.drop > 24 && c.free * A.st > 45) for (const [d, k] of [[150, 'b150'], [100, 'b100'], [50, 'b50']]) if (c.free * A.st > d - 6) { const i = A.mod(c.i - d / A.st); post(i, -c.sg, UV[k], 0.75, 1, 1.3, 0.9); post(i, c.sg, UV[k], 0.75, 1, 1.3, 0.9); }
      if (c.r < 75) { // chevrons facing the approach, on top of the outside wall
        const cnt = Math.min(5, Math.ceil((c.len * A.st) / 12) + 1);
        for (let q = 0; q < cnt; q++) {
          const i = A.mod(c.i + (c.len * (q + 0.35)) / cnt), l = -c.sg * (edge(i) + 1.0), x = px(i, l), z = pz(i, l);
          const e = A.mod(c.i - 24 / A.st), h = Math.atan2(z - T.cy[e], x - T.cx[e]);
          s.box(x, 2.1, z, 0.06, 0.8, 0.8, h, dark, { back: c.sg > 0 ? UV.chevL : UV.chevR }, 0, true); s.box(x, 0.7, z, 0.06, 0.7, 0.06, h, steel);
        }
      }
    }
    for (const z of A.drs) { const i = A.mod(z.from); post(i, 1, UV.drs, 0.95, 0.95, 1.4); post(i, -1, UV.drs, 0.95, 0.95, 1.4); }
    (T.checkpoints || []).forEach((c, q) => { const i = A.mod(c); post(i, 1, UV[q ? 's2' : 's1'], 0.75, 1, 1.5); post(i, -1, UV[q ? 's2' : 's1'], 0.75, 1, 1.5); });

    /* marshal posts, flood pylons, flag poles */
    for (let q = 0; q < n; q += Math.round(120 / A.st)) {
      const i = A.mod(q + 50 / A.st), sd = (q / 120) & 1 ? 1 : -1, l = sd * (edge(i) + 3.2), x = px(i, l), z = pz(i, l);
      if (!free(x, z, 2) && near(x, z) < edge(i) + 2) continue;
      if (taken.some((t) => (t[0] - x) ** 2 + (t[1] - z) ** 2 < (t[2] + 2) ** 2)) continue;
      const h = hd(i); s.box(x, 1.9, z, 1.2, 0.12, 1.2, h, steel); s.box(x, 2.5, z, 1.2, 0.5, 1.2, h, lin(0xf07818)); s.box(x, 4.3, z, 1.35, 0.1, 1.35, h, white, null, 0, true);
      for (const a of [-1, 1]) for (const b of [-1, 1]) s.box(x + Math.cos(h) * a - Math.sin(h) * b, 2.1, z + Math.sin(h) * a + Math.cos(h) * b, 0.06, 2.1, 0.06, h, steel);
      s.box(x - T.nx[i] * sd * 0, 3.5, z, 0.18, 0.35, 0.18, h, lin(0x222831)); s.sphere(x, 3.55, z, 0.24, 6, 4, () => [lin(0xf4b942), 0]);
    }
    halos.length = 0;
    for (const p of pylons) {
      s.box(p.x, p.h / 2, p.z, 0.22, p.h / 2, 0.22, hd(p.i), steel);
      const h = Math.atan2(T.ny[p.i] * -p.s, T.nx[p.i] * -p.s), dx = Math.cos(h), dz = Math.sin(h);
      s.box(p.x + dx * 0.3, p.h, p.z + dz * 0.3, 0.2, 0.9, 2.2, h, dark);
      const c = [p.x + dx * 0.55, p.h, p.z + dz * 0.55], X = (a, y) => [c[0] - dz * a + (y < 0 ? -dx * 0.25 : 0), c[1] + y, c[2] + dx * a + (y < 0 ? -dz * 0.25 : 0)];
      const Y = lin(0xfff6dd); lamp.quad(X(2.1, -0.8), X(-2.1, -0.8), X(-2.1, 0.8), X(2.1, 0.8), Y);
      halos.push(c[0], c[1], c[2]);
    }
    for (let q = 0; q < 10; q++) { // pennants along the start straight
      const i = A.mod((-q * 14 - 8) / A.st), sd = pitSide || 1, l = sd * (edge(i) + 2), x = px(i, l), z = pz(i, l); if (Math.abs(A.k[i]) > 1 / 200 || near(x, z) < edge(i) + 1) continue;
      s.box(x, 3.5, z, 0.05, 3.5, 0.05, hd(i), white); const t = [T.tx[i], T.ty[i]], a = [x, 6.9, z], b = [x + t[0] * 1.1, 6.7, z + t[1] * 1.1], c = [x + t[0] * 0.9, 3.4, z + t[1] * 0.9], d = [x, 3.2, z], col = q & 1 ? acc : lin(pal.ghost); s.quad(d, c, b, a, col); s.quad(c, d, a, b, col);
    }
    mesh(s.geometry(), mProps, 0, true);
    lampMesh = null;
    const g = lamp.geometry(); lampMesh = mesh(g, mLamp, 0); lampRed = g.getAttribute('color'); lampState = -2;
  }
  let lampRed = null, lampState = -2; const LAMP_V = 14 * 3, halos = [];
  function disc(s, x, y, z, nx, nz, r) { // faces (nx,nz)
    const rx = nz, rz = -nx, n = [nx, 0, nz];
    for (let k = 0; k < 14; k++) { const a = (k / 14) * TAU, b = ((k + 1) / 14) * TAU, P = (q) => [x + rx * Math.cos(q) * r, y + Math.sin(q) * r, z + rz * Math.cos(q) * r]; s.tri([x, y, z], P(a), P(b), n, n, n, [0.05, 0.01, 0.01]); }
  }
  function startLights(on, go) { // on: how many of the five are lit; go: all green
    const st = go ? 9 : on;
    if (st === lampState || !lampRed) return;
    lampState = st;
    const a = lampRed.array;
    for (let q = 0; q < 5; q++) for (let v = 0; v < LAMP_V; v++) { const o = (q * LAMP_V + v) * 3; if (go) { a[o] = 0.02; a[o + 1] = 0.75; a[o + 2] = 0.16; } else if (q < on) { a[o] = 1; a[o + 1] = 0.03; a[o + 2] = 0.02; } else { a[o] = 0.06; a[o + 1] = 0.012; a[o + 2] = 0.012; } }
    lampRed.needsUpdate = true;
  }

  function buildTrees(r) {
    const pine = new Soup(), oak = new Soup(), g0 = [lin(0x1f4a26), 0], trunk = lin(0x4a3626);
    [[1.1, 3.6, 2.15], [2.6, 5.2, 1.8], [4.2, 6.8, 1.42], [5.7, 8.3, 1.02], [7.2, 9.9, 0.62]].forEach(([y0, y1, rd], q) => { for (let k = 0; k < 10; k++) { // ragged skirts
      const j = lcg(q * 31 + k * 7 + 3), a = ((k + q * 0.5) / 10) * TAU, b = ((k + 1 + q * 0.5) / 10) * TAU, ra = rd * (k & 1 ? 0.78 : 1.08), rb = rd * (k & 1 ? 1.08 : 0.78), ya = y0 + (k & 1 ? 0.35 : 0), yb = y0 + (k & 1 ? 0 : 0.35), A1 = [Math.cos(a) * ra, ya, Math.sin(a) * ra], B1 = [Math.cos(b) * rb, yb, Math.sin(b) * rb], na = [Math.cos(a) * 0.8, 0.5, Math.sin(a) * 0.8], nb = [Math.cos(b) * 0.8, 0.5, Math.sin(b) * 0.8], v = 0.85 + j() * 0.35, lo = g0[0].map((c) => c * 0.62 * v), hi = g0[0].map((c) => c * 1.5 * v);
      pine.v(A1, na, lo, 0, 0, 0); pine.v([0, y1, 0], [0, 1, 0], hi, 0, 0, 0); pine.v(B1, nb, lo, 0, 0, 0);
    } });
    pine.box(0, 0.8, 0, 0.2, 0.8, 0.2, 0, trunk);
    const blob = (x, y, z, rad) => { const j = lcg((x * 91 + y * 17 + 7) | 0); const off = Array.from({ length: 64 }, () => 0.84 + j() * 0.3); const seg = 7, rows = 5, P = (i, k) => { const a = (i / rows) * PI, b = (k / seg) * TAU, q = i === 0 || i === rows ? 1 : off[i * 8 + (k % seg)]; return [Math.sin(a) * Math.cos(b) * q, Math.cos(a) * q * 0.82, Math.sin(a) * Math.sin(b) * q]; };
      for (let i = 0; i < rows; i++) for (let k = 0; k < seg; k++) { const q = [P(i, k), P(i, k + 1), P(i + 1, k + 1), P(i + 1, k)], V = (n) => [[x + n[0] * rad, y + n[1] * rad, z + n[2] * rad], nrm([n[0], n[1] + 0.25, n[2]]), lin(0x3f6b2a, 0.62 + 0.5 * (n[1] + 0.8)), 0, 0, 0]; if (i) { oak.v(...V(q[0])); oak.v(...V(q[1])); oak.v(...V(q[2])); } if (i < rows - 1) { oak.v(...V(q[0])); oak.v(...V(q[2])); oak.v(...V(q[3])); } } };
    blob(0, 4.6, 0, 2.7); blob(1.5, 3.6, 0.9, 1.8); blob(-1.3, 3.5, -1.1, 1.9);
    oak.box(0, 1.1, 0, 0.24, 1.1, 0.24, 0, trunk);
    const b = T.bounds, list = [], groves = Array.from({ length: 26 }, () => [lerp(b.minX - 260, b.maxX + 260, r()), lerp(b.minY - 260, b.maxY + 260, r()), 18 + r() * 60]);
    const W0 = 9 + T.shoulder;
    for (let q = 0; q < 5200 && list.length < 620; q++) {
      let x, z;
      if (r() < 0.62) { const v = groves[(r() * groves.length) | 0], a = r() * TAU, d = Math.sqrt(r()) * v[2]; x = v[0] + Math.cos(a) * d; z = v[1] + Math.sin(a) * d; } else { const i = (r() * A.n) | 0, l = (r() < 0.5 ? 1 : -1) * (W0 + 8 + r() * r() * 90); x = px(i, l); z = pz(i, l); }
      const d = near(x, z); if (d < W0 + 5.5) continue;
      if (propsNear(x, z)) continue;
      list.push([x, z, d, 0.75 + r() * 0.65, r() * TAU, Math.sin(x * 0.013) + Math.cos(z * 0.017) + r() * 0.9 > 0.7 ? 0 : 1, 0.78 + r() * 0.4]);
    }
    const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), Y = new THREE.Vector3(0, 1, 0), S = new THREE.Vector3(), Pv = new THREE.Vector3(), C = new THREE.Color();
    for (const [kind, soup] of [[0, pine], [1, oak]]) {
      const geo = soup.geometry(); disposables.push(geo);
      const all = list.filter((t) => t[5] === kind).sort((a, c) => a[2] - c[2]); if (!all.length) continue;
      const m = new THREE.InstancedMesh(geo, mTree, all.length);
      all.forEach((t, i) => { M.compose(Pv.set(t[0], hill(t[0], t[1], t[2]) - 0.15, t[1]), Q.setFromAxisAngle(Y, t[4]), S.set(t[3], t[3] * (0.85 + (t[6] - 0.78) * 0.9), t[3])); m.setMatrixAt(i, M); m.setColorAt(i, C.setRGB(t[6], t[6] * 0.98, t[6] * 0.85)); });
      m.frustumCulled = false; world.add(m); disposables.push(m);
      if (look.shadow) { const cnt = all.filter((t) => t[2] < 78).length; if (cnt) { const s = new THREE.InstancedMesh(geo, mShadow, cnt); s.instanceMatrix.copyArray(m.instanceMatrix.array.subarray(0, cnt * 16)); s.renderOrder = 14; s.frustumCulled = false; world.add(s); disposables.push(s); treeShadows.push(s); } }
    }
  }
  let treeShadows = [];
  function propsNear(x, z) { // keep foliage out of buildings: test against the merged props' coarse footprint
    if (!propsNear.g || propsNear.T !== T) {
      propsNear.T = T; const g = (propsNear.g = new Set());
      world.children.forEach((c) => { if (c.material !== mProps) return; const p = c.geometry.getAttribute('position').array; for (let i = 0; i < p.length; i += 9) { let x0 = Math.min(p[i], p[i + 3], p[i + 6]), x1 = Math.max(p[i], p[i + 3], p[i + 6]), z0 = Math.min(p[i + 2], p[i + 5], p[i + 8]), z1 = Math.max(p[i + 2], p[i + 5], p[i + 8]); for (let a = Math.floor(x0 / 4) - 1; a <= Math.floor(x1 / 4) + 1; a++) for (let b = Math.floor(z0 / 4) - 1; b <= Math.floor(z1 / 4) + 1; b++) g.add(a * 100003 + b); } });
    }
    return propsNear.g.has(Math.floor(x / 4) * 100003 + Math.floor(z / 4));
  }

  /* ------------------------------------------------------------ cars */
  let carGeo = null;
  const mCarWreck = mCar.clone(); mCarWreck.onBeforeCompile = mCar.onBeforeCompile; mCarWreck.color.setRGB(0.42, 0.4, 0.4); mCarWreck.reflectivity = 0.25;
  const _m = new THREE.Matrix4(), _m2 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3(), _s = new THREE.Vector3(1, 1, 1), _e = new THREE.Euler();
  const X1 = new THREE.Vector3(1, 0, 0), Y1 = new THREE.Vector3(0, 1, 0), Z1 = new THREE.Vector3(0, 0, 1);

  class CarView {
    constructor(isGhost) {
      this.ghost = isGhost; this.root = new THREE.Group(); this.tilt = new THREE.Group(); this.root.add(this.tilt); this.root.visible = false;
      this.mat = isGhost ? mGhost.clone() : mCar; if (isGhost) { for (const k in U) this.mat.uniforms[k] = U[k]; this.mat.uniforms.uA = { value: 1 }; }
      this.parts = []; const g = carGeo || (carGeo = buildCar(pal));
      this.body = this.part(g.body, this.tilt); this.wing = this.part(g.wing, this.tilt); this.flap = this.part(g.flap, this.tilt); this.wheels = this.part(g.wheel, this.root, 4);
      this.flap.position.set(-2.72, 0.945, 0); for (const c of this.flap.userData.twins) c.position.copy(this.flap.position);
      scene.add(this.root); this.reset();
    }
    part(geo, parent, count) {
      const mk = (mat, order) => { const m = count ? new THREE.InstancedMesh(geo, mat, count) : new THREE.Mesh(geo, mat); m.renderOrder = order; m.frustumCulled = false; parent.add(m); if (count) m.instanceMatrix.setUsage(THREE.DynamicDrawUsage); return m; };
      const m = mk(this.mat, this.ghost ? 22 : 0), twins = this.ghost ? [mk(mGhostPre, 21)] : [mk(mShadow, 15)];
      if (count) for (const t of twins) t.instanceMatrix = m.instanceMatrix;
      m.userData.twins = twins; m.userData.geo = geo; this.parts.push(m, ...twins);
      return m;
    }
    swap(g) { // new day, new colours
      for (const [m, k] of [[this.body, 'body'], [this.wing, 'wing'], [this.flap, 'flap'], [this.wheels, 'wheel']]) { m.geometry = g[k]; for (const t of m.userData.twins) t.geometry = g[k]; }
      if (!this.ghost) for (const m of this.parts) if (m.material === mShadow) m.visible = look.shadow > 0;
    }
    reset() { this.spin = 0; this.roll = this.pitch = this.drs = this.brake = 0; this.sp = NaN; this.y = 0; this.steer = 0; this.loose = -1; this.trail && (this.trail.n = 0); this.wing.visible = true; }
    show(m, v) { m.visible = v; for (const t of m.userData.twins) t.visible = v && (this.ghost || look.shadow > 0); }
    update(car, dt) {
      const sp = num(car.speed, 0), ax = Number.isFinite(this.sp) && dt > 0 ? (sp - this.sp) / dt : 0; this.sp = sp;
      const lat = clamp(num(car.av, 0) * sp, -45, 45), k = 1 - Math.exp(-dt * 9), kf = 1 - Math.exp(-dt * 16);
      this.roll += (clamp(lat / 45, -1, 1) * 0.034 - this.roll) * k; this.pitch += (clamp(ax / 45, -1, 0.6) * 0.022 - this.pitch) * k;
      this.steer += (num(car.steer, 0) * lerp(0.34, 0.13, clamp(sp / 80, 0, 1)) - this.steer) * kf;
      this.drs += ((car.drs ? 1 : 0) - this.drs) * (1 - Math.exp(-dt * 14)); this.brake += ((car.braking && sp > 6 ? 1 : 0) - this.brake) * (1 - Math.exp(-dt * (car.braking ? 7 : 2.4)));
      this.spin = (this.spin - (sp * dt * (car.lock ? 0.25 : 1)) / WHEEL_R) % TAU;
      const rough = car.surface === 2 ? 0.02 : car.surface === 1 ? 0.035 : 0.004, q = num(car.x, 0) * 2.1 + num(car.y, 0) * 1.7;
      this.y = (car.surface === 2 ? 0.045 : 0) + (Math.sin(q * 1.9) + Math.sin(q * 3.1)) * 0.5 * rough * clamp(sp / 30, 0, 1);
      const lift = car.wrecked ? 0.0 : 0;
      this.root.position.set(num(car.x, 0), 0, num(car.y, 0)); this.root.rotation.set(0, -num(car.heading, 0), 0);
      this.tilt.position.y = this.y + lift; this.tilt.rotation.set(car.wrecked ? 0.05 : -this.roll, 0, car.wrecked ? -0.035 : this.pitch);
      this.flap.rotation.z = -this.drs * 0.62; for (const t of this.flap.userData.twins) t.rotation.z = this.flap.rotation.z;
      if (car.wrecked && this.loose < 0 && !this.ghost) { this.loose = 0; this.lv = [num(car.vx, 0) * 0.5 + (rnd() - 0.5) * 8, 6 + rnd() * 3, num(car.vy, 0) * 0.5 + (rnd() - 0.5) * 8]; this.lp = [0, 0, 0]; this.show(this.wing, false); }
      if (!car.wrecked && this.loose >= 0) { this.loose = -1; this.show(this.wing, true); }
      if (this.loose >= 0) { this.loose += dt; this.lv[1] -= 18 * dt; for (let i = 0; i < 3; i++) this.lp[i] += this.lv[i] * dt; if (this.lp[1] < 0) { this.lp[1] = 0; this.lv[1] *= -0.45; this.lv[0] *= 0.75; this.lv[2] *= 0.75; } }
      for (let w = 0; w < 4; w++) {
        const front = w < 2, side = w & 1 ? 1 : -1;
        _q.setFromAxisAngle(Y1, front ? this.steer + (car.wrecked && side > 0 ? 0.6 : 0) : 0); _q2.setFromAxisAngle(Z1, this.spin * (front ? 1 : 1)); _q.multiply(_q2);
        _v.set(front ? AXLE_F : AXLE_R, WHEEL_R + this.y, side * (front ? TRACK_F : TRACK_R)); _s.set(1, 1, front ? 0.9 : 1.14);
        if (w === 0 && this.loose >= 0) { const c = Math.cos(car.heading), s = Math.sin(car.heading); _v.x += this.lp[0] * c + this.lp[2] * s; _v.z += -this.lp[0] * s + this.lp[2] * c; _v.y += this.lp[1]; _q.setFromAxisAngle(X1, this.loose * 7); _q2.setFromAxisAngle(Z1, this.loose * 9); _q.multiply(_q2); }
        this.wheels.setMatrixAt(w, _m.compose(_v, _q, _s));
      }
      this.wheels.instanceMatrix.needsUpdate = true; _s.set(1, 1, 1);
    }
  }
  const player = new CarView(false), rivals = [new CarView(true)];
  { // soft contact shadow under the player
    const m = new THREE.Mesh(new THREE.PlaneGeometry(6.6, 3.1).rotateX(-PI / 2), new THREE.MeshBasicMaterial({ map: tex(buildContact()), transparent: true, depthWrite: false, fog: false }));
    m.position.y = LAYER_Y + 0.006; m.renderOrder = 16; player.root.add(m);
  }
  const allCars = () => [player, ...rivals];
  function setCars() {
    const g = buildCar(pal); for (const c of allCars()) c.swap(g);
    if (carGeo) for (const k in carGeo) carGeo[k].dispose();
    carGeo = g;
  }

  /* ------------------------------------------------------------ dynamic flat layers: rubber, crash memory, ghost trails, paths */
  const flatGeo = (quads, tex2) => {
    const g = new THREE.BufferGeometry(), P = new Float32Array(quads * 12), C = new Float32Array(quads * 16), I = quads * 4 > 65535 ? new Uint32Array(quads * 6) : new Uint16Array(quads * 6), a = (n, arr, s) => { const b = new THREE.BufferAttribute(arr, s); b.setUsage(THREE.DynamicDrawUsage); g.setAttribute(n, b); return b; };
    for (let i = 0; i < quads; i++) { const o = i * 4; I.set([o, o + 1, o + 2, o, o + 2, o + 3], i * 6); }
    const r = { geo: g, p: a('position', P, 3), c: a('aC', C, 4), u: a('uv2d', new Float32Array(quads * 8), 2) };
    g.setIndex(new THREE.BufferAttribute(I, 1)); g.setDrawRange(0, 0);
    return r;
  };
  const dyn = (quads, mat, order) => { const b = flatGeo(quads), m = new THREE.Mesh(b.geo, mat); m.frustumCulled = false; m.renderOrder = order; scene.add(m); return { ...b, mesh: m, cap: quads, n: 0, head: 0 }; };
  const skids = dyn(SKID_CAP, mSkid, 12), decals = dyn(DECAL_CAP * 2, mDecal, 11);
  function setQuad(L, i, ax, az, bx, bz, cx, cz, dx, dz, r, g, b, a0, a1) {
    const p = L.p.array, c = L.c.array, o = i * 12, q = i * 16;
    p[o] = ax; p[o + 2] = az; p[o + 3] = bx; p[o + 5] = bz; p[o + 6] = cx; p[o + 8] = cz; p[o + 9] = dx; p[o + 11] = dz;
    for (let k = 0; k < 4; k++) { c[q + k * 4] = r; c[q + k * 4 + 1] = g; c[q + k * 4 + 2] = b; c[q + k * 4 + 3] = k < 2 ? a0 : a1; }
  }
  function touch(L, i, cnt = 1) { L.p.addUpdateRange(i * 12, cnt * 12); L.c.addUpdateRange(i * 16, cnt * 16); L.u.addUpdateRange(i * 8, cnt * 8); L.p.needsUpdate = L.c.needsUpdate = L.u.needsUpdate = true; }
  const wheel = { on: false, p: new Float32Array(8) };
  function addSkid(x0, z0, x1, z1, nx, nz, w, a0, a1, dirt) {
    const i = skids.head; skids.head = (i + 1) % SKID_CAP; skids.n = Math.min(SKID_CAP, skids.n + 1);
    const c = dirt ? 0.05 : 0.012; setQuad(skids, i, x0 - nx * w, z0 - nz * w, x0 + nx * w, z0 + nz * w, x1 + nx * w, z1 + nz * w, x1 - nx * w, z1 - nz * w, c, c * (dirt ? 0.8 : 1), c * (dirt ? 0.5 : 1), a0, a1);
    touch(skids, i); skids.geo.setDrawRange(0, skids.n * 6);
  }
  let skidA = 0;
  function layRubber(car) {
    const sp = num(car.speed, 0), slip = Math.abs(num(car.slip, 0)), hard = !car.wrecked && sp > 6 && (car.lock || car.drifting || slip > 0.14 || (car.surface === 1 && sp > 9) || (car.braking && sp > 45));
    if (!hard && !(car.wrecked && sp > 3)) { wheel.on = false; skidA = 0; return; }
    const a = car.wrecked ? 0.7 : car.lock ? 0.62 : car.drifting || slip > 0.14 ? clamp(0.3 + slip * 1.5, 0.3, 0.7) : car.surface === 1 ? 0.5 : 0.2;
    const c = Math.cos(car.heading), s = Math.sin(car.heading), P = wheel.p, front = car.lock ? AXLE_F : AXLE_R, tr = car.lock ? TRACK_F : TRACK_R;
    const lx = car.x + c * front + s * tr, lz = car.y + s * front - c * tr, rx = car.x + c * front - s * tr, rz = car.y + s * front + c * tr, d2 = (lx - P[0]) ** 2 + (lz - P[1]) ** 2;
    if (wheel.on && d2 < 0.6) return;
    if (wheel.on && d2 < 90) { const nx = -s, nz = c, dirt = car.surface === 1; addSkid(P[0], P[1], lx, lz, nx, nz, 0.16, skidA, a, dirt); addSkid(P[2], P[3], rx, rz, nx, nz, 0.16, skidA, a, dirt); skidA = a; } else skidA = 0;
    wheel.on = true; P[0] = lx; P[1] = lz; P[2] = rx; P[3] = rz;
  }

  const CELL = (i) => { const x = (i % 4) / 4, y = 1 - ((i >> 2) + 1) / 2; return [x + 0.004, y + 0.008, x + 0.246, y + 0.492]; }, CELLS = Array.from({ length: 8 }, (_, i) => CELL(i));
  function putDecal(o) {
    const stamp = (cell, hx, hz, col, a) => {
      const i = decals.head; decals.head = (i + 1) % decals.cap; decals.n = Math.min(decals.cap, decals.n + 1);
      const c = Math.cos(o.h), s = Math.sin(o.h), x = (u, v) => o.x + c * u * hx - s * v * hz, z = (u, v) => o.y + s * u * hx + c * v * hz, uv = CELLS[cell], q = decals.u.array, k = i * 8;
      setQuad(decals, i, x(-1, 1), z(-1, 1), x(1, 1), z(1, 1), x(1, -1), z(1, -1), x(-1, -1), z(-1, -1), col, col, col, a, a);
      q[k] = uv[0]; q[k + 1] = uv[1]; q[k + 2] = uv[2]; q[k + 3] = uv[1]; q[k + 4] = uv[2]; q[k + 5] = uv[3]; q[k + 6] = uv[0]; q[k + 7] = uv[3];
      touch(decals, i);
    };
    if (o.k === 's') stamp(6 + (o.id & 1), 3.2, 1.3, 1, 0.85 / (1 + o.crowd * 0.15));
    else { stamp(o.id & 3, 3.4, 3.4, 1, 0.85 / (1 + o.crowd * 0.7)); if (o.crowd < 2) stamp(4 + (o.id & 1), 2.9, 2.9, 1, o.crowd ? 0.3 : 0.75); }
    decals.geo.setDrawRange(0, decals.n * 6);
  }
  function setDecals(list) {
    if (!T) return;
    mem.clear(T); decals.n = decals.head = 0; decals.geo.setDrawRange(0, 0);
    for (const c of list || []) { const o = mem.add(c); if (o) putDecal(o); }
    for (const a of [decals.p, decals.c, decals.u]) { a.clearUpdateRanges(); a.needsUpdate = true; }
  }
  function addDecal(cr) { if (!T) return; const o = mem.add(cr); if (o) putDecal(o); }

  // heat map: a tinted plane over the circuit, overview only
  const heatTex = tex(heatCanvas), mHeat = new THREE.MeshBasicMaterial({ map: heatTex, transparent: true, depthWrite: false, depthTest: false, fog: false, opacity: 0.8, side: THREE.DoubleSide });
  const heatMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-PI / 2), mHeat); heatMesh.renderOrder = 13; heatMesh.visible = false; scene.add(heatMesh);
  let heatShape = '';
  function refreshHeat() {
    if (!mem.d) return;
    mem.refresh(heatCanvas);
    const shape = `${mem.w}x${mem.h}`; if (shape !== heatShape) { heatTex.dispose(); heatShape = shape; }
    heatTex.needsUpdate = true;
    heatMesh.scale.set(mem.w * HEAT_CELL, 1, mem.h * HEAT_CELL); heatMesh.position.set(mem.x + (mem.w * HEAT_CELL) / 2, 0.3, mem.y + (mem.h * HEAT_CELL) / 2);
  }

  // light ribbon behind each ghost
  const TR = 40, trails = dyn(TR * 6, mTrail, 20);
  class Trail { constructor() { this.x = new Float32Array(TR); this.z = new Float32Array(TR); this.t = new Float64Array(TR); this.n = 0; this.h = 0; }
    add(car) { const j = (this.h + TR - 1) % TR; if (this.n && (this.x[j] - car.x) ** 2 + (this.z[j] - car.y) ** 2 < 9) return; if (this.n && (this.x[j] - car.x) ** 2 + (this.z[j] - car.y) ** 2 > 900) this.n = 0; this.x[this.h] = car.x; this.z[this.h] = car.y; this.t[this.h] = clock; this.h = (this.h + 1) % TR; if (this.n < TR) this.n++; } }
  function drawTrails(list) {
    let q = 0;
    for (const v of list) {
      const t = v.trail; if (!t || !v.root.visible || t.n < 2) continue;
      let x0 = v.root.position.x, z0 = v.root.position.z, a0 = 0.3 * v.fade, w = 0.13;
      for (let k = 1; k <= t.n && q < trails.cap; k++) {
        const j = (t.h - k + TR) % TR, x1 = t.x[j], z1 = t.z[j], dx = x1 - x0, dz = z1 - z0, l = Math.hypot(dx, dz); if (l < 0.5) continue;
        const a1 = 0.3 * v.fade * Math.max(0, 1 - (clock - t.t[j]) / 0.8), nx = (-dz / l) * w, nz = (dx / l) * w;
        setQuad(trails, q++, x0 - nx, z0 - nz, x0 + nx, z0 + nz, x1 + nx, z1 + nz, x1 - nx, z1 - nz, gLin[0] * gLin[0], gLin[1] * gLin[1], gLin[2] * gLin[2], a0 * 1.5, a1 * 1.5);
        x0 = x1; z0 = z1; a0 = a1; if (a1 <= 0) break;
      }
    }
    trails.geo.setDrawRange(0, q * 6); trails.mesh.visible = q > 0;
    if (q) { trails.p.clearUpdateRanges(); trails.c.clearUpdateRanges(); trails.p.addUpdateRange(0, q * 12); trails.c.addUpdateRange(0, q * 16); trails.p.needsUpdate = trails.c.needsUpdate = true; }
  }

  /* ------------------------------------------------------------ particles + transient glows: one instanced draw */
  const NB = PART_CAP + GLOW_CAP, pg = new THREE.InstancedBufferGeometry();
  pg.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3)); pg.setIndex([0, 1, 2, 0, 2, 3]);
  const inst = (n, s) => { const a = new THREE.InstancedBufferAttribute(new Float32Array(NB * s), s); a.setUsage(THREE.DynamicDrawUsage); pg.setAttribute(n, a); return a; };
  const bP = inst('iP', 4), bV = inst('iV', 4), bC = inst('iC', 4), bK = inst('iK', 2);
  const partMesh = new THREE.Mesh(pg, mPart); partMesh.frustumCulled = false; partMesh.renderOrder = 30; scene.add(partMesh);
  const pk = new Uint8Array(PART_CAP); // 1 spark 2 debris 3 smoke 4 dust 5 confetti
  const [qx, qy, qz, qvx, qvy, qvz, qlife, qmax, qsize, qrot, qr, qg, qb, qa] = Array.from({ length: 14 }, () => new Float32Array(PART_CAP));
  let pHead = 0, smokeAcc = 0, sparkAcc = 0, bn = 0;
  function emit(kind, x, y, z, vx, vy, vz, life, size, c, a) {
    const i = pHead; pHead = (i + 1) % PART_CAP;
    pk[i] = kind; qx[i] = x; qy[i] = y; qz[i] = z; qvx[i] = vx; qvy[i] = vy; qvz[i] = vz; qlife[i] = qmax[i] = life; qsize[i] = size; qrot[i] = rnd() * TAU; qr[i] = c[0]; qg[i] = c[1]; qb[i] = c[2]; qa[i] = a;
  }
  function bill(cell, x, y, z, size, r, g, b, a, add, rot = 0, vx = 0, vy = 0, vz = 0, stretch = 0, bias = 0) {
    if (bn >= NB) return;
    const i = bn++, p = i * 4;
    bP.array[p] = x; bP.array[p + 1] = y; bP.array[p + 2] = z; bP.array[p + 3] = size;
    if (stretch) { bV.array[p] = vx * stretch; bV.array[p + 1] = vy * stretch; bV.array[p + 2] = vz * stretch; bV.array[p + 3] = 1; } else { bV.array[p] = rot; bV.array[p + 1] = bias; bV.array[p + 2] = 0; bV.array[p + 3] = 0; }
    bC.array[p] = r; bC.array[p + 1] = g; bC.array[p + 2] = b; bC.array[p + 3] = a; bK.array[i * 2] = cell; bK.array[i * 2 + 1] = add;
  }
  const FIRE = lin(0xffb055), HOT = lin(0xfff0c8), SCRAP = lin(0x2a2c33);
  function stepParticles(dt) {
    for (let i = 0; i < PART_CAP; i++) {
      const k = pk[i]; if (!k) continue;
      if ((qlife[i] -= dt) <= 0) { pk[i] = 0; continue; }
      const drag = Math.exp(-dt * (k === 1 ? 1.4 : k === 2 ? 0.8 : k === 5 ? 1.6 : 2.2)); qvx[i] *= drag; qvz[i] *= drag; qvy[i] = k === 3 || k === 4 ? qvy[i] * drag : qvy[i] - (k === 5 ? 3 : 12) * dt;
      qx[i] += qvx[i] * dt; qy[i] += qvy[i] * dt; qz[i] += qvz[i] * dt;
      if (qy[i] < 0.05 && k !== 3 && k !== 4) { qy[i] = 0.05; qvy[i] *= -0.4; qvx[i] *= 0.7; qvz[i] *= 0.7; }
      const f = qlife[i] / qmax[i];
      if (k === 1) bill(3, qx[i], qy[i], qz[i], qsize[i], f > 0.5 ? HOT[0] : FIRE[0], f > 0.5 ? HOT[1] : FIRE[1], f > 0.5 ? HOT[2] : FIRE[2], Math.min(1, f * 2), 1, 0, qvx[i], qvy[i], qvz[i], 0.028);
      else if (k === 2 || k === 5) { qrot[i] += dt * 11; bill(2, qx[i], qy[i], qz[i], qsize[i] * (0.4 + 0.6 * Math.abs(Math.cos(qrot[i] * 1.7))), qr[i], qg[i], qb[i], Math.min(1, f * 3), 0, qrot[i]); } else { const g = 1 + (1 - f) * 2.4; bill(0, qx[i], qy[i] + qsize[i] * g * 0.2, qz[i], qsize[i] * g, qr[i], qg[i], qb[i], qa[i] * f * Math.min(1, (1 - f) * 8 + 0.3), 0, qrot[i] + (1 - f) * 0.8); }
    }
  }
  function flushBills() {
    pg.instanceCount = bn; partMesh.visible = bn > 0; if (!bn) return;
    for (const a of [bP, bV, bC, bK]) { a.clearUpdateRanges(); a.addUpdateRange(0, bn * a.itemSize); a.needsUpdate = true; }
  }

  /* ------------------------------------------------------------ run state, events */
  let clock = 0, sinceReset = 0, camSnap = true, trauma = 0, flash = 0, flashX = 0, flashZ = 0, gone = 0;
  function resetRun() {
    pk.fill(0); trauma = flash = 0; camSnap = true; wheel.on = false; sinceReset = 0; gone = 0;
    player.reset(); for (const g of rivals) g.reset();
  }
  function handleEvents(events, car) {
    if (!events) return;
    const low = quality === 'low' ? 0.5 : 1;
    for (let q = 0; q < events.length; q++) {
      const e = events[q]; if (!e) continue;
      if (e.t === 'scrape' || e.t === 'wreck') { if (!Number.isFinite(e.x) || !Number.isFinite(e.y)) continue; }
      if (e.t === 'scrape') {
        trauma = Math.min(1, trauma + 0.3);
        const vx = car ? num(car.vx, 0) : 0, vz = car ? num(car.vy, 0) : 0;
        for (let i = 0; i < 26 * low; i++) { const f = 0.3 + rnd() * 0.7; emit(1, e.x, 0.2 + rnd() * 0.5, e.y, vx * f + (rnd() - 0.5) * 9, 1 + rnd() * 5, vz * f + (rnd() - 0.5) * 9, 0.3 + rnd() * 0.5, 0.07 + rnd() * 0.05, FIRE, 1); }
      } else if (e.t === 'wreck') {
        trauma = 1; flash = 1; flashX = e.x; flashZ = e.y;
        const vx = car ? num(car.vx, 0) : 0, vz = car ? num(car.vy, 0) : 0, C = lin(pal.paint);
        for (let i = 0; i < 60 * low; i++) emit(1, e.x, 0.4, e.y, vx * rnd() * 0.5 + (rnd() - 0.5) * 34, 2 + rnd() * 11, vz * rnd() * 0.5 + (rnd() - 0.5) * 34, 0.4 + rnd() * 0.8, 0.09, FIRE, 1);
        for (let i = 0; i < 34 * low; i++) emit(2, e.x, 0.5, e.y, vx * rnd() * 0.4 + (rnd() - 0.5) * 17, 3 + rnd() * 9, vz * rnd() * 0.4 + (rnd() - 0.5) * 17, 1.4 + rnd() * 1.4, 0.16 + rnd() * 0.42, i % 3 ? SCRAP : i % 2 ? C : [0.75, 0.76, 0.8], 1);
        for (let i = 0; i < 16 * low; i++) emit(3, e.x, 0.6, e.y, (rnd() - 0.5) * 9, 1 + rnd() * 3, (rnd() - 0.5) * 9, 1.1 + rnd() * 1.1, 1.8 + rnd() * 1.6, i % 2 ? smokeLin : [smokeLin[0] * 0.25, smokeLin[1] * 0.25, smokeLin[2] * 0.26], 0.6);
      } else if (e.t === 'finish' && T) {
        const i = A.mod(15 / A.st); for (let k = 0; k < 70 * low; k++) { const l = (rnd() * 2 - 1) * T.hw[i]; emit(5, px(i, l), 6 + rnd(), pz(i, l), T.tx[i] * rnd() * 26 + (rnd() - 0.5) * 6, 1 + rnd() * 3, T.ty[i] * rnd() * 26 + (rnd() - 0.5) * 6, 1.6 + rnd() * 1.5, 0.2 + rnd() * 0.16, k % 3 === 0 ? aLin : k % 3 === 1 ? gLin : LIT, 1); }
      }
    }
  }
  function carEffects(car, dt) {
    const sp = num(car.speed, 0), c = Math.cos(car.heading), s = Math.sin(car.heading), low = quality === 'low' ? 0.5 : 1;
    if (!car.wrecked && sp > 7 && (car.lock || car.drifting || car.surface === 1)) {
      const off = car.surface === 1; smokeAcc += dt * (off ? 46 : 58) * low;
      while (smokeAcc > 1) {
        smokeAcc -= 1; const side = rnd() < 0.5 ? -1 : 1, ax = car.lock && !off ? AXLE_F : AXLE_R - 0.3, d = side * 0.8, k = off ? dustLin : smokeLin;
        emit(off ? 4 : 3, car.x + c * ax - s * d, 0.18, car.y + s * ax + c * d, car.vx * (off ? 0.45 : 0.3) + (rnd() - 0.5) * 3, 0.8 + rnd() * (off ? 3 : 1.4), car.vy * (off ? 0.45 : 0.3) + (rnd() - 0.5) * 3, 0.45 + rnd() * 0.6, 0.6 + rnd() * 0.5, k, off ? 0.55 : 0.42);
        if (off && rnd() < 0.4) emit(2, car.x + c * ax - s * d, 0.15, car.y + s * ax + c * d, car.vx * 0.5 + (rnd() - 0.5) * 5, 2 + rnd() * 4, car.vy * 0.5 + (rnd() - 0.5) * 5, 0.6 + rnd() * 0.4, 0.09 + rnd() * 0.1, rnd() < 0.5 ? dustLin : [0.05, 0.1, 0.02], 1);
      }
    }
    // plank sparks: flat out, over kerbs and under heavy braking at speed
    const rate = car.wrecked ? 0 : (sp > 84 ? (sp - 84) * 5 : 0) + (car.surface === 2 && sp > 50 ? 34 : 0) + (car.braking && sp > 72 ? 46 : 0);
    if (rate) { sparkAcc += dt * rate * low; while (sparkAcc > 1) { sparkAcc -= 1; const b = -1.7 - rnd() * 0.5, d = (rnd() - 0.5) * 0.7, f = 0.45 + rnd() * 0.4; emit(1, car.x + c * b - s * d, 0.07, car.y + s * b + c * d, car.vx * f + (rnd() - 0.5) * 5, 0.8 + rnd() * 3.4, car.vy * f + (rnd() - 0.5) * 5, 0.22 + rnd() * 0.35, 0.045 + rnd() * 0.03, FIRE, 1); } }
    if (car.wrecked && rnd() < dt * 26) emit(3, car.x + (rnd() - 0.5), 0.7, car.y + (rnd() - 0.5), (rnd() - 0.5) * 1.5, 1.6 + rnd() * 1.6, (rnd() - 0.5) * 1.5, 1.1 + rnd(), 0.9 + rnd() * 0.8, [smokeLin[0] * 0.3, smokeLin[1] * 0.3, smokeLin[2] * 0.32], 0.5);
  }
  function carLights(v, car, dist) {
    const c = Math.cos(car.heading), s = Math.sin(car.heading), x = v.root.position.x, z = v.root.position.z, night = look.flood > 0.3 ? 1 : 0;
    const P = (f, l, fn) => fn(x + c * f - s * l, z + s * f + c * l), a = v.ghost ? 0.5 * v.fade : 1;
    // rain light: steady dim, flashing hard while braking
    const fl = car.wrecked ? 0 : car.braking ? (reduced ? 1 : Math.sin(clock * 62) > -0.25 ? 1 : 0.25) : 0.22 + 0.3 * night;
    P(-2.6, 0, (X, Z) => { bill(1, X, 0.37 + v.y, Z, 0.16, 1, 0.35, 0.3, fl * a, 1, 0, 0, 0, 0, 0, 0.12); bill(1, X, 0.37 + v.y, Z, 0.5 + 0.9 * fl, 1, 0.03, 0.02, fl * 0.6 * a, 1, 0, 0, 0, 0, 0, 1.4); });
    if (v.brake > 0.05 && !v.ghost) for (const [ax, tr] of [[AXLE_F, TRACK_F], [AXLE_R, TRACK_R]]) for (const q of [-1, 1]) for (const o of [-0.2, 0.2]) P(ax, q * tr + o, (X, Z) => bill(1, X, WHEEL_R + v.y, Z, 0.62, 1, 0.24, 0.03, v.brake * (o * q < 0 ? 0.95 : 0.7), 1));
  }

  /* ------------------------------------------------------------ cameras */
  const cam = { a: 0, av: 0, d: 7, h: 2.5, fov: 60, side: 0, roll: 0, p: 0, look: new THREE.Vector3(), pos: new THREE.Vector3() };
  let dampV = 0;
  function damp(cur, vel, target, omega, dt) { // critically damped spring, exact step
    const d = cur - target, tmp = (vel + omega * d) * dt, e = Math.exp(-omega * dt);
    dampV = (vel - omega * tmp) * e;
    return target + (d + tmp) * e;
  }
  const rad = PI / 180, aspect = () => (cssH > 0 ? cssW / cssH : 1);
  /** Vertical field of view that shows at least `h` degrees across and `v` degrees up. */
  const vfov = (h, v) => Math.min(84, Math.max(v, (2 * Math.atan(Math.tan((h * rad) / 2) / aspect())) / rad));
  function applyShake(k) {
    if (reduced || k <= 0.0005) return;
    const q = clock * 37;
    persp.position.x += (Math.sin(q * 1.31) + Math.sin(q * 2.73)) * 0.5 * k; persp.position.y += (Math.cos(q * 1.71) + Math.sin(q * 3.1)) * 0.4 * k; persp.position.z += (Math.sin(q * 1.97) + Math.cos(q * 2.4)) * 0.5 * k;
    persp.rotateZ(Math.sin(q * 1.13) * 0.03 * k);
  }
  function raceCamera(car, v, dt, mode, safe) {
    const sp = num(car.speed, 0), f = clamp(sp / 90, 0, 1.05), portrait = cssH > cssW, asp = aspect(), moving = sp > 4 && !car.wrecked;
    let target = moving ? Math.atan2(car.vy, car.vx) : car.wrecked ? cam.a : num(car.heading, 0);
    if (camSnap) target = num(car.heading, 0);
    if (moving) { // blend a little of the car's nose in, and lean toward where the road goes
      target += wrap(car.heading - target) * 0.35;
      if (T && car.idx >= 0) { const j = A.mod(car.idx + (10 + sp * 0.42) / A.st); target += clamp(wrap(Math.atan2(T.ty[j], T.tx[j]) - target), -0.9, 0.9) * (portrait ? 0.3 : 0.2); }
    }
    if (car.wrecked && !reduced) target = cam.a + dt * 0.5;
    if (camSnap) { cam.a = target; cam.av = 0; } else { const nr = damp(wrap(cam.a - target), cam.av, 0, mode === 'cockpit' ? 14 : 8.5, dt); cam.av = dampV; cam.a = wrap(target + nr); }
    const x = v.root.position.x, z = v.root.position.z, fovK = reduced ? 0.4 : f, shake = trauma * trauma * 0.9 + (reduced ? 0 : smooth(0.8, 1, f) * 0.022 + (car.surface === 2 ? 0.03 * f : car.surface === 1 ? 0.07 * f : 0));
    const lat = clamp(num(car.av, 0) * sp, -45, 45) / 45, ease = camSnap ? 1 : 1 - Math.exp(-dt * 3.2);
    persp.up.set(0, 1, 0);
    if (mode === 'cockpit') { // on the roll hoop: nose, halo and both front wheels in view
      const h = num(car.heading, 0), c = Math.cos(h), s = Math.sin(h), yaw = clamp(wrap(cam.a - h), -0.35, 0.35) * 0.6 - num(car.steer, 0) * 0.05;
      const fov = vfov(portrait ? 50 : 74, 52) + 7 * fovK; cam.fov += (fov - cam.fov) * ease;
      persp.position.set(x - c * 0.05, 1.21 + v.y, z - s * 0.05);
      const a = h + yaw, pitch = portrait ? 0.13 : 0.15;
      persp.lookAt(persp.position.x + Math.cos(a), persp.position.y - pitch - v.pitch, persp.position.z + Math.sin(a));
      persp.rotateZ(-lat * 0.035 * (reduced ? 0 : 1));
      setLens(cam.fov, 0.1); applyShake(shake * 0.22);
    } else if (mode === 'top') {
      const fov = 38, across = 46 + 26 * f, tall = (portrait ? 92 : 62) + 30 * f, hgt = Math.max(tall / (2 * Math.tan((fov * rad) / 2)), across / asp / (2 * Math.tan((fov * rad) / 2)));
      cam.h += (hgt - cam.h) * ease; if (camSnap) cam.h = hgt;
      const c = Math.cos(cam.a), s = Math.sin(cam.a), ahead = cam.h * Math.tan((fov * rad) / 2) * (portrait ? 0.3 : 0.42);
      persp.position.set(x + c * (ahead - cam.h * 0.2), cam.h, z + s * (ahead - cam.h * 0.2)); persp.up.set(c, 0, s); persp.lookAt(x + c * ahead, 0, z + s * ahead);
      setLens(fov, 1); applyShake(shake * 2);
    } else {
      // Portrait phones: a tall lens, a higher and longer boom, and the car held above the touch pads.
      const fov = (portrait ? vfov(37, 60) : vfov(60, 47)) + (portrait ? 8 : 13) * fovK, d = (portrait ? 7.4 : 6.8) + (portrait ? 1.9 : 1.5) * f, h = (portrait ? 4.3 : 2.05) + (portrait ? 0.9 : 0.45) * f;
      if (camSnap) { cam.d = d; cam.h = h; cam.fov = fov; cam.roll = 0; } else { cam.d += (d - cam.d) * ease; cam.h += (h - cam.h) * ease; cam.fov += (fov - cam.fov) * ease; cam.roll += (-lat * 0.022 - cam.roll) * ease; }
      const dd = cam.d + (car.braking && !reduced ? -0.5 : 0) * v.brake, c = Math.cos(cam.a), s = Math.sin(cam.a);
      persp.position.set(x - c * dd, cam.h, z - s * dd);
      // aim so the car's centre lands at a fixed height on screen, whatever the lens does
      const floor = clamp((num(safe?.bottom, portrait ? 110 : 40) + (portrait ? 0.128 * cssH : 46)) / Math.max(1, cssH), 0.2, 0.46), Y = 1 - 2 * Math.max(floor, portrait ? 0.3 : 0.31);
      const th = Math.atan2(cam.h - 0.55, dd), pitch = th - Math.atan(Y * Math.tan((cam.fov * rad) / 2));
      persp.lookAt(persp.position.x + c, persp.position.y - Math.tan(pitch), persp.position.z + s);
      if (!reduced) persp.rotateZ(cam.roll);
      setLens(cam.fov, 0.25); applyShake(shake * 0.55);
    }
    camSnap = false;
  }
  function setLens(fov, nearZ) {
    const a = aspect(); if (persp.fov === fov && persp.aspect === a && persp.near === nearZ) return;
    persp.fov = fov; persp.aspect = a; persp.near = nearZ; persp.updateProjectionMatrix();
  }

  // attract mode: a small TV crew. Trackside cameras pan and zoom, a helicopter orbits, a drone chases.
  let tv = [];
  const shot = { kind: '', t: 0, cam: 0, step: 0, s: 0, lx: 0, lz: 0, fov: 40 };
  function buildTvCams(r) {
    tv = []; shot.kind = ''; shot.s = 0;
    for (let i = 0, q = 0; i < A.n; i += Math.round(95 / A.st), q++) {
      let j = i, c = null; for (const k of A.corners) if (A.mod(i - k.i) < k.len) c = k;
      const side = c ? -c.sg : q & 1 ? 1 : -1, low = q % 3 === 1, l = side * (T.hw[j] + T.shoulder + (low ? 2.6 - T.shoulder : 2.4)), y = low ? 0.7 : 5 + r() * 3.5;
      const x = px(j, l), z = pz(j, l); if (near(x, z) < T.hw[j] + (low ? 1.8 : T.shoulder - 0.9) || (!low && propsNear(x, z))) continue;
      tv.push({ i: j, x, y, z });
    }
  }
  function attractCamera(lead, dt) {
    let s = shot.s, x, z, h;
    if (lead && lead.idx >= 0) { s = lead.idx; x = lead.x; z = lead.y; h = lead.heading; if (Math.abs(x - shot.lx) + Math.abs(z - shot.lz) > 60) shot.kind = ''; } else {
      s = (shot.s + (42 * dt) / A.st) % A.n; const a = Math.floor(s), b = A.mod(a + 1), f = s - a; x = lerp(T.cx[a], T.cx[b], f); z = lerp(T.cy[a], T.cy[b], f); h = Math.atan2(T.ty[a], T.tx[a]);
    }
    shot.s = s; shot.lx = x; shot.lz = z; shot.t += dt;
    const portrait = cssH > cssW;
    if (camSnap) shot.kind = '';
    if (!shot.kind || shot.t > shot.max || (shot.kind === 'side' && shot.t > 1 && ((A.mod(s - tv[shot.cam].i) * A.st > 62 && A.mod(s - tv[shot.cam].i) < A.n / 2)))) {
      shot.step++; shot.t = 0; shot.kind = shot.step % 5 === 3 ? 'heli' : shot.step % 5 === 0 ? 'drone' : 'side'; shot.max = shot.kind === 'side' ? 9 : 6;
      if (shot.kind === 'side') { let best = -1, bd = 1e9; for (let q = 0; q < tv.length; q++) { const d = A.mod(tv[q].i - s) * A.st; if (d > 60 && d < bd) { bd = d; best = q; } } if (best < 0) shot.kind = 'heli'; else shot.cam = best; }
      shot.a = h; shot.snap = true;
    }
    persp.up.set(0, 1, 0);
    if (shot.kind === 'side') {
      const c = tv[shot.cam], d = Math.hypot(c.x - x, c.z - z); persp.position.set(c.x, c.y, c.z);
      const f = clamp((2 * Math.atan((portrait ? 8 : 5.6) / Math.max(6, d))) / rad, 11, portrait ? 62 : 54); shot.fov = shot.snap ? f : lerp(shot.fov, f, 1 - Math.exp(-dt * 5));
      const lead2 = Math.min(6, d * 0.08); persp.lookAt(x + Math.cos(h) * lead2, 0.8, z + Math.sin(h) * lead2); setLens(shot.fov, 0.4);
    } else if (shot.kind === 'heli') {
      const a = shot.a + 2.5 + (reduced ? 0 : shot.t * 0.22), r = portrait ? 34 : 27; persp.position.set(x + Math.cos(a) * r, 15 + shot.t * 0.8, z + Math.sin(a) * r); persp.lookAt(x + Math.cos(h) * 5, 0.5, z + Math.sin(h) * 5); setLens(portrait ? 58 : 42, 1);
    } else {
      shot.a = shot.snap ? h : shot.a + wrap(h - shot.a) * (1 - Math.exp(-dt * 3)); const a = shot.a + PI + 0.5 - (reduced ? 0 : shot.t * 0.1), r = portrait ? 10.5 : 8.5; persp.position.set(x + Math.cos(a) * r, 2.3, z + Math.sin(a) * r); persp.lookAt(x + Math.cos(shot.a) * 7, 0.7, z + Math.sin(shot.a) * 7); setLens(portrait ? 66 : 52, 0.3);
    }
    shot.snap = false; camSnap = false;
  }

  /* ------------------------------------------------------------ overview: tilted orthographic map */
  const plan = { key: '', yaw: 0, scale: 1, l: 0, r: 0, t: 0, b: 0 };
  const TILT = 62 * rad;
  function planOverview(safe) {
    const s = safe || {}, pad = Math.max(16, Math.min(cssW, cssH) * 0.05), L = num(s.left, 0) + pad, R = num(s.right, 0) + pad, Tp = num(s.top, 0) + pad + 6, B = num(s.bottom, 0) + pad;
    const key = `${cssW}|${cssH}|${L}|${R}|${Tp}|${B}`; if (plan.key === key && plan.T === T) return;
    plan.key = key; plan.T = T; const aw = Math.max(40, cssW - L - R), ah = Math.max(40, cssH - Tp - B); let best = 0;
    for (let q = 0; q < 24; q++) { // the yaw that shows the circuit largest
      const a = (q / 24) * TAU, c = Math.cos(a), sn = Math.sin(a), k = Math.sin(TILT); let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      for (let i = 0; i < T.n; i += 4) { const X = T.cx[i] * c + T.cy[i] * sn, Y = (-T.cx[i] * sn + T.cy[i] * c) * k; if (X < x0) x0 = X; if (X > x1) x1 = X; if (Y < y0) y0 = Y; if (Y > y1) y1 = Y; }
      const m = 2 * (T.hw[0] + T.shoulder), sc = Math.min(aw / (x1 - x0 + m), ah / (y1 - y0 + m * k + 8)); // css px per metre
      if (sc > best * 1.015) { best = sc; plan.yaw = a; plan.scale = sc; const X = (x0 + x1) / 2, Y = (y0 + y1) / 2 / k; plan.x = X * c - Y * sn; plan.z = X * sn + Y * c; }
    }
    plan.cx = L + aw / 2; plan.cy = Tp + ah / 2; pathRev++; // line widths depend on the scale
    for (const c of mem.clusters) c.pos = undefined;
  }
  function overviewCamera() {
    const br = reduced ? 0 : 1, sc = plan.scale * (0.985 + 0.01 * Math.sin(clock * 0.35) * br), a = plan.yaw + Math.sin(clock * 0.19) * 0.012 * br, D = 1500;
    ortho.left = -plan.cx / sc; ortho.right = (cssW - plan.cx) / sc; ortho.top = plan.cy / sc; ortho.bottom = -(cssH - plan.cy) / sc; ortho.near = 10; ortho.far = 4000; ortho.updateProjectionMatrix();
    ortho.up.set(0, 1, 0); ortho.position.set(plan.x - Math.sin(a) * Math.cos(TILT) * D, Math.sin(TILT) * D, plan.z + Math.cos(a) * Math.cos(TILT) * D); ortho.lookAt(plan.x, 0, plan.z);
  }
  let ghostAn = null, playerAn = null, pathRev = 0, pathDone = '';
  let paths = null;
  const setGhostPath = (an) => { if ((an || null) !== ghostAn) { ghostAn = an || null; pathRev++; } };
  function buildPaths() {
    const key = `${pathRev}`; if (key === pathDone && paths) return; pathDone = key;
    const q = [], P = 1 / plan.scale;
    const ribbon = (an, w, col, al, dash) => {
      if (!an || !an.px || an.px.length < 4) return;
      let x0 = an.px[0], z0 = an.py[0], run = 0, nx0 = 0, nz0 = 0;
      for (let i = 1; i < an.px.length; i++) {
        const x1 = an.px[i], z1 = an.py[i], dx = x1 - x0, dz = z1 - z0, l = Math.hypot(dx, dz); if (!(l > 1.5 * P + 0.8)) continue; if (l > 60) { x0 = x1; z0 = z1; continue; }
        const nx = (-dz / l) * w * P, nz = (dx / l) * w * P; if (!run) { nx0 = nx; nz0 = nz; }
        run += l; if (!dash || ((run / (6 * P)) | 0) % 2 === 0) q.push([x0 - nx0, z0 - nz0, x0 + nx0, z0 + nz0, x1 + nx, z1 + nz, x1 - nx, z1 - nz, col, al]);
        x0 = x1; z0 = z1; nx0 = nx; nz0 = nz;
      }
    };
    // the circuit itself, traced so it reads at map scale
    const edge = { px: [], py: [] }; for (let i = 0; i <= T.n; i += 3) { edge.px.push(T.cx[A.mod(i)]); edge.py.push(T.cy[A.mod(i)]); }
    if (!playerAn && !ghostAn) ribbon(edge, 1.1, lin(0xffffff), 0.5, true);
    const ink = [0.004, 0.005, 0.01];
    if (playerAn) { ribbon(playerAn, 3.1, ink, 0.55); ribbon(playerAn, 1.7, Array.from(aLin), 1); }
    if (ghostAn) { ribbon(ghostAn, playerAn ? 1.5 : 2.8, ink, playerAn ? 0 : 0.5); ribbon(ghostAn, 1.35, Array.from(gLin), 1, !!playerAn); }
    { // start line and direction of travel
      const i = 0, h = T.hw[0] + T.shoulder * 0.6, w = 1.6 * P, W1 = [1, 1, 1], x = T.cx[i], z = T.cy[i], t = [T.tx[i], T.ty[i]], n = [T.nx[i], T.ny[i]];
      q.push([x - n[0] * h - t[0] * w, z - n[1] * h - t[1] * w, x + n[0] * h - t[0] * w, z + n[1] * h - t[1] * w, x + n[0] * h + t[0] * w, z + n[1] * h + t[1] * w, x - n[0] * h + t[0] * w, z - n[1] * h + t[1] * w, W1, 1]);
      const o = T.hw[0] + T.shoulder + 8 * P, X = x + n[0] * o, Z = z + n[1] * o, a = 12 * P, b = 5 * P; q.push([X - n[0] * b, Z - n[1] * b, X + n[0] * b, Z + n[1] * b, X + t[0] * a, Z + t[1] * a, X + t[0] * a, Z + t[1] * a, W1, 1]);
    }
    if (!paths || paths.cap < q.length) { if (paths) { scene.remove(paths.mesh); paths.geo.dispose(); } paths = dyn(Math.max(2600, q.length + 200), mPath, 25); }
    q.forEach((k, i) => setQuad(paths, i, k[0], k[1], k[2], k[3], k[4], k[5], k[6], k[7], k[8][0], k[8][1], k[8][2], k[9], k[9]));
    paths.p.needsUpdate = paths.c.needsUpdate = true; paths.geo.setDrawRange(0, q.length * 6);
  }

  /* ------------------------------------------------------------ 2D layer: names, arrow, call-outs */
  let hudDirty = false, lblSrc = null, lblUp = '', distKey = NaN, distText = '';
  function clearHud() { if (hudDirty) { g2.setTransform(1, 0, 0, 1, 0, 0); g2.clearRect(0, 0, hud.width, hud.height); hudDirty = false; } }
  const useHud = () => { g2.setTransform(dpr, 0, 0, dpr, 0, 0); hudDirty = true; };
  const label = (...a) => drawLabel(g2, FONT, ...a);
  let sx = 0, sy = 0, sz = 0;
  function project(x, y, z) { // → css px in sx, sy; sz > 0 when in front of the camera
    _v3.set(x, y, z).applyMatrix4(view.matrixWorldInverse); sz = -_v3.z; _v3.applyMatrix4(view.projectionMatrix); sx = (_v3.x * 0.5 + 0.5) * cssW; sy = (0.5 - _v3.y * 0.5) * cssH;
  }
  function ghostOverlay(car, ghost, text, safe, fade) {
    if (text !== lblSrc) { lblSrc = text; lblUp = String(text || 'GHOST').toUpperCase(); }
    useHud();
    const portrait = cssH >= cssW, top = num(safe?.top, portrait ? 118 : 64), bot = cssH - num(safe?.bottom, portrait ? 110 : 40), left = num(safe?.left, 14), right = cssW - num(safe?.right, 14);
    const dist = car ? Math.hypot(ghost.x - car.x, ghost.y - car.y) : 0, col = rgba(ghostRgb, 1);
    project(ghost.x, 1.35, ghost.y);
    if (sz > 1 && sx > 4 && sx < cssW - 4 && sy > 4 && sy < cssH - 4) {
      const y0 = sy; let a = dist < 3 ? 0.35 : dist < 7 ? 0.7 : 1; if (fade < 0.3) a *= 0.6;
      const y = Math.max(top - 6, y0 - 16), size = clamp(17 - dist * 0.012, 12, 17), x = clamp(sx, 46, cssW - 46);
      g2.globalAlpha = a; g2.strokeStyle = col; g2.lineWidth = 1.5; if (y0 - y > 9) { g2.beginPath(); g2.moveTo(x, y + size * 0.6); g2.lineTo(sx, y0 - 2); g2.stroke(); }
      label(lblUp, x, y, size, col, 'center', a);
      if (dist > 30) label(`${Math.round(dist)} M`, x, y - size, 12, '#fff', 'center', 0.85 * a);
      return;
    }
    // off screen: an arrow on the edge of the safe area. Behind the camera the projection flips, so use the camera frame.
    _v3.set(ghost.x, 0.5, ghost.y).applyMatrix4(view.matrixWorldInverse);
    const behind = _v3.z > -1, cx = (left + right) / 2, cy = (top + bot) / 2; let dx = behind ? _v3.x : sx - cx, dy = behind ? Math.abs(_v3.z) + 2 : (sy - cy) * 0.25;
    if (Math.abs(dx) + Math.abs(dy) < 1e-3) dy = 1;
    const m = 18, kx = dx > 0 ? (right - m - cx) / dx : dx < 0 ? (left + m - cx) / dx : 1e9, ky = dy > 0 ? (bot - m - cy) / dy : dy < 0 ? (top + m - cy) / dy : 1e9, k = Math.max(0, Math.min(kx, ky)), side = Math.min((right - left) / 2 - 24, 122), ay = cy + dy * k, an = Math.atan2(dy, dx);
    let ax = cx + dx * k; if (behind && Math.abs(ax - cx) < side) ax = cx + (dx < 0 ? -side : side); // never on top of the player's own car
    const gap = car && Number.isFinite(ghost.progress) && Number.isFinite(car.progress) ? ghost.progress - car.progress : NaN, d = Math.round(Number.isFinite(gap) && Math.abs(gap) > 1 ? gap : dist);
    if (d !== distKey) { distKey = d; distText = Number.isFinite(gap) ? `${Math.abs(d)} M ${d >= 0 ? 'AHEAD' : 'BEHIND'}` : `${d} M`; }
    g2.save(); g2.translate(ax, ay); g2.rotate(an); g2.fillStyle = col; g2.strokeStyle = 'rgba(3,5,10,.85)'; g2.lineWidth = 3; g2.beginPath(); g2.moveTo(13, 0); g2.lineTo(-8, 10); g2.lineTo(-3, 0); g2.lineTo(-8, -10); g2.closePath(); g2.stroke(); g2.fill(); g2.restore();
    const al = ax > cssW * 0.72 ? 'right' : ax < cssW * 0.28 ? 'left' : 'center', lx = al === 'center' ? ax : al === 'right' ? Math.min(ax + 12, cssW - 10) : Math.max(ax - 12, 10), up = Math.sin(an) > 0.3 || ay > bot - 60 ? -1 : 1;
    label(lblUp, lx, ay + up * (up < 0 ? 40 : 25), 13, col, al, 0.95); label(distText, lx, ay + up * (up < 0 ? 24 : 41), 16, '#fff', al, 1);
  }
  function drawCallouts(safe) {
    useHud();
    drawCalloutSet(g2, FONT, mem.clusters, T, (x, y, o) => { project(x, 0, y); o[0] = sx; o[1] = sy; }, cssW, cssH, safe || {}, clock);
  }

  /* ------------------------------------------------------------ public */
  function resize() {
    attach();
    const w = canvas.clientWidth || 0, h = canvas.clientHeight || 0;
    dpr = Math.min(level === 0 ? 2 : level === 1 ? 1.5 : 1, window.devicePixelRatio || 1);
    cssW = w; cssH = h; W = Math.round(w * dpr); H = Math.round(h * dpr);
    if (!W || !H) return;
    gl.setPixelRatio(1); gl.setSize(W, H, false);
    if (hud.width !== W || hud.height !== H) { hud.width = W; hud.height = H; hudDirty = false; }
    hud.style.left = `${canvas.offsetLeft}px`; hud.style.top = `${canvas.offsetTop}px`; hud.style.width = `${w}px`; hud.style.height = `${h}px`;
    const pos = getComputedStyle(canvas).position; hud.style.position = pos === 'fixed' ? 'fixed' : 'absolute';
  }
  function setLevel(l) { level = l; quality = l ? 'low' : 'high'; resize(); }
  function setQuality(q) { qualityLocked = true; setLevel(q === 'low' ? 1 : 0); } // a manual choice stops auto-tuning
  // Judge 1.5 s windows of race frames. Slow → 1.5× pixels, fewer particles, no foliage shadows; still slow → 1×. If even
  // that did not help, the browser is capped (e.g. a 30 Hz battery saver): go back to full quality and stop trying.
  function autoTune(dtMs) {
    if (dtMs <= 0 || dtMs > 250) return;
    winMs += dtMs; winN++; if (winMs < 1500 || winN < 8) return;
    const avg = winMs / winN; winMs = winN = 0;
    if (avg <= 20) return;
    if (level === 0) { baseAvg = avg; setLevel(1); } else if (level === 1) setLevel(2); else { if (avg > baseAvg * 0.93) setLevel(0); qualityLocked = true; }
  }

  let lastMode = '', lost = false, dimmed = false;
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true; });
  canvas.addEventListener('webglcontextrestored', () => { lost = false; }); // three re-uploads every resource on the next render
  function ghostFade(g, car, v, attract) {
    const x = num(g.x, 0), z = num(g.y, 0), cx = persp.position.x, cy = persp.position.y, cz = persp.position.z, dc = Math.hypot(x - cx, z - cz, 0.6 - cy);
    let a = attract ? smooth(0.8, 2.5, dc) : smooth(2.2, 8, dc);
    if (car && !attract) {
      const dx = car.x - cx, dz = car.y - cz, L = dx * dx + dz * dz || 1, t = clamp(((x - cx) * dx + (z - cz) * dz) / L, 0, 1), off = Math.hypot(cx + dx * t - x, cz + dz * t - z);
      if (t < 0.97) a = Math.min(a, lerp(0.16, 1, smooth(1.2, 4.2, off)));
      a = Math.min(a, lerp(0.3, 1, smooth(1.5, 5.5, Math.hypot(x - car.x, z - car.y)))); // two shells in one place only look dirty
    }
    if (car) a *= smooth(0.7, 3, Math.hypot(x - car.x, z - car.y));
    return a;
  }
  function placeRival(i, g, dt, trail) {
    let v = rivals[i]; if (!v) { v = rivals[i] = new CarView(true); v.fade = 1; }
    v.root.visible = !!g; if (!g) { if (v.trail) v.trail.n = 0; return v; }
    v.update(g, dt); if (trail && dt > 0 && num(g.speed, 0) > 3 && !g.wrecked) (v.trail ||= new Trail()).add(g);
    return v;
  }
  function frame(f) {
    if (!W || !H) { if (canvas.clientWidth) resize(); if (!W || !H) return; }
    if (lost) return;
    f = f || {};
    const dtMs = Number.isFinite(f.dtMs) ? f.dtMs : 16.7, race = f.mode !== 'overview' && f.mode !== 'attract';
    if (!qualityLocked && race) autoTune(dtMs);
    const dt = clamp(dtMs, 0, 50) / 1000;
    clock += dt; sinceReset += dt; U.uT.value = clock;
    if (f.mode !== lastMode) { camSnap = true; lastMode = f.mode; }
    trauma = Math.max(0, trauma - dt * 1.7); flash = Math.max(0, flash - dt * 3);
    clearHud(); gl.info.reset(); bn = 0;
    if (!T) { player.root.visible = false; for (const r of rivals) r.root.visible = false; view = persp; setLens(60, 0.25); persp.position.set(0, 3, 0); persp.lookAt(10, 3, 0); trails.mesh.visible = false; flushBills(); gl.render(scene, persp); return; }
    const overview = f.mode === 'overview', attract = f.mode === 'attract', ok = (c) => (c && Number.isFinite(c.x) && Number.isFinite(c.y) ? c : null);
    const car = ok(f.car), ghost = ok(f.ghost), extras = f.extras || null;
    if (overview !== dimmed) { dimmed = overview; const k = overview ? lerp(0.42, 1.1, look.flood) : 1; U.uGrass.value.fromArray(lin(look.grass, k)); U.uGravel.value.fromArray(lin(0xc7ac7c, overview ? 0.55 : 1)); hemi.intensity = PI * (look.ambI + look.flood * 0.12) * (overview ? lerp(0.6, 1.1, look.flood) : 1); sun.intensity = PI * (look.sunI + look.flood * 0.25) * (overview ? 0.6 : 1); }
    scene.fog.density = overview ? 0 : look.fogD; U.uFogD.value = overview ? 0 : look.fogD;
    sky.visible = !overview; heatMesh.visible = overview && mem.list.length > 0; if (fenceMesh) fenceMesh.visible = !overview;
    if (paths) paths.mesh.visible = overview;
    if (overview) {
      for (const r of [player, ...rivals]) r.root.visible = false;
      if (mem.dirty) refreshHeat();
      if ((f.playerPath || null) !== playerAn) { playerAn = f.playerPath || null; pathRev++; }
      planOverview(f.safe); buildPaths(); paths.mesh.visible = true; overviewCamera(); view = ortho; ortho.updateMatrixWorld();
      const P = 1 / plan.scale; mem.clusters.forEach((c) => { const k = c.count / mem.clusters[0].count; bill(1, c.x, 3, c.y, (70 + 60 * k) * Math.max(0.5, Math.min(1.4, P * 1.6)), 1, 0.26, 0.05, 0.4 + 0.3 * k, 1); });
      const dot2 = (c, col, r) => { bill(1, c.x, 6, c.y, r * 7 * P, col[0], col[1], col[2], 0.9, 1); bill(1, c.x, 7, c.y, r * 3.4 * P, 1, 1, 1, 1, 0); bill(1, c.x, 7, c.y, r * 3 * P, 1, 1, 1, 1, 1); };
      if (extras) for (const e of extras) if (ok(e)) dot2(e, gLin, 3); if (ghost) dot2(ghost, gLin, 4); if (car) dot2(car, aLin, 4.4);
      trails.mesh.visible = false; flushBills(); gl.render(scene, ortho);
      if (f.callouts !== false && mem.clusters.length) drawCallouts(f.safe);
      return;
    }
    view = persp;
    handleEvents(f.events, car);
    const lead = attract ? ok(extras && extras[0]) : null; // attract: the leader is a real car in the day's livery, the rest are ghosts
    player.root.visible = attract ? !!lead : !!car;
    if (lead) player.update(lead, dt);
    else if (car) { player.update(car, dt); if (dt > 0) { layRubber(car); carEffects(car, dt); } }
    placeRival(0, attract ? null : ghost, dt, true);
    const cnt = extras ? extras.length : 0, base = attract ? 0 : 1;
    for (let i = base; i < Math.max(rivals.length, cnt + (attract ? 0 : 1)); i++) if (i > 0) placeRival(i, extras ? ok(extras[attract ? i : i - 1]) : null, dt, true);
    if (car && race) { // start lights: red until the first tick, then all out (green for a moment)
      const tick = num(car.tick, 1); startLights(tick === 0 ? (Number.isFinite(f.lights) ? f.lights : 5) : 0, tick > 0 && tick < 300);
    } else startLights(0, false);
    const mode = f.cameraMode === 'north' ? 'top' : f.cameraMode;
    if (attract) attractCamera(f.follow === false ? null : ok(extras && extras[0]) || car || ghost, dt); else if (car || ghost) raceCamera(car || ghost, car ? player : rivals[0], dt, mode, f.safe); else attractCamera(null, dt);
    persp.updateMatrixWorld();
    for (const v of rivals) if (v.root.visible) { const g = v.root.position; _p.x = g.x; _p.y = g.z; v.fade = ghostFade(_p, lead || car, v, attract) * (attract ? 0.95 : 0.92); v.mat.uniforms.uA.value = v.fade; }
    drawTrails(rivals);
    stepParticles(dt);
    if (lead || car) carLights(player, lead || car);
    if (ghost && !attract) { carLights(rivals[0], ghost); }
    if (attract && extras) for (let i = 1; i < extras.length; i++) if (ok(extras[i])) carLights(rivals[i], extras[i]);
    if (flash > 0.01) bill(1, flashX, 1, flashZ, 5 + (1 - flash) * 8, 1, 0.42, 0.12, flash * 0.7, 1);
    if (look.flood > 0.3) for (let i = 0; i < halos.length && bn < NB - 4; i += 3) { const d = Math.abs(halos[i] - persp.position.x) + Math.abs(halos[i + 2] - persp.position.z); if (d < 520) bill(1, halos[i], halos[i + 1], halos[i + 2], 9, 1, 0.93, 0.75, 0.5, 1, 0, 0, 0, 0, 0, 1.5); }
    flushBills();
    for (const s of treeShadows) s.visible = level === 0;
    gl.render(scene, persp);
    if (ghost && !attract && f.ghostLabel !== null) ghostOverlay(car, ghost, f.ghostLabel, f.safe, rivals[0].fade);
  }
  const _p = { x: 0, y: 0 };

  resize();
  return {
    resize, setTrack(t) { treeShadows = t === T ? treeShadows : []; setTrack(t); }, setDecals, addDecal, setGhostPath, resetRun, frame, setQuality,
    setFont(family) { FONT = family; },
    get quality() { return quality; },
    get ghostColor() { return rgba(ghostRgb, 1); },
    get accentColor() { return rgba(accent, 1); },
    get tierColors() { return TIER_RGB.map((c) => rgba(c, 1)); },
    get hotspots() { if (mem.dirty && mem.d) refreshHeat(); return mem.clusters.map(({ x, y, count }) => ({ x, y, count })); },
    get backend() { return 'webgl'; },
    get lookName() { return look.name; },
    get stats() { return { calls: gl.info.render.calls, triangles: gl.info.render.triangles, geometries: gl.info.memory.geometries, textures: gl.info.memory.textures }; },
    /** Compile every shader up front (e.g. behind the title screen); returns ms spent. */
    prebake() { const t0 = performance.now(); try { if (!lost) gl.compile(scene, persp); } catch { /* lazily then */ } return performance.now() - t0; },
  };
}

/* ------------------------------------------------------------------ 2D helpers shared with the fallback */

function drawLabel(g, font, text, x, y, size, color, align, alpha) {
  g.font = `700 ${size}px ${font}`; g.textAlign = align; g.textBaseline = 'middle'; g.globalAlpha = alpha;
  g.lineJoin = 'round'; g.lineWidth = 3.5; g.strokeStyle = 'rgba(3,5,10,.8)'; g.strokeText(text, x, y);
  g.fillStyle = color; g.fillText(text, x, y); g.globalAlpha = 1;
}
const _xy = [0, 0];
function drawCalloutSet(g, font, clusters, T, proj, cssW, cssH, s, clock) {
  const L = num(s.left, 0) + 8, R = cssW - num(s.right, 0) - 8, Tp = num(s.top, 0) + 8, B = cssH - num(s.bottom, 0) - 8;
  for (let q = 0; q < clusters.length; q++) {
    const c = clusters[q], size = q ? 14 : 18; proj(c.x, c.y, _xy); const x = _xy[0], y = _xy[1], r = 15 + 2 * Math.sin(clock * 2.4 + q);
    g.strokeStyle = q ? 'rgba(255,205,160,.95)' : '#fff0d8'; g.lineWidth = q ? 1.6 : 2.2; g.beginPath(); g.arc(x, y, r, 0, TAU); g.stroke();
    if (c.lw !== size) { g.font = `700 ${size}px ${font}`; c.tw = g.measureText(c.label).width; c.lw = size; }
    if (c.pos === undefined || c.vw !== cssW || c.vh !== cssH || c.vs !== s.bottom) { // pick the corner that covers least track
      let best = 1e9; c.vw = cssW; c.vh = cssH; c.vs = s.bottom;
      for (let k = 0; k < 4; k++) {
        const dx = k & 1 ? -1 : 1, dy = k & 2 ? 1 : -1, x0 = x + dx * 22 + (dx < 0 ? -c.tw : 0), y0 = y + dy * 27;
        let cost = Math.max(0, L - x0) + Math.max(0, x0 + c.tw - R) + 3 * Math.max(0, Tp - y0 + 10) + 3 * Math.max(0, y0 + 10 - B);
        for (let i = 0; i < T.n; i += 5) { proj(T.cx[i], T.cy[i], _xy); if (_xy[0] > x0 - 8 && _xy[0] < x0 + c.tw + 8 && _xy[1] > y0 - 15 && _xy[1] < y0 + 15) cost += 9; }
        for (let p = 0; p < q; p++) if (Math.abs(clusters[p].ty - y0) < 24 && Math.abs(clusters[p].cx - x0 - c.tw / 2) < (clusters[p].tw + c.tw) / 2) cost += 200;
        if (cost < best) { best = cost; c.pos = k; c.ty = y0; c.cx = x0 + c.tw / 2; }
      }
    }
    const dx = c.pos & 1 ? -1 : 1, dy = c.pos & 2 ? 1 : -1, tx = clamp(x + dx * 22, dx < 0 ? L + c.tw : L, dx > 0 ? R - c.tw : R), ty = y + dy * 27;
    g.beginPath(); g.moveTo(x + dx * r * 0.6, y + dy * r * 0.8); g.lineTo(tx + dx * 6, ty - dy * 9); g.stroke();
    drawLabel(g, font, c.label, tx, ty, size, q ? '#ffd3ac' : '#fff6e6', dx > 0 ? 'left' : 'right', 1);
  }
}

/* ================================================================== fallback: a plain top-down 2D view, same API */

function createFallback(canvas, hud, attach) {
  let target = canvas, ctx = null;
  try { ctx = canvas.getContext('2d', { alpha: false }); } catch { /* bound to a dead WebGL context */ }
  if (!ctx) { target = hud; ctx = hud.getContext('2d'); }
  let T = null, A = null, pal = dayColors(200), FONT = COND, W = 0, H = 0, cssW = 0, cssH = 0, dpr = 1, clock = 0, reduced = false, cam = 0, snap = true, shake = 0, quality = 'low', ring = null, wall = null, ghostPath = null, playerPath = null, playerAn = null;
  const mem = new CrashMemory(), kerb = [new Path2D(), new Path2D()], skid = [];
  watchReducedMotion((v) => { reduced = v; });
  const css = (c, a = 1) => rgba(c, a);
  const loop = (p, off) => { for (const s of [1, -1]) { for (let i = 0; i < T.n; i++) { const l = s * (T.hw[i] + off), x = T.cx[i] + T.nx[i] * l, y = T.cy[i] + T.ny[i] * l; i ? p.lineTo(x, y) : p.moveTo(x, y); } p.closePath(); } };
  const pathOf = (an) => { if (!an?.px?.length) return null; const p = new Path2D(); p.moveTo(an.px[0], an.py[0]); for (let i = 2; i < an.px.length; i += 2) p.lineTo(an.px[i], an.py[i]); return p; };
  function resize() {
    attach(); const w = canvas.clientWidth || 0, h = canvas.clientHeight || 0; dpr = Math.min(2, window.devicePixelRatio || 1); cssW = w; cssH = h; W = Math.round(w * dpr); H = Math.round(h * dpr);
    if (target.width !== W || target.height !== H) { target.width = W; target.height = H; }
    if (target === hud) { hud.style.left = `${canvas.offsetLeft}px`; hud.style.top = `${canvas.offsetTop}px`; hud.style.width = `${w}px`; hud.style.height = `${h}px`; }
  }
  function setTrack(t) {
    if (t === T) return; T = t || null; mem.clear(T); skid.length = 0; ghostPath = playerPath = playerAn = null; snap = true; if (!T) return;
    A = analyse(T); pal = dayColors(T.hue); ring = new Path2D(); wall = new Path2D(); loop(ring, 0); loop(wall, T.shoulder); kerb[0] = new Path2D(); kerb[1] = new Path2D();
    for (const k of A.kerbs) { const len = A.mod(k.to - k.from), s = k.side > 0 ? 1 : -1; for (let q = 0; q < len; q += 3) { const a = A.mod(k.from + q), b = A.mod(k.from + Math.min(len, q + 3)), p = kerb[(q / 3) & 1]; p.moveTo(T.cx[a] + T.nx[a] * s * T.hw[a], T.cy[a] + T.ny[a] * s * T.hw[a]); p.lineTo(T.cx[b] + T.nx[b] * s * T.hw[b], T.cy[b] + T.ny[b] * s * T.hw[b]); } }
  }
  function drawCar(c, fill, alpha) {
    ctx.save(); ctx.translate(c.x, c.y); ctx.rotate(num(c.heading, 0)); ctx.globalAlpha = alpha;
    ctx.fillStyle = '#0a0b0e'; for (const x of [1.72, -1.72]) for (const y of [0.8, -0.8]) ctx.fillRect(x - 0.38, y - 0.2, 0.76, 0.4);
    ctx.fillStyle = fill; ctx.beginPath(); ctx.moveTo(2.7, -0.12); ctx.lineTo(2.7, 0.12); ctx.lineTo(0.7, 0.36); ctx.lineTo(0.3, 0.78); ctx.lineTo(-1.1, 0.7); ctx.lineTo(-2.3, 0.15); ctx.lineTo(-2.3, -0.15); ctx.lineTo(-1.1, -0.7); ctx.lineTo(0.3, -0.78); ctx.lineTo(0.7, -0.36); ctx.fill();
    ctx.fillRect(2.25, -0.95, 0.4, 1.9); ctx.fillRect(-2.75, -0.5, 0.4, 1); ctx.fillStyle = c.braking ? '#ff2a1c' : '#5a1512'; ctx.fillRect(-2.85, -0.15, 0.15, 0.3); ctx.restore();
  }
  function world() {
    ctx.fillStyle = '#4d6b34'; ctx.fill(wall, 'evenodd'); ctx.lineWidth = 0.8; ctx.strokeStyle = '#d5d9e0'; ctx.stroke(wall); ctx.fillStyle = '#4a4c53'; ctx.fill(ring, 'evenodd'); ctx.lineWidth = 0.3; ctx.strokeStyle = '#fff'; ctx.stroke(ring);
    ctx.lineWidth = 1.5; ctx.strokeStyle = '#d3222e'; ctx.stroke(kerb[0]); ctx.strokeStyle = '#f4f4f6'; ctx.stroke(kerb[1]);
    const line = (i, w, c) => { i = A.mod(i); ctx.lineWidth = w; ctx.strokeStyle = c; ctx.beginPath(); ctx.moveTo(T.cx[i] + T.nx[i] * T.hw[i], T.cy[i] + T.ny[i] * T.hw[i]); ctx.lineTo(T.cx[i] - T.nx[i] * T.hw[i], T.cy[i] - T.ny[i] * T.hw[i]); ctx.stroke(); };
    for (const c of T.checkpoints || []) line(c, 0.3, css(pal.accent)); line(0, 1.2, '#fff');
    ctx.lineWidth = 0.35; ctx.strokeStyle = 'rgba(15,15,18,.6)'; ctx.beginPath(); for (const s of skid) { ctx.moveTo(s[0], s[1]); ctx.lineTo(s[2], s[3]); } ctx.stroke();
    ctx.beginPath(); for (const o of mem.list) { if (o.n > 4) continue; const s = o.k === 'w' ? 1.1 : 0.5; ctx.moveTo(o.x - s, o.y - s); ctx.lineTo(o.x + s, o.y + s); if (o.k === 'w') { ctx.moveTo(o.x + s, o.y - s); ctx.lineTo(o.x - s, o.y + s); } } ctx.lineWidth = 0.35; ctx.strokeStyle = 'rgba(255,236,220,.75)'; ctx.stroke();
  }
  let mE = [1, 0, 0, 0];
  const setView = (x, y, rot, s, ax, ay) => { const c = Math.cos(rot) * s, n = Math.sin(rot) * s; mE = [c, n, ax - (c * x - n * y), ay - (n * x + c * y)]; ctx.setTransform(c * dpr, n * dpr, -n * dpr, c * dpr, mE[2] * dpr, mE[3] * dpr); };
  const proj = (x, y, o) => { o[0] = mE[0] * x - mE[1] * y + mE[2]; o[1] = mE[1] * x + mE[0] * y + mE[3]; };
  function frame(f) {
    if (!W || !H) { if (canvas.clientWidth) resize(); if (!W || !H) return; }
    f = f || {}; const dt = clamp(num(f.dtMs, 16.7), 0, 50) / 1000; clock += dt; shake = Math.max(0, shake - dt * 2);
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.fillStyle = '#33482a'; ctx.fillRect(0, 0, W, H); if (!T) return;
    const s = f.safe || {}, ok = (c) => (c && Number.isFinite(c.x) && Number.isFinite(c.y) ? c : null), gc = css(pal.ghost), car = ok(f.car), ghost = ok(f.ghost), ex = (f.extras || []).filter(ok);
    if (f.mode === 'overview') {
      const p = 24, L = num(s.left, 0) + p, R = num(s.right, 0) + p, Tp = num(s.top, 0) + p, B = num(s.bottom, 0) + p, aw = Math.max(40, cssW - L - R), ah = Math.max(40, cssH - Tp - B), b = T.bounds, w = b.maxX - b.minX, h = b.maxY - b.minY, z0 = Math.min(aw / w, ah / h), z1 = Math.min(aw / h, ah / w), z = Math.max(z0, z1);
      setView((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, z1 > z0 * 1.04 ? -PI / 2 : 0, z, L + aw / 2, Tp + ah / 2); world(); if (mem.dirty) mem.refresh(null);
      if ((f.playerPath || null) !== playerAn) { playerAn = f.playerPath || null; playerPath = pathOf(playerAn); }
      ctx.lineJoin = 'round'; if (playerPath) { ctx.lineWidth = 3 / z; ctx.strokeStyle = css(pal.accent); ctx.stroke(playerPath); } if (ghostPath) { ctx.lineWidth = 2 / z; ctx.strokeStyle = gc; ctx.stroke(ghostPath); }
      for (const [c, col] of [[ghost, gc], [car, '#fff']]) if (c) { ctx.fillStyle = col; ctx.beginPath(); ctx.arc(c.x, c.y, 5 / z, 0, TAU); ctx.fill(); }
      if (f.callouts !== false && mem.clusters.length) { ctx.setTransform(dpr, 0, 0, dpr, 0, 0); drawCalloutSet(ctx, FONT, mem.clusters, T, proj, cssW, cssH, s, clock); }
      return;
    }
    for (const e of f.events || []) if (e && (e.t === 'wreck' || e.t === 'scrape')) shake = e.t === 'wreck' ? 1 : 0.4;
    const c = f.mode === 'attract' ? ex[0] || car : car || ghost, sp = c ? num(c.speed, 0) : 0, i = A.mod((clock * 40) / A.st), x = c ? c.x : T.cx[i], y = c ? c.y : T.cy[i], h = c ? (sp > 3 && !c.wrecked ? Math.atan2(c.vy, c.vx) : num(c.heading, 0)) : Math.atan2(T.ty[i], T.tx[i]);
    cam = snap ? h : cam + wrap(h - cam) * (1 - Math.exp(-dt * 6)); snap = false;
    const ay = cssH > cssW ? 0.68 : 0.74, z = Math.min((cssH * ay) / (90 + sp * 1.1), cssW / 44), k = reduced ? 0 : shake * 6;
    setView(x, y, -cam - PI / 2, z, cssW / 2 + Math.sin(clock * 50) * k, cssH * ay + Math.cos(clock * 43) * k);
    if (car && !car.wrecked && sp > 8 && (car.lock || car.drifting)) { const p = frame.p; if (p && (p[0] - x) ** 2 + (p[1] - y) ** 2 < 60) { skid.push([p[0], p[1], x, y]); if (skid.length > 900) skid.shift(); } frame.p = [x, y]; } else frame.p = null;
    world(); for (const e of ex) drawCar(e, gc, 0.8); if (ghost) drawCar(ghost, gc, 0.6); if (car) drawCar(car, css(pal.paint), 1); ctx.globalAlpha = 1;
    if (ghost && f.mode !== 'attract' && f.ghostLabel !== null) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); proj(ghost.x, ghost.y, _xy); const m = 24, X = clamp(_xy[0], num(s.left, 14) + m, cssW - num(s.right, 14) - m), Y = clamp(_xy[1] - 22, num(s.top, 90) + 20, cssH - num(s.bottom, 60) - 20);
      drawLabel(ctx, FONT, String(f.ghostLabel || 'GHOST').toUpperCase(), X, Y, 14, gc, X > cssW * 0.75 ? 'right' : X < cssW * 0.25 ? 'left' : 'center', 1);
      if (car && (X !== _xy[0] || Math.abs(Y + 22 - _xy[1]) > 1)) drawLabel(ctx, FONT, `${Math.round(Math.hypot(ghost.x - car.x, ghost.y - car.y))} M`, X, Y + 16, 13, '#fff', X > cssW * 0.75 ? 'right' : X < cssW * 0.25 ? 'left' : 'center', 1);
    }
  }
  resize();
  return {
    resize, setTrack, frame, setGhostPath(an) { ghostPath = pathOf(an); }, resetRun() { snap = true; shake = 0; frame.p = null; },
    setDecals(list) { if (!T) return; mem.clear(T); for (const c of list || []) mem.add(c); }, addDecal(c) { if (T) mem.add(c); },
    setQuality(q) { quality = q === 'low' ? 'low' : 'high'; }, setFont(v) { FONT = v; }, prebake: () => 0,
    get quality() { return quality; }, get ghostColor() { return rgba(pal.ghost, 1); }, get accentColor() { return rgba(pal.accent, 1); }, get tierColors() { return TIER_RGB.map((c) => rgba(c, 1)); },
    get hotspots() { if (mem.dirty && mem.d) mem.refresh(null); return mem.clusters.map(({ x, y, count }) => ({ x, y, count })); },
    get backend() { return '2d'; }, get lookName() { return 'flat'; }, get stats() { return { calls: 0, triangles: 0, geometries: 0, textures: 0 }; },
  };
}
