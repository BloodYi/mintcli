// Bounded, continuous wind geometry; independent of images and the DOM.
export const CYCLE = 10.4;
const TAU = 2 * Math.PI;
const clamp01 = (n: number) => Math.min(1, Math.max(0,n));
const smoother = (n: number) => n*n*n*(10+n*(-15+n*6));

/** u = arclength fraction, seconds = elapsed motion time, phase = radians.
 * x,y in normalized lateral/vertical units; z and opacity are deliberately not animated.
 * The tied section (first 15%) never moves. An exact 10.4s loop contains two major sways.
 */
export function flagOffset(u: number, seconds: number, phase=0) {
  if (![u,seconds,phase].every(Number.isFinite)) return {x:0,y:0};
  const q = clamp01((u - 0.15) / 0.85);
  if (!q) return {x:0,y:0};
  const tau = TAU * ((seconds % CYCLE) / CYCLE);
  const envelope = smoother(clamp01(q/0.40)) * (1.55*q - 0.55*q*q);
  const delay = 1.42*q + 0.24*q*q;
  const side = 0.76*Math.sin(2*tau - delay + phase)
             + 0.17*Math.sin(3*tau - 1.88*delay + phase*1.27 + 0.41)
             + 0.07*Math.sin(5*tau - 2.44*delay + phase*0.7 - 1.02);
  const lift = 0.42*Math.sin(2*tau - delay + phase - 1.24)
             + 0.18*Math.sin(4*tau - 1.62*delay + phase + 0.34)
             - 0.40*side*side;
  return {x:envelope*side, y:envelope*lift};
}

/** Short, ear-length side lock breeze bend: stays anchored at the temple/ear hinge,
 * curves smoothly in a single cohesive arc (low phase lag, no S-wave wiggle),
 * and uses natural pendulum arc shortening instead of vertical squash/stretch.
 */
export function shortLockOffset(u: number, seconds: number, phase = 0) {
  if (![u, seconds, phase].every(Number.isFinite)) return { x: 0, y: 0 };
  const q = clamp01((u - 0.12) / 0.88);
  if (!q) return { x: 0, y: 0 };
  const tau = TAU * ((seconds % CYCLE) / CYCLE);
  const envelope = smoother(clamp01(q / 0.58)) * (0.42 * q + 0.58 * q * q);
  const delay = 0.36 * q;
  const side = 0.82 * Math.sin(2 * tau - delay + phase)
             + 0.18 * Math.sin(3 * tau - 1.32 * delay + phase * 1.15 + 0.35);
  const dx = envelope * side;
  const dy = -0.16 * dx * dx;
  return { x: dx, y: dy };
}
