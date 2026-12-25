// Everything the player reads or taps outside the canvas. Views only: data and callbacks come from main.js.
// All text that may come from other players goes through textContent.
import { COUNTRIES, flagEmoji, countryName } from '../shared/countries.js';
import { formatTime, formatDelta, countryBattle } from '../shared/board.js';

export const $ = (id) => document.getElementById(id);
export const delta = (ms) => formatDelta(ms).replace('-', '−');
const delta2 = (ms) => `${ms < 0 ? '−' : '+'}${(Math.abs(ms) / 1000).toFixed(2)}`;

export function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'style') n.style.cssText = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return n;
}
export function icon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', `#i-${name}`);
  s.append(u);
  s.setAttribute('aria-hidden', 'true');
  return s;
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const text = (node, s) => { if (node.textContent !== s) node.textContent = s; };

/* ---------- board rows ---------- */

function boardRow(e, { myId, myBest, targetId, tag = 'div', onclick, cls = '', style }) {
  const mine = e.id === myId;
  const target = !mine && e.id === targetId;
  const gap = mine ? 'YOU' : myBest == null ? '' : delta(e.timeMs - myBest);
  return el(tag, { class: `row${mine ? ' me' : ''}${target ? ' target' : ''} ${cls}`, onclick, style, 'data-id': e.id },
    el('span', { class: 'r' }, String(e.rank)),
    el('span', { class: 'f', title: countryName(e.country) || null }, target ? icon('ghost') : flagEmoji(e.country)),
    el('span', { class: 'n' }, e.name, e.bot && el('span', { class: 'pill' }, 'BOT')),
    el('time', {}, formatTime(e.timeMs)),
    el('span', { class: 'g' }, gap));
}

/** `count` consecutive entries around me (or at the bottom if I have no time). */
function around(board, myId, above, count) {
  let i = board.findIndex((e) => e.id === myId);
  if (i < 0) i = board.length - 1;
  const from = Math.max(0, Math.min(i - above, board.length - count));
  return board.slice(from, from + count);
}

/* ---------- title ---------- */

export function renderTitle({ dayNum, trackName, best, rank, total, target, holding, board, myId, net }) {
  text($('t-day'), `DAILY LAP #${dayNum}`);
  text($('t-track'), trackName);
  const status = $('t-status');
  if (best == null) status.replaceChildren('No time set yet');
  else status.replaceChildren('Your best ', el('b', { class: 'num' }, formatTime(best)), ` · #${rank} of ${total}`);

  const hunt = $('t-hunt');
  if (target) {
    hunt.replaceChildren(icon('ghost'), el('div', {}, el('small', {}, best == null ? 'First ghost to hunt' : 'Next ghost'),
      el('b', {}, target.name), el('time', {}, formatTime(target.timeMs)),
      best != null && el('em', {}, delta(target.timeMs - best))));
  } else if (holding) {
    hunt.replaceChildren(icon('ghost'), el('div', {}, el('small', {}, 'Nobody left to hunt'), el('b', {}, 'You hold the top spot')));
  } else hunt.replaceChildren();

  $('t-tower').replaceChildren(el('h2', {}, 'Today’s board'),
    ...around(board, myId, 4, 7).map((e) => boardRow(e, { myId, myBest: best, targetId: target?.id })));
  renderNet(net);
}

export function renderNet(net) {
  const live = net.kind !== 'local';
  $('t-net').classList.toggle('live', live && net.canWrite);
  text($('t-net').lastElementChild, !live ? 'Solo — times saved on this device' : net.canWrite ? 'Live board' : 'Live board (view only)');
}

export function clockText(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((v) => String(v).padStart(2, '0')).join(':');
}

/* ---------- hud ---------- */

export function createHud() {
  const time = $('hud-time'), dl = $('hud-delta'), split = $('hud-split'), speed = $('hud-speed'), count = $('count');
  const me = document.querySelector('.rail-me'), gh = document.querySelector('.rail-ghost');
  const dash = $('dash'), gear = $('hud-gear'), leds = [...dash.querySelectorAll('.leds i')];
  const drs = $('hud-drs'), brk = $('hud-brake'), gantry = [...document.querySelectorAll('.gantry i')];
  const hunt = $('hud-hunt');
  const tip = $('hud-tip');
  let lastDelta = 0;
  let tipTimer = 0;
  let frame = 0;
  let lit = -1;

  /** Revs fall to 0.63–0.87 after an upshift and top out near 0.985: the lights fill over the last stretch. */
  function instruments(car) {
    const v = car.speed;
    const g = car.gear ?? Math.min(8, 1 + Math.floor(v / 11));
    const rpm = car.wrecked ? 0 : car.rpm ?? Math.min(1, 0.45 + 0.55 * (v / 11 - (g - 1)));
    const n = Math.max(0, Math.min(leds.length, Math.round(((rpm - 0.8) / 0.165) * leds.length)));
    if (n !== lit) {
      lit = n;
      leds.forEach((l, i) => l.classList.toggle('on', i < n));
      dash.classList.toggle('limit', n === leds.length);
    }
    text(gear, String(g));
    if (frame++ % 4 === 0) text(speed, String(Math.round(v * 3.6)));
    drs.classList.toggle('on', !!car.drs);
    brk.classList.toggle('on', !!car.braking && !car.wrecked);
    brk.classList.toggle('lock', !!car.lock && !car.wrecked);
  }

  return {
    setTarget(label, name, timeMs) {
      hunt.hidden = !name;
      if (!name) return;
      hunt.children[0].replaceChildren(label);
      text(hunt.children[1], name);
      text(hunt.children[2], formatTime(timeMs));
    },
    update(car, ms, deltaMs, ghost, length, now) {
      text(time, formatTime(ms));
      if (deltaMs === null) { if (!dl.hidden) dl.hidden = true; } else if (dl.hidden || now - lastDelta > 95) {
        lastDelta = now;
        dl.hidden = false;
        text(dl, delta2(deltaMs));
        dl.className = deltaMs <= 0 ? 'good' : 'bad';
      }
      me.style.transform = `scaleX(${(car.progress / length).toFixed(4)})`;
      gh.hidden = !ghost;
      if (ghost) gh.style.transform = `translateX(${((ghost.progress / length) * 100).toFixed(2)}%)`;
      instruments(car);
    },
    split(n, d) {
      split.classList.remove('show');
      if (d === null) return;
      text(split, `SECTOR ${n}  ${delta(d)}`);
      split.classList.toggle('good', d <= 0);
      split.classList.toggle('bad', d > 0);
      void split.offsetWidth;
      split.classList.add('show');
    },
    count(s, cls) {
      count.className = '';
      text(count, s);
      if (!s) return;
      void count.offsetWidth;
      count.className = cls;
    },
    /** Start lights: `n` of five on; 0 puts them out. */
    lights(n) {
      gantry[0].parentElement.classList.toggle('show', n > 0);
      gantry.forEach((l, i) => l.classList.toggle('on', i < n));
    },
    tip(s, ms = 4200) {
      clearTimeout(tipTimer);
      tip.classList.toggle('show', !!s);
      if (s) { text(tip, s); tipTimer = setTimeout(() => tip.classList.remove('show'), ms); }
    },
    reset() {
      dl.hidden = true;
      split.classList.remove('show');
      this.lights(0);
      this.count('');
    },
  };
}

/* ---------- finish ---------- */

export function renderFinish({ timeMs, isPB, prevBest, best, target, beat, board, myId, rank, total, pct, prevRank, next, passed, pinned, valid }) {
  const k = $('f-kicker');
  text(k, !valid ? 'LAP NOT COUNTED' : isPB ? (prevBest == null ? 'FIRST TIME SET' : 'NEW PERSONAL BEST') : 'LAP TIME');
  k.className = isPB ? 'pb' : '';
  text($('f-time'), formatTime(timeMs));
  $('f-rank').replaceChildren(`#${rank}`, el('small', {}, ` of ${total}`));
  text($('f-pct'), pct);
  const climbed = isPB && prevRank !== null && prevRank > rank;
  $('f-rank').parentElement.classList.toggle('up', isPB);

  const d = [];
  if (target) d.push(el('span', {}, `vs ${target.name} `, el('b', { class: timeMs < target.timeMs ? 'good' : 'bad' }, delta(timeMs - target.timeMs))));
  if (prevBest != null && !(target && target.id === myId)) {
    d.push(isPB
      ? el('span', {}, el('b', { class: 'good' }, delta(timeMs - prevBest)), ' on your best')
      : el('span', {}, el('b', { class: 'bad' }, delta(timeMs - prevBest)), ' off your best'));
  }
  if (climbed || (isPB && passed > 0)) d.push(el('span', {}, el('b', { class: 'good' }, `▲ ${plural(prevRank === null ? passed : prevRank - rank, 'place')}`)));
  $('f-deltas').replaceChildren(...d);

  const tower = $('f-tower');
  const size = innerHeight < 420 ? 3 : innerHeight > 900 ? 7 : 4;
  const rows = around(board, myId, size > 4 ? 3 : 1, size);
  const at = rows.findIndex((e) => e.id === myId);
  const drop = Math.min(rows.length - 1 - at, passed);
  tower.classList.remove('climb');
  tower.replaceChildren(...rows.map((e, i) => boardRow(e, {
    myId, myBest: best, targetId: next?.id, cls: i < at || i > at + drop ? 'above' : '',
    style: e.id === myId ? `--from:${drop * 100}%` : null,
  })));
  if (isPB && drop > 0) tower.classList.add('climb');

  const n = $('f-next');
  if (next) {
    n.replaceChildren(icon('ghost'), el('span', {}, beat && !pinned ? 'Next ghost ' : 'Still hunting ', el('b', {}, next.name), ' ',
      el('time', {}, formatTime(next.timeMs)), best != null ? ` (${delta(next.timeMs - best)})` : ''));
  } else n.replaceChildren(icon('ghost'), el('span', {}, 'You hold the top spot. Now race yourself.'));
}

export function showStamp(name, count) {
  const s = $('stamp');
  s.classList.remove('out');
  s.classList.toggle('many', count > 1);
  text(s.querySelector('.stamp-a'), count > 1 ? `${count} GHOSTS` : 'GHOST');
  text(s.querySelector('s'), name);
  s.hidden = true;
  void s.offsetWidth;
  s.hidden = false;
}
export function hideStamp(now) {
  const s = $('stamp');
  if (s.hidden) return;
  if (now) { s.hidden = true; return; }
  s.classList.add('out');
  setTimeout(() => { if (s.classList.contains('out')) s.hidden = true; }, 170);
}

let toastTimer = 0;
export function toast(msg, ms = 2600) {
  const t = $('toast');
  text(t, msg);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

/* ---------- country picker ---------- */

export function countryPicker(host, value, onPick, labelledby) {
  let current = value;
  let pop = null;
  const btn = el('button', { class: 'pick', type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-labelledby': labelledby || null, onclick: () => (pop ? close() : open()) });
  function paint() {
    btn.replaceChildren(el('span', {}, current ? flagEmoji(current) : '⚑'), el('span', {}, current ? countryName(current) : 'No flag'), current ? el('small', {}, current) : '');
  }
  const outside = (e) => { if (!host.contains(e.target)) close(); };
  function close() {
    if (!pop) return;
    pop.remove();
    pop = null;
    btn.setAttribute('aria-expanded', 'false');
    removeEventListener('pointerdown', outside, true);
  }
  function pick(code) {
    current = code;
    paint();
    close();
    btn.focus({ preventScroll: true });
    onPick(code);
  }
  function open() {
    const list = el('div', { class: 'pick-list', role: 'listbox' });
    const fill = (q) => {
      q = q.trim().toLowerCase();
      const hits = COUNTRIES.filter((c) => !q || c.name.toLowerCase().includes(q) || c.code.toLowerCase() === q);
      if (q) hits.sort((a, b) => (b.code.toLowerCase() === q) - (a.code.toLowerCase() === q) || b.name.toLowerCase().startsWith(q) - a.name.toLowerCase().startsWith(q));
      list.replaceChildren(...(q ? [] : [{ code: '', name: 'No flag' }]).concat(hits).map((c) => el('button', {
        type: 'button', role: 'option', 'aria-selected': String(c.code === current), onclick: () => pick(c.code),
      }, el('span', {}, flagEmoji(c.code) || '⚑'), c.name, el('small', {}, c.code))));
      if (!list.children.length) list.append(el('p', { class: 'gap' }, 'No country matches that.'));
    };
    const search = el('input', {
      type: 'text', placeholder: 'Search countries', 'aria-label': 'Search countries', autocomplete: 'off', spellcheck: 'false',
      oninput: () => fill(search.value),
      onkeydown: (e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); list.querySelector('[role=option]')?.click(); }
        if (e.key === 'Escape') { e.stopPropagation(); close(); btn.focus(); }
        if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('[role=option]')?.focus(); }
      },
    });
    list.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); document.activeElement.nextElementSibling?.focus(); }
      if (e.key === 'ArrowUp') { e.preventDefault(); (document.activeElement.previousElementSibling || search).focus(); }
      if (e.key === 'Escape') { e.stopPropagation(); close(); btn.focus(); }
    });
    pop = el('div', { class: 'pick-pop' }, search, list);
    fill('');
    host.append(pop);
    btn.setAttribute('aria-expanded', 'true');
    list.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
    search.focus({ preventScroll: true });
    addEventListener('pointerdown', outside, true);
  }
  paint();
  host.replaceChildren(btn);
}

/* ---------- sheets ---------- */

/** The rows worth drawing: all of a small board, or the leaders plus my neighbourhood of a big one. */
function visibleRows(board, myId, targetId) {
  if (board.length <= 450) return [board];
  let i = board.findIndex((e) => e.id === myId);
  if (i < 0) i = Math.max(0, board.findIndex((e) => e.id === targetId));
  const a = Math.max(0, i - 150), b = Math.min(board.length, i + 150);
  if (a <= 100) return [board.slice(0, Math.max(b, 100)), b < board.length ? board.length - b : 0];
  return [board.slice(0, 100), a - 100, board.slice(a, b), board.length - b];
}

export function boardView({ board, myId, best, targetId, onRace }) {
  const humans = board.filter((e) => !e.bot).length;
  const root = el('div');
  let open = null;
  root.append(el('p', { class: 'lead' },
    `${plural(board.length, 'driver')} today, ${humans === 0 ? 'no humans yet' : `${plural(humans, 'human')}`}. Tap anyone to race their ghost.`));
  const row = (e) => boardRow(e, {
    myId, myBest: best, targetId, tag: 'button',
    onclick: (ev) => {
      const r = ev.currentTarget;
      const same = open?.previousElementSibling === r;
      open?.remove();
      open = null;
      if (same) return;
      open = el('div', { class: 'row-act' }, el('button', { type: 'button', onclick: () => onRace(e) }, e.id === myId ? 'Race yourself' : 'Race this ghost'));
      r.after(open);
      open.scrollIntoView({ block: 'nearest' });
    },
  });
  for (const part of visibleRows(board, myId, targetId)) {
    if (Array.isArray(part)) root.append(...part.map(row));
    else if (part > 0) root.append(el('p', { class: 'gap' }, `… ${part} more …`));
  }
  return root;
}

export function countriesView({ humans, myCountry }) {
  const rows = countryBattle(humans);
  const root = el('div', {}, el('p', { class: 'lead' }, 'Average of each country’s 100 fastest laps today. Every lap you improve pulls yours down.'));
  if (!rows.length) root.append(el('p', { class: 'empty' }, 'No countries on the board yet — set your flag in Settings and post a time.'));
  rows.forEach((r, i) => root.append(el('div', { class: `row crow${r.country === myCountry ? ' me' : ''}` },
    el('span', { class: 'r' }, String(i + 1)),
    el('span', { class: 'f' }, flagEmoji(r.country)),
    el('span', { class: 'n' }, countryName(r.country), el('small', {}, plural(r.drivers ?? r.count, 'driver'))),
    el('time', {}, formatTime(r.avgMs)))));
  return root;
}

function segmented(label, options, value, onPick) {
  const seg = el('div', { class: 'seg', role: 'group', 'aria-label': label });
  for (const [v, name] of options) {
    seg.append(el('button', {
      type: 'button', 'aria-pressed': String(v === value),
      onclick: (e) => {
        for (const b of seg.children) b.setAttribute('aria-pressed', String(b === e.currentTarget));
        onPick(v);
      },
    }, name));
  }
  return el('div', { class: 'field' }, el('label', {}, label), seg);
}

export function settingsView({ profile, settings, touch, onProfile, onSettings }) {
  const name = el('input', {
    id: 's-name', type: 'text', maxlength: '14', autocomplete: 'off', spellcheck: 'false', value: profile.name,
    onchange: () => { name.value = onProfile({ name: name.value }); },
    onkeydown: (e) => { if (e.key === 'Enter') name.blur(); },
  });
  const country = el('div');
  countryPicker(country, profile.country, (code) => onProfile({ country: code }), 's-country-l');
  const onOff = [[true, 'On'], [false, 'Off']];
  return el('div', { class: 'set' },
    el('div', { class: 'field' }, el('label', { for: 's-name' }, 'Your name on the board'), name),
    el('div', { class: 'field' }, el('label', { id: 's-country-l' }, 'Racing for'), country),
    segmented('Sound effects', onOff, settings.sfx, (v) => onSettings({ sfx: v })),
    segmented('Music', onOff, settings.music, (v) => onSettings({ music: v })),
    segmented(touch ? 'Camera' : 'Camera (C while racing)', [['chase', 'Chase'], ['cockpit', 'Cockpit'], ['top', 'Top']], settings.camera, (v) => onSettings({ camera: v })),
    touch && segmented('Touch controls', [['split', 'Brake right'], ['mirror', 'Brake left'], ['sides', 'Brake centre']], settings.touch, (v) => onSettings({ touch: v })),
    el('div', { class: 'how' },
      el('h3', {}, 'How to play'),
      el('p', {}, 'The throttle is automatic — you steer and brake.'),
      el('p', {}, 'Brake in a straight line before slow corners, then turn in. Fast sweepers are flat out.'),
      el('p', {}, 'Kerbs are fine, grass is slow. Clip a wall and you lose speed; hit one head-on at speed and the lap is over.'),
      el('p', {}, 'DRS opens by itself on marked straights.')));
}

/** @param {{render:()=>HTMLCanvasElement, text:string, url:string, dayNum:number}} o */
export function shareView({ render, text: message, url, dayNum }) {
  const full = url ? `${message}\n${url}` : message;
  const box = el('div', { class: 'busy' }, 'Drawing your lap…');
  const area = el('textarea', { readonly: true, 'aria-label': 'Share text' });
  area.value = full;
  const hint = el('p', { class: 'lead' }, 'Press and hold the image to save it');
  const copy = el('button', {
    type: 'button', class: 'hot', onclick: async () => {
      let ok = false;
      try { await navigator.clipboard.writeText(full); ok = true; } catch { /* blocked: fall back */ }
      if (!ok) {
        area.focus();
        area.select();
        try { ok = document.execCommand('copy'); } catch { /* old API gone */ }
      }
      text(copy, ok ? 'Copied' : 'Text selected, copy it');
      setTimeout(() => text(copy, 'Copy text'), 1800);
    },
  }, 'Copy text');
  const btns = el('div', { class: 'links' }, copy);
  const root = el('div', { class: 'share' }, box, hint, area, btns);

  setTimeout(async () => {
    let canvas;
    try {
      canvas = render();
      const img = el('img', { alt: 'Your lap card' });
      img.src = canvas.toDataURL('image/png');
      box.replaceWith(img);
    } catch (err) {
      console.warn('share card failed', err);
      text(box, 'The card could not be drawn here. The text below still works.');
      hint.remove();
      return;
    }
    try {
      if (typeof window.claude?.use !== 'function') return;
      const downloads = await window.claude.use('downloads');
      if (!downloads) return;
      const saveBtn = el('button', {
        type: 'button', onclick: async () => {
          try {
            const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
            await downloads.save({ filename: `ghostline-lap-${dayNum}.png`, data: blob });
            text(saveBtn, 'Saved');
          } catch { text(saveBtn, 'Not saved'); }
          setTimeout(() => text(saveBtn, 'Save image'), 1800);
        },
      }, 'Save image');
      btns.append(saveBtn);
      hint.remove();
    } catch { /* no downloads here: the hint stays */ }
  }, 60);
  return root;
}
