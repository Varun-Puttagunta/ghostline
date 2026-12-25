// GHOSTLINE share card: a 1200×1500 "long-exposure photograph" of one lap.
// Pure function of its inputs: no network, no storage, only document.createElement('canvas').
import { formatTime, formatDelta } from '../shared/board.js';
import { dayKey } from '../shared/day.js';
import { flagEmoji } from '../shared/countries.js';

const W = 1200, H = 1500, M = 72;
const ART = { x: 84, y: 306, w: 1032, h: 660 };
const DISPLAY = '"Barlow Condensed", "Oswald", "Roboto Condensed", "Arial Narrow", "Liberation Sans Narrow", "Helvetica Neue", Arial, sans-serif';
const DT_SAMPLE = 2 / 120; // seconds between path samples (PATH_EVERY ticks at 120 Hz)

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const font = (size, weight = 700) => `${weight} ${size}px ${DISPLAY}`;
const hsl = (h, s, l, a = 1) => `hsla(${((h % 360) + 360) % 360}, ${s}%, ${l}%, ${a})`;

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/* ---------- text ---------- */

function spacedWidth(ctx, text, spacing) {
  let w = 0;
  const chars = Array.from(text);
  for (const ch of chars) w += ctx.measureText(ch).width;
  return w + spacing * Math.max(0, chars.length - 1);
}

function spacedText(ctx, text, x, y, spacing, align = 'left') {
  const w = spacedWidth(ctx, text, spacing);
  let cx = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
  ctx.textAlign = 'left';
  for (const ch of Array.from(text)) {
    ctx.fillText(ch, cx, y);
    cx += ctx.measureText(ch).width + spacing;
  }
  return w;
}

function ellipsize(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  const chars = Array.from(text).slice(0, 80);
  while (chars.length && ctx.measureText(chars.join('') + '…').width > maxW) chars.pop();
  return chars.join('') + '…';
}

/** Digits in equal-width cells whatever the font (canvas has no font-variant-numeric). */
function tabularLayout(ctx, text) {
  let digit = 0;
  for (let d = 0; d <= 9; d++) digit = Math.max(digit, ctx.measureText(String(d)).width);
  const cells = Array.from(text).map((ch) => ({
    ch,
    w: ch >= '0' && ch <= '9' ? digit : ctx.measureText(ch).width * 1.06,
  }));
  return { cells, width: cells.reduce((s, c) => s + c.w, 0) };
}

function tabularText(ctx, layout, x, y) {
  ctx.textAlign = 'center';
  let cx = x;
  for (const c of layout.cells) {
    ctx.fillText(c.ch, cx + c.w / 2, y);
    cx += c.w;
  }
  ctx.textAlign = 'left';
}

/* ---------- geometry ---------- */

/** World → card transform, optionally rotated 90° to fill the art area better. */
function fitTrack(track) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < track.n; i++) {
    const r = track.hw[i];
    minX = Math.min(minX, track.cx[i] - r);
    maxX = Math.max(maxX, track.cx[i] + r);
    minY = Math.min(minY, track.cy[i] - r);
    maxY = Math.max(maxY, track.cy[i] + r);
  }
  const bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);
  const flat = Math.min(ART.w / bw, ART.h / bh);
  const turned = Math.min(ART.w / bh, ART.h / bw);
  const rot = turned > flat * 1.04;
  const s = rot ? turned : flat;
  const mx = (minX + maxX) / 2, my = (minY + maxY) / 2;
  const ox = ART.x + ART.w / 2, oy = ART.y + ART.h / 2;
  const to = rot
    ? (x, y) => [ox - (y - my) * s, oy + (x - mx) * s]
    : (x, y) => [ox + (x - mx) * s, oy + (y - my) * s];
  return { to, s, rot };
}

function tracePath(ctx, pts, close) {
  if (!pts.length) return;
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  if (close) ctx.closePath();
}

function pathPoints(analysis, to) {
  const out = [];
  if (!analysis || !analysis.px || !analysis.py) return out;
  const n = Math.min(analysis.px.length, analysis.py.length);
  for (let i = 0; i < n; i++) {
    const x = analysis.px[i], y = analysis.py[i];
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const p = to(x, y);
      p.push(analysis.pflag ? analysis.pflag[i] || 0 : 0, x, y);
      out.push(p); // [screenX, screenY, flags, worldX, worldY]
    }
  }
  return out;
}

/* ---------- layers ---------- */

function background(ctx, hue, seed) {
  ctx.fillStyle = '#05060a';
  ctx.fillRect(0, 0, W, H);

  // faint accent haze behind the circuit
  const cy = ART.y + ART.h / 2;
  let g = ctx.createRadialGradient(W / 2, cy, 40, W / 2, cy, 760);
  g.addColorStop(0, hsl(hue, 60, 14, 0.75));
  g.addColorStop(0.55, hsl(hue, 60, 9, 0.3));
  g.addColorStop(1, hsl(hue, 60, 6, 0));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  // vignette
  g = ctx.createRadialGradient(W / 2, H * 0.45, 420, W / 2, H * 0.5, 1050);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, 'rgba(0,0,0,0.72)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  // film grain (deterministic per day)
  const tile = makeCanvas(240, 240);
  const tc = tile.getContext('2d');
  const img = tc.createImageData(240, 240);
  let a = (seed | 0) || 1;
  for (let i = 0; i < img.data.length; i += 4) {
    a = (Math.imul(a, 1664525) + 1013904223) | 0;
    const v = (a >>> 24) & 255;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v > 127 ? 255 : 0;
    img.data[i + 3] = Math.abs(v - 128) >> 4;
  }
  tc.putImageData(img, 0, 0);
  ctx.fillStyle = ctx.createPattern(tile, 'repeat');
  ctx.fillRect(0, 0, W, H);
}

function drawTrack(ctx, track, view, hue) {
  const left = [], right = [];
  for (let i = 0; i < track.n; i++) {
    const x = track.cx[i], y = track.cy[i], w = track.hw[i] * 1.12;
    left.push(view.to(x + track.nx[i] * w, y + track.ny[i] * w));
    right.push(view.to(x - track.nx[i] * w, y - track.ny[i] * w));
  }
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.beginPath();
  tracePath(ctx, left, true);
  tracePath(ctx, right, true);
  ctx.fillStyle = 'rgba(17,20,29,0.96)';
  ctx.fill('evenodd');

  for (const edge of [left, right]) {
    ctx.beginPath();
    tracePath(ctx, edge, true);
    ctx.strokeStyle = hsl(hue, 80, 60, 0.1);
    ctx.lineWidth = 7;
    ctx.stroke();
    ctx.strokeStyle = hsl(hue, 65, 66, 0.42);
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }
  ctx.restore();
}

function drawStartAndSectors(ctx, track, view, hue) {
  const across = (i) => {
    const w = track.hw[i] * 1.12;
    const a = view.to(track.cx[i] + track.nx[i] * w, track.cy[i] + track.ny[i] * w);
    const b = view.to(track.cx[i] - track.nx[i] * w, track.cy[i] - track.ny[i] * w);
    return [a, b];
  };
  ctx.save();
  // sector lines: thin dashes
  ctx.strokeStyle = hsl(hue, 40, 85, 0.45);
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 5]);
  for (const idx of track.checkpoints || []) {
    if (!(idx >= 0 && idx < track.n)) continue;
    const [a, b] = across(idx | 0);
    ctx.beginPath();
    tracePath(ctx, [a, b], false);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // checkered start/finish band
  const [a, b] = across(0);
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len = Math.sqrt(dx * dx + dy * dy) || 1;
  const cells = Math.max(4, Math.round(len / 8));
  const cell = len / cells;
  ctx.translate(a[0], a[1]);
  ctx.rotate(Math.atan2(dy, dx));
  for (let i = 0; i < cells; i++) {
    for (let j = 0; j < 2; j++) {
      ctx.fillStyle = (i + j) % 2 ? '#10131c' : '#f4f6ff';
      ctx.fillRect(i * cell, (j - 1) * cell, cell, cell);
    }
  }
  ctx.restore();
}

function drawCrashes(ctx, crashes, view) {
  if (!Array.isArray(crashes)) return;
  ctx.save();
  ctx.lineCap = 'round';
  const list = crashes.slice(-700);
  for (const c of list) {
    if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
    const [x, y] = view.to(c.x / 10, c.y / 10);
    if (x < 0 || x > W || y < 0 || y > H) continue;
    ctx.beginPath();
    if (c.k === 'w') {
      ctx.strokeStyle = 'rgba(255,132,96,0.42)';
      ctx.lineWidth = 2;
      ctx.moveTo(x - 4.5, y - 4.5);
      ctx.lineTo(x + 4.5, y + 4.5);
      ctx.moveTo(x + 4.5, y - 4.5);
      ctx.lineTo(x - 4.5, y + 4.5);
    } else {
      const a = ((c.h || 0) * Math.PI) / 180 + (view.rot ? Math.PI / 2 : 0);
      ctx.strokeStyle = 'rgba(210,190,170,0.22)';
      ctx.lineWidth = 1.5;
      ctx.moveTo(x - Math.cos(a) * 4, y - Math.sin(a) * 4);
      ctx.lineTo(x + Math.cos(a) * 4, y + Math.sin(a) * 4);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function drawGhostLine(ctx, pts) {
  if (pts.length < 2) return;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  tracePath(ctx, pts, false);
  ctx.strokeStyle = 'rgba(190,215,255,0.09)';
  ctx.lineWidth = 8;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(214,230,255,0.68)';
  ctx.lineWidth = 1.8;
  ctx.stroke();
  ctx.restore();
}

/** Per-sample speed normalised to this run's own range (0 = slowest corner, 1 = flat out). */
function speedRatios(pts) {
  const n = pts.length;
  const raw = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const dx = pts[i][3] - pts[i - 1][3], dy = pts[i][4] - pts[i - 1][4];
    raw[i] = Math.sqrt(dx * dx + dy * dy) / DT_SAMPLE;
  }
  if (n > 1) raw[0] = raw[1];
  const sm = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0, k = 0;
    for (let j = Math.max(0, i - 6); j <= Math.min(n - 1, i + 6); j++) { sum += raw[j]; k++; }
    sm[i] = sum / k;
  }
  // skip the standing start when picking the range
  const sorted = Array.from(sm.subarray(n > 200 ? 90 : 0)).sort((a, b) => a - b);
  const lo = sorted[Math.floor(sorted.length * 0.05)] || 0;
  const hi = sorted[Math.floor(sorted.length * 0.95)] || lo + 1;
  const span = Math.max(6, hi - lo);
  return Array.from(sm, (v) => clamp((v - (hi - span)) / span, 0, 1));
}

function drawLightTrail(ctx, pts, hue, brakeHue) {
  if (pts.length < 2) {
    if (pts.length === 1) {
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], 7, 0, Math.PI * 2);
      ctx.fill();
    }
    return;
  }
  const speed = speedRatios(pts);
  const layer = makeCanvas(W, H);
  const lc = layer.getContext('2d');
  lc.lineCap = 'round';
  lc.lineJoin = 'round';

  const seg = (i) => {
    lc.beginPath();
    lc.moveTo(pts[i - 1][0], pts[i - 1][1]);
    lc.lineTo(pts[i][0], pts[i][1]);
    lc.stroke();
  };

  // body of the trail: colour and width follow speed; braking zones switch to the second hue
  for (let i = 1; i < pts.length; i++) {
    const v = speed[i];
    const brake = pts[i][2] & 1;
    lc.strokeStyle = brake
      ? hsl(brakeHue, 100, 54 + v * 8)
      : hsl(hue + (1 - v) * 24, 92 + v * 8, 36 + v * v * 46);
    lc.lineWidth = brake ? 8.5 : 5.5 + v * 2.5;
    seg(i);
  }
  // white-hot filament where fast, icy where DRS is open; braking zones keep their colour (blends from the body colour, so no hard edges)
  for (let i = 1; i < pts.length; i++) {
    const v = speed[i];
    if (pts[i][2] & 1) continue;
    const drs = pts[i][2] & 2;
    const heat = drs ? 1 : clamp((v - 0.6) / 0.4, 0, 1);
    if (heat <= 0.15) continue;
    const base = 36 + v * v * 46;
    lc.strokeStyle = drs ? '#d4f7ff' : hsl(hue, 100, base + (97 - base) * heat);
    lc.lineWidth = drs ? 4.8 : 2 + heat * 1.2;
    seg(i);
  }

  // bloom by repeated down-sampling (no dependence on ctx.filter or shadowBlur)
  const levels = [];
  let src = layer;
  for (let k = 0; k < 5; k++) {
    const c = makeCanvas(Math.max(1, src.width >> 1), Math.max(1, src.height >> 1));
    const cc = c.getContext('2d');
    cc.imageSmoothingEnabled = true;
    cc.drawImage(src, 0, 0, c.width, c.height);
    levels.push(c);
    src = c;
  }
  // smooth up-sampling: fold the small levels back into the larger ones
  for (let k = levels.length - 1; k > 1; k--) {
    const cc = levels[k - 1].getContext('2d');
    cc.globalCompositeOperation = 'lighter';
    cc.imageSmoothingEnabled = true;
    cc.drawImage(levels[k], 0, 0, levels[k - 1].width, levels[k - 1].height);
  }
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = 0.95;
  ctx.drawImage(levels[1], 0, 0, W, H); // wide halo
  ctx.globalAlpha = 0.55;
  ctx.drawImage(levels[0], 0, 0, W, H); // tight glow
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.drawImage(layer, 0, 0);
  ctx.restore();

  // the car, frozen at the end of the exposure
  const end = pts[pts.length - 1];
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  const g = ctx.createRadialGradient(end[0], end[1], 0, end[0], end[1], 34);
  g.addColorStop(0, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.22, hsl(hue, 100, 72, 0.6));
  g.addColorStop(1, hsl(hue, 100, 55, 0));
  ctx.fillStyle = g;
  ctx.fillRect(end[0] - 34, end[1] - 34, 68, 68);
  ctx.restore();
}

/* ---------- small glyphs ---------- */

function ghostGlyph(ctx, x, y, s, color, eyes) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s / 40, s / 40);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(4, 40);
  ctx.lineTo(4, 18);
  ctx.arc(20, 18, 16, Math.PI, 0);
  ctx.lineTo(36, 40);
  ctx.lineTo(30.6, 35);
  ctx.lineTo(25.3, 40);
  ctx.lineTo(20, 35);
  ctx.lineTo(14.7, 40);
  ctx.lineTo(9.4, 35);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = eyes;
  ctx.beginPath();
  ctx.ellipse(14.5, 18, 3.4, 4.6, 0, 0, Math.PI * 2);
  ctx.ellipse(25.5, 18, 3.4, 4.6, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* ---------- typography blocks ---------- */

function header(ctx, track, dayNum, hue) {
  ctx.save();
  ctx.textBaseline = 'alphabetic';

  // wordmark with a short light streak
  const g = ctx.createLinearGradient(M, 0, M + 62, 0);
  g.addColorStop(0, hsl(hue, 100, 60, 0));
  g.addColorStop(1, hsl(hue, 100, 82, 1));
  ctx.fillStyle = g;
  ctx.fillRect(M, 82, 62, 6);
  ctx.fillStyle = '#ffffff';
  ctx.font = font(40, 700);
  spacedText(ctx, 'GHOSTLINE', M + 80, 98, 11);

  let date = '';
  try { date = dayKey(dayNum); } catch { date = ''; }
  ctx.fillStyle = 'rgba(214,222,240,0.55)';
  ctx.font = font(32, 500);
  if (date) spacedText(ctx, `${date}  UTC`, W - M, 97, 3, 'right');

  ctx.fillStyle = '#f4f6ff';
  ctx.font = font(100, 700);
  const title = ellipsize(ctx, `DAILY LAP #${dayNum}`, W - 2 * M);
  ctx.textAlign = 'left';
  ctx.fillText(title, M, 208);

  ctx.fillStyle = hsl(hue, 90, 70);
  ctx.font = font(44, 600);
  const name = ellipsize(ctx, String(track.name || '').toUpperCase(), 760);
  spacedText(ctx, name, M + 2, 264, 6);
  ctx.restore();
}

function heroTime(ctx, timeMs, hue) {
  const text = formatTime(timeMs);
  ctx.save();
  let size = 290;
  ctx.font = font(size, 700);
  let lay = tabularLayout(ctx, text);
  const maxW = W - 2 * M;
  if (lay.width > maxW) {
    size = Math.floor((size * maxW) / lay.width);
    ctx.font = font(size, 700);
    lay = tabularLayout(ctx, text);
  }
  const x = (W - lay.width) / 2, y = 1210;
  ctx.shadowColor = hsl(hue, 100, 60, 0.85);
  ctx.shadowBlur = 46;
  ctx.fillStyle = '#ffffff';
  tabularText(ctx, lay, x, y);
  ctx.shadowBlur = 0;
  tabularText(ctx, lay, x, y);
  ctx.restore();
}

function chips(ctx, { percentile, rank, total, busted }, hue) {
  const list = [];
  // "TOP 100%" is noise on a picture: last place leads with the rank instead
  const pct = String(percentile || '').toUpperCase();
  const showPct = pct && pct !== 'TOP 100%';
  if (showPct) list.push({ text: pct, primary: true });
  if (rank > 0) list.push({ text: total > 0 ? `#${rank} / ${total}` : `#${rank}`, primary: !showPct });
  if (busted > 0) list.push({ text: `×${Math.floor(busted)} BUSTED`, ghost: true });
  if (!list.length) return;

  ctx.save();
  const H_CHIP = 78, PAD = 34, GAP = 18, ICON = 52;
  let size = 52, widths, sum;
  do {
    ctx.font = font(size, 700);
    widths = list.map((c) => ctx.measureText(c.text).width + PAD * 2 + (c.ghost ? ICON : 0));
    sum = widths.reduce((a, b) => a + b, 0) + GAP * (list.length - 1);
    size -= 2;
  } while (sum > W - 2 * M && size > 24);

  let x = (W - sum) / 2;
  const y = 1244;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  list.forEach((c, i) => {
    roundRect(ctx, x, y, widths[i], H_CHIP, 14);
    if (c.primary) {
      ctx.fillStyle = hsl(hue, 95, 66);
      ctx.fill();
      ctx.fillStyle = '#05060a';
    } else {
      ctx.fillStyle = 'rgba(255,255,255,0.07)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(214,222,240,0.3)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#f4f6ff';
    }
    let tx = x + PAD;
    if (c.ghost) {
      ghostGlyph(ctx, tx - 2, y + 17, 42, '#e6efff', '#0b0e16');
      tx += ICON;
      ctx.fillStyle = '#f4f6ff';
    }
    ctx.fillText(c.text, tx, y + H_CHIP / 2 + 3);
    x += widths[i] + GAP;
  });
  ctx.restore();
}

function sectorTimes(a, timeMs) {
  const s = a && a.splits;
  if (!s || !(s[0] > 0) || !(s[1] > s[0]) || !(timeMs > s[1])) return null;
  return [s[0], s[1] - s[0], timeMs - s[1]];
}

function sectors(ctx, analysis, ghostAnalysis, timeMs) {
  const mine = sectorTimes(analysis, timeMs);
  if (!mine) return;
  const ghost = ghostAnalysis ? sectorTimes(ghostAnalysis, ghostAnalysis.timeMs) : null;
  const colW = (W - 2 * M) / 3;
  const cols = mine.map((ms, i) => ({
    label: `S${i + 1}`,
    value: (ms / 1000).toFixed(3),
    delta: ghost ? ms - ghost[i] : null,
  }));
  const measure = (c, k) => {
    ctx.font = font(30 * k, 600);
    c.lw = ctx.measureText(c.label).width;
    c.dl = c.delta === null ? null : tabularLayout(ctx, formatDelta(c.delta));
    ctx.font = font(52 * k, 600);
    c.vl = tabularLayout(ctx, c.value);
    return c.lw + 14 * k + c.vl.width + (c.dl ? 14 * k + c.dl.width : 0);
  };
  // shrink all three together until the widest column fits (fallback fonts run wider)
  const k = Math.min(1, (colW - 36) / Math.max(...cols.map((c) => measure(c, 1))));

  ctx.save();
  ctx.textBaseline = 'alphabetic';
  cols.forEach((c, i) => {
    if (i) {
      ctx.fillStyle = 'rgba(214,222,240,0.16)';
      ctx.fillRect(M + colW * i, 1350, 2, 52);
    }
    let x = M + colW * (i + 0.5) - measure(c, k) / 2;
    ctx.font = font(30 * k, 600);
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(214,222,240,0.5)';
    ctx.fillText(c.label, x, 1392);
    x += c.lw + 14 * k;
    ctx.font = font(52 * k, 600);
    ctx.fillStyle = '#e8ecf8';
    tabularText(ctx, c.vl, x, 1392);
    x += c.vl.width + 14 * k;
    if (c.dl) {
      ctx.font = font(30 * k, 600);
      ctx.fillStyle = c.delta <= 0 ? '#5ff0a0' : '#ff7a72';
      tabularText(ctx, c.dl, x, 1392);
    }
  });
  ctx.restore();
}

function footer(ctx, { name, country }, hasGhost, hue, brakeHue, hasBrake) {
  ctx.save();
  ctx.fillStyle = 'rgba(214,222,240,0.14)';
  ctx.fillRect(M, 1422, W - 2 * M, 2);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';

  const code = /^[A-Za-z]{2}$/.test(country || '') ? country.toUpperCase() : '';
  let flag = '';
  try { flag = code ? flagEmoji(code) : ''; } catch { flag = ''; }
  ctx.font = font(42, 700);
  const clean = String(name || 'ANON').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 80);
  const shown = ellipsize(ctx, clean.toUpperCase(), 430);
  ctx.fillStyle = '#f4f6ff';
  ctx.fillText(shown, M, 1470);
  if (code) {
    const x = M + ctx.measureText(shown).width + 18;
    ctx.font = font(30, 600);
    ctx.fillStyle = 'rgba(214,222,240,0.6)';
    ctx.fillText(flag ? `${flag} ${code}` : code, x, 1469);
  }

  // legend, right-aligned
  const items = [];
  items.push({ label: 'LINE', color: hsl(hue, 100, 66), w: 6 });
  if (hasBrake) items.push({ label: 'BRAKE', color: hsl(brakeHue, 100, 58), w: 8 });
  if (hasGhost) items.push({ label: 'GHOST', color: 'rgba(210,228,255,0.6)', w: 2 });
  ctx.font = font(28, 600);
  let x = W - M;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    const tw = ctx.measureText(it.label).width;
    x -= tw;
    ctx.fillStyle = 'rgba(214,222,240,0.65)';
    ctx.fillText(it.label, x, 1467);
    x -= 46;
    ctx.fillStyle = it.color;
    ctx.fillRect(x, 1457 - it.w / 2, 36, it.w);
    x -= 30;
  }
  ctx.restore();
}

/* ---------- public API ---------- */

export function renderShareCard({ track, analysis, ghostAnalysis = null, dayNum, timeMs, rank, total,
  percentile, name, country, busted, crashes }) {
  const canvas = makeCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const hue = Number.isFinite(track.hue) ? track.hue : 190;
  // red, unless the day's own accent is too close to it
  const fromRed = Math.abs((((hue - 12) % 360) + 540) % 360 - 180);
  const brakeHue = fromRed < 34 ? 48 : 10;
  const view = fitTrack(track);

  background(ctx, hue, (track.seed || dayNum) >>> 0);
  drawTrack(ctx, track, view, hue);
  drawCrashes(ctx, crashes, view);
  drawStartAndSectors(ctx, track, view, hue);

  const ghostPts = pathPoints(ghostAnalysis, view.to);
  const pts = pathPoints(analysis, view.to);
  drawGhostLine(ctx, ghostPts);
  drawLightTrail(ctx, pts, hue, brakeHue);

  header(ctx, track, dayNum, hue);
  heroTime(ctx, timeMs, hue);
  chips(ctx, { percentile, rank, total, busted }, hue);
  sectors(ctx, analysis, ghostAnalysis, timeMs);
  footer(ctx, { name, country }, ghostPts.length > 1, hue, brakeHue, pts.filter((p) => p[2] & 1).length > 12);
  return canvas;
}

export function shareText({ dayNum, timeMs, percentile, busted, trackName }) {
  const lines = [
    `GHOSTLINE · Daily Lap #${dayNum}`,
    `⏱ ${formatTime(timeMs)}${percentile ? ` · ${percentile}` : ''}`,
  ];
  if (busted > 0) {
    lines.push(`👻 ${busted} ghost${busted === 1 ? '' : 's'} busted${trackName ? ` on ${trackName}` : ''}`);
  }
  return lines.join('\n');
}
