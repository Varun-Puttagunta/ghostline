// Dev tool: node tools/preview.mjs <dayNum> <out.svg>
// Run-off brown, kerbs red, DRS zones green; best lap yellow (red = braking, cyan = DRS open), median bot dull green.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { generateTrack, KERB_IN, KERB_OUT } from '../public/shared/track.js';
import { generateBots } from '../public/shared/bot.js';
import { decodeReplay, analyzeReplay } from '../public/shared/replay.js';

export function formatMs(ms) {
  return Math.floor(ms / 60000) + ':' + ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
}

export function trackSvg(day) {
  const t = generateTrack(day), bots = generateBots(t);
  const edge = (f) => {
    let l = '', r = '';
    for (let i = 0; i <= t.n; i++) {
      const k = i % t.n, w = f(k), c = i ? 'L' : 'M';
      l += `${c}${(t.cx[k] + t.nx[k] * w).toFixed(2)} ${(t.cy[k] + t.ny[k] * w).toFixed(2)}`;
      r += `${c}${(t.cx[k] - t.nx[k] * w).toFixed(2)} ${(t.cy[k] - t.ny[k] * w).toFixed(2)}`;
    }
    return l + 'Z' + r + 'Z';
  };
  const cross = (i, col, w) => {
    const h = t.hw[i];
    return `<line x1="${t.cx[i] + t.nx[i] * h}" y1="${t.cy[i] + t.ny[i] * h}" x2="${t.cx[i] - t.nx[i] * h}" y2="${t.cy[i] - t.ny[i] * h}" stroke="${col}" stroke-width="${w}"/>`;
  };
  // a band between lateral offsets a(i) and b(i) along samples from..to (may wrap)
  const strip = (from, to, a, b) => {
    const len = (to - from + t.n) % t.n;
    let d = '', back = '';
    for (let k = 0; k <= len; k++) {
      const i = (from + k) % t.n, at = (w) => `${(t.cx[i] + t.nx[i] * w).toFixed(2)} ${(t.cy[i] + t.ny[i] * w).toFixed(2)}`;
      d += (k ? 'L' : 'M') + at(a(i));
      back = 'L' + at(b(i)) + back;
    }
    return d + back + 'Z';
  };
  const kerbs = t.kerbs.map(({ from, to, side }) =>
    `<path d="${strip(from, to, (i) => side * (t.hw[i] - KERB_IN), (i) => side * (t.hw[i] + KERB_OUT))}" fill="#c8323c"/>`).join('');
  const drs = t.drs.map(({ from, to }) =>
    `<path d="${strip(from, to, (i) => t.hw[i] - 0.3, (i) => 0.3 - t.hw[i])}" fill="#1f6b4a" opacity=".55"/>`).join('');
  const lap = (b, col) => {
    const a = analyzeReplay(t, decodeReplay(b.replay));
    let out = '', d = '', was = -1;
    for (let k = 0; k < a.px.length; k += 2) {
      const f = a.pflag[k], st = f & 1 ? 1 : f & 2 ? 2 : 0, p = `${a.px[k].toFixed(1)} ${a.py[k].toFixed(1)}`;
      if (st !== was) {
        if (d) out += `<path d="${d}L${p}" fill="none" stroke="${col[was]}" stroke-width="1.1"/>`;
        d = 'M' + p; was = st;
      } else d += 'L' + p;
    }
    return out + `<path d="${d}" fill="none" stroke="${col[was]}" stroke-width="1.1"/>`;
  };
  const b = t.bounds, m = 14, w = b.maxX - b.minX + 2 * m, h = b.maxY - b.minY + 2 * m;
  const arrow = [0, 14].map((i) => `<path d="M-3 -3L3 0L-3 3" fill="none" stroke="#fff" transform="translate(${t.cx[i + 6]} ${t.cy[i + 6]}) rotate(${t.start.heading * 57.2958})"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${b.minX - m} ${b.minY - m} ${w} ${h}" width="900" height="${Math.round(900 * h / w)}">
<rect x="${b.minX - m}" y="${b.minY - m}" width="${w}" height="${h}" fill="#0b0d12"/>
<path d="${edge((i) => t.hw[i] + t.shoulder)}" fill="#4a4030" stroke="#e8e8e8" stroke-width=".8" fill-rule="evenodd"/>
<path d="${edge((i) => t.hw[i])}" fill="#22262f" fill-rule="evenodd"/>
${drs}${kerbs}
${t.checkpoints.map((i) => cross(i, '#7af', 1)).join('')}${cross(0, '#fff', 2)}${arrow}
${lap(bots[Math.floor(bots.length / 2)], ['#5a7', '#5a7', '#5a7'])}${lap(bots[0], ['#ffd34d', '#ff4d6d', '#4de1ff'])}
<text x="${b.minX}" y="${b.minY}" fill="#fff" font-size="11" font-family="sans-serif">#${day} ${t.name} · ${Math.round(t.length)} m · par ${formatMs(t.parMs)}</text>
</svg>`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [day, out] = process.argv.slice(2);
  if (!(+day >= 1) || !out) { console.error('usage: node tools/preview.mjs <dayNum> <out.svg>'); process.exit(1); }
  writeFileSync(out, trackSvg(Math.floor(+day)));
}
