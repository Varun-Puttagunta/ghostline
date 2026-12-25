// Deterministic math: only + - * / and exactly-specified Math functions, so every
// JS engine produces bit-identical results.
export const PI = 3.141592653589793;
export const TAU = 6.283185307179586;
const HALF_PI = PI / 2;

export function dsin(x) {
  x -= TAU * Math.floor(x / TAU + 0.5); // [-PI, PI]
  if (x > HALF_PI) x = PI - x;
  else if (x < -HALF_PI) x = -PI - x;
  const z = x * x;
  return x * (1 + z * (-1 / 6 + z * (1 / 120 + z * (-1 / 5040 + z * (1 / 362880 +
    z * (-1 / 39916800 + z * (1 / 6227020800)))))));
}

export function dcos(x) {
  return dsin(x + HALF_PI);
}

function atanUnit(z) { // z in [0, 1]
  let base = 0;
  if (z > 0.4142135623730951) {
    base = PI / 4;
    z = (z - 1) / (z + 1);
  }
  const q = z * z;
  return base + z * (1 + q * (-1 / 3 + q * (1 / 5 + q * (-1 / 7 + q * (1 / 9 +
    q * (-1 / 11 + q * (1 / 13 + q * (-1 / 15 + q * (1 / 17)))))))));
}

export function datan2(y, x) {
  const ax = Math.abs(x), ay = Math.abs(y);
  if (ax === 0 && ay === 0) return 0;
  let a = ay <= ax ? atanUnit(ay / ax) : HALF_PI - atanUnit(ax / ay);
  if (x < 0) a = PI - a;
  return y < 0 ? -a : a;
}

export function wrapAngle(a) {
  a -= TAU * Math.floor(a / TAU + 0.5); // [-PI, PI)
  return a <= -PI ? a + TAU : a;
}

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}
