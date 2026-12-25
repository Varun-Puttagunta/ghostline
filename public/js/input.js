// Keyboard, touch and gamepad → one input bitmask, plus discrete actions.
import * as sim from '../shared/sim.js';

const { IN_LEFT, IN_RIGHT } = sim;
const IN_BRAKE = sim.IN_BRAKE ?? sim.IN_DRIFT;

// the throttle is automatic, so up / W only keep the page from scrolling
const IDLE_KEYS = new Set(['ArrowUp', 'KeyW', 'Enter']);
const DRIVE_KEYS = {
  ArrowLeft: IN_LEFT, KeyA: IN_LEFT,
  ArrowRight: IN_RIGHT, KeyD: IN_RIGHT,
  Space: IN_BRAKE, ShiftLeft: IN_BRAKE, ShiftRight: IN_BRAKE, ArrowDown: IN_BRAKE,
  KeyS: IN_BRAKE, KeyK: IN_BRAKE, KeyX: IN_BRAKE,
};
const isTyping = (t) => !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');

/**
 * @param {{ layer:HTMLElement, pads:{left:HTMLElement,right:HTMLElement,brake:HTMLElement},
 *           isDriving:()=>boolean, onAction:(name:string, e?:Event)=>void }} opts
 * Actions: 'retry', 'menu', 'mute', 'camera', 'confirm' (Enter/Space/pad A outside of driving), 'press' (any fresh driving input)
 */
export function createInput({ layer, pads, isDriving, onAction }) {
  const keys = new Set();
  const pointers = new Map(); // pointerId -> { group:'steer'|'brake', bit }
  let layout = 'split';
  let touchMode = false;
  let gpBits = 0;
  let gpButtons = 0;

  function setTouchMode(on) {
    if (touchMode === on) return;
    touchMode = on;
    document.body.classList.toggle('touch', on);
    onAction('layout');
  }

  /* ---------- keyboard ---------- */
  addEventListener('keydown', (e) => {
    if (isTyping(e.target)) {
      if (e.key === 'Escape') onAction('menu', e);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const bit = DRIVE_KEYS[e.code];
    const driving = isDriving();
    if (driving && (bit || IDLE_KEYS.has(e.code))) e.preventDefault();
    if (e.repeat) return;
    if (bit) {
      keys.add(e.code);
      if (driving) { setTouchMode(false); onAction('press', e); }
    }
    if (e.code === 'KeyR') onAction('retry', e);
    else if (e.key === 'Escape') onAction('menu', e);
    else if (e.code === 'KeyM') onAction('mute', e);
    else if (e.code === 'KeyC') onAction('camera', e);
    else if (e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'Space') onAction('confirm', e);
  });
  addEventListener('keyup', (e) => keys.delete(e.code));
  addEventListener('blur', release);

  /* ---------- touch ---------- */
  function classify(x) {
    const w = innerWidth;
    if (layout === 'sides') return x > w * 0.33 && x < w * 0.67 ? 'brake' : 'steer';
    return (x < w / 2) === (layout === 'split') ? 'steer' : 'brake';
  }
  function bitFor(group, x) {
    if (group === 'brake') return IN_BRAKE;
    let mid = innerWidth / 2;
    if (layout !== 'sides') mid = pads.right.getBoundingClientRect().left;
    return x < mid ? IN_LEFT : IN_RIGHT;
  }
  function paintPads() {
    const b = touchBits();
    pads.left.classList.toggle('on', !!(b & IN_LEFT));
    pads.right.classList.toggle('on', !!(b & IN_RIGHT));
    pads.brake.classList.toggle('on', !!(b & IN_BRAKE));
  }
  layer.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    e.preventDefault();
    const group = classify(e.clientX);
    pointers.set(e.pointerId, { group, bit: bitFor(group, e.clientX) });
    try { layer.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    paintPads();
    onAction('press', e);
  });
  layer.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    const bit = bitFor(p.group, e.clientX);
    if (bit !== p.bit) { p.bit = bit; paintPads(); }
  });
  const lift = (e) => { if (pointers.delete(e.pointerId)) paintPads(); };
  for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) layer.addEventListener(t, lift);
  // iOS: no callouts, selection, or double-tap zoom while driving
  layer.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
  addEventListener('contextmenu', (e) => { if (isDriving()) e.preventDefault(); });
  addEventListener('gesturestart', (e) => e.preventDefault());

  addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch') setTouchMode(true); }, true);
  try { if (matchMedia('(pointer: coarse)').matches) setTouchMode(true); } catch { /* old browser */ }

  /* ---------- gamepad ---------- */
  function poll() {
    let gp = null;
    try { gp = [...(navigator.getGamepads?.() || [])].find((g) => g && g.connected); } catch { /* blocked */ }
    if (!gp) { gpBits = 0; return; }
    const down = (i) => !!gp.buttons[i]?.pressed;
    const trigger = (i) => down(i) || (gp.buttons[i]?.value || 0) > 0.3;
    const x = gp.axes[0] || 0;
    const before = gpBits;
    gpBits = (x < -0.35 || down(14) ? IN_LEFT : 0) | (x > 0.35 || down(15) ? IN_RIGHT : 0)
      | (down(0) || down(5) || trigger(6) || trigger(7) ? IN_BRAKE : 0);
    if (gpBits & ~before) onAction('press');
    const now = (down(0) ? 1 : 0) | (down(3) ? 2 : 0) | (down(1) || down(8) ? 4 : 0) | (down(9) ? 8 : 0);
    const fresh = now & ~gpButtons;
    gpButtons = now;
    if (fresh & 9) onAction('confirm');
    if (fresh & 2) onAction('retry');
    if (fresh & 4) onAction('menu');
  }

  /* ---------- result ---------- */
  function touchBits() {
    let b = 0;
    for (const p of pointers.values()) b |= p.bit;
    return b;
  }
  function getBits() {
    let b = gpBits | touchBits();
    for (const k of keys) b |= DRIVE_KEYS[k];
    return (b & 3) === 3 ? b & IN_BRAKE : b;
  }
  function release() {
    keys.clear();
    pointers.clear();
    paintPads();
  }
  function setLayout(l) {
    layout = l;
    document.body.dataset.pads = l;
    release();
  }

  return { getBits, poll, release, setLayout, get touch() { return touchMode; } };
}
