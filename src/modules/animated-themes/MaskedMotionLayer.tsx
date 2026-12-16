import { useEffect, useRef } from 'react';
import { flagOffset, shortLockOffset } from '@/modules/animated-themes/windCurve';

type MotionLayerProps = {
  /** Exact basename of the matching <picture> candidate, never a substring. */
  posterFile: string;
  sourceSize: readonly [number, number];
  /** Rectangle in source pixels, not a screen-relative approximation. */
  box: readonly [number, number, number, number];
  /** Transparent cutout and optional clean patch/alpha fence, all cropped to box. */
  sprite: string;
  plate?: string;
  mask?: string;
  phase?: number;
  motionStrength?: number;
  pivotY?: number;
  tipY?: number;
  /** Optional directional scale [leftNeg, rightPos] within [-1, 1] to keep nearby hands/protected parts clear. */
  swayBounds?: readonly [number, number];
  /** Device-independent [landscape, portrait] maximum displacement for wide layers. */
  motionPx?: readonly [number, number];
  /** Curve profile: 'flag' for long flowing hair, 'lock' for short ear-length side locks. */
  motionStyle?: 'flag' | 'lock';
  enabled?: boolean;
};

// Parse only computed CSS positions we can align exactly. Never guess a
// position: a wrong offset would break the registration with the poster.
export function resolveCoverOffset(position: string, dx: number, dy: number): [number, number] | null {
  const parts = position.trim().match(/calc\([^()]*\)|[^\s]+/g);
  if (!parts || parts.length !== 2) return null;
  function axis(value: string, free: number, low: string, high: string) {
    if (value === low || value === '0') return 0;
    if (value === high) return free;
    if (value === 'center') return free / 2;
    if (/^-?(?:\d+\.?\d*|\.\d+)%$/.test(value)) return parseFloat(value) / 100 * free;
    if (/^-?(?:\d+\.?\d*|\.\d+)px$/.test(value)) return parseFloat(value);
    const calc = /^calc\((-?[\d.]+)%\s*([-+])\s*([\d.]+)px\)$/.exec(value);
    return calc ? Number(calc[1]) / 100 * free + (calc[2] === '-' ? -1 : 1) * Number(calc[3]) : NaN;
  }
  const left = axis(parts[0], dx, 'left', 'right');
  const top = axis(parts[1], dy, 'top', 'bottom');
  return Number.isFinite(left) && Number.isFinite(top) ? [left, top] : null;
}

async function readCutout(src: string, width: number, height: number) {
  const url = new URL(src, document.baseURI);
  if (url.origin !== window.location.origin) throw new Error('Local layers only');
  const layer = new Image();
  layer.src = url.href;
  await layer.decode();
  if (layer.naturalWidth !== width || layer.naturalHeight !== height) throw new Error('Unregistered layer');
  return layer;
}

/** Used by animated-themes to composite one optional, registered decorative cutout above a fixed poster. */
export function MaskedMotionLayer({
  posterFile, sourceSize: [sw, sh], box: [x, y, w, h], sprite, plate, mask, phase = 0, motionStrength, pivotY = 0, tipY = 1, swayBounds, motionPx, motionStyle = 'flag', enabled = true,
}: MotionLayerProps) {
  const wideDesktop = motionPx?.[0];
  const widePortrait = motionPx?.[1];
  const swayNeg = swayBounds?.[0];
  const swayPos = swayBounds?.[1];
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const parent = canvas?.parentElement;
    const img = parent?.querySelector<HTMLImageElement>('img[data-theme-poster="true"]');
    if (!enabled || !canvas || !parent || !img || typeof ResizeObserver === 'undefined') return;
    if (![sw, sh, x, y, w, h].every(Number.isSafeInteger) || !Number.isFinite(phase) ||
        Math.min(sw, sh, w, h) < 1 || x < 0 || y < 0 || x + w > sw || y + h > sh) return;

    const preference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    let frame = 0;
    let generation = 0;
    let retryTimer = 0;
    let retried = false;
    let layers: Promise<[HTMLImageElement, HTMLImageElement | null, HTMLImageElement | null]> | undefined;

    const stop = () => {
      generation++;
      cancelAnimationFrame(frame);
      window.clearTimeout(retryTimer);
      canvas.style.visibility = 'hidden';
      delete canvas.dataset.motionReady;
    };
    const load = () => layers ??= Promise.all([
      readCutout(sprite, w, h),
      plate ? readCutout(plate, w, h) : null,
      mask ? readCutout(mask, w, h) : null,
    ]).catch((error: unknown) => {
      // A rejected promise would otherwise poison every later resume of this layer.
      layers = undefined;
      throw error;
    });
    const mount = async () => {
      stop();
      const ticket = generation;
      const src = img.currentSrc;
      if (!src || !img.complete || !img.naturalWidth || document.hidden || preference?.matches ||
          connection?.saveData || new URL(src).pathname.split('/').pop() !== posterFile ||
          Math.abs(img.naturalHeight - img.naturalWidth * sh / sw) > 1.5) return;
      const style = getComputedStyle(img);
      if (style.objectFit !== 'cover') return;
      const rect = img.getBoundingClientRect();
      const origin = parent.getBoundingClientRect();
      const scale = Math.max(rect.width / sw, rect.height / sh);
      const offset = resolveCoverOffset(style.objectPosition, rect.width - sw * scale, rect.height - sh * scale);
      if (!offset) return;
      const left = rect.left + offset[0] + x * scale;
      const top = rect.top + offset[1] + y * scale;
      if (left >= rect.right || top >= rect.bottom || left + w * scale <= rect.left ||
          top + h * scale <= rect.top || !rect.width || !rect.height) return;

      // Integer device-pixel edges stop the CSS compositor from blurring the alpha fence.
      const dpr = window.devicePixelRatio || 1;
      const cx = Math.round(left * dpr);
      const cy = Math.round(top * dpr);
      const width = Math.round((left + w * scale) * dpr) - cx;
      const height = Math.round((top + h * scale) * dpr) - cy;
      if (Math.min(width, height) < 2 || width * height > 4_194_304) return;
      try {
        const [tile, patch, boundary] = await load();
        if (ticket !== generation || img.currentSrc !== src) return;
        retried = false;
        const ctx = canvas.getContext('2d', { alpha: true });
        if (!ctx) return;
        canvas.width = width;
        canvas.height = height;
        Object.assign(canvas.style, {
          left: (cx / dpr - origin.left) + 'px', top: (cy / dpr - origin.top) + 'px',
          width: width / dpr + 'px', height: height / dpr + 'px',
        });

        // Reject opaque rectangles. The fixed matte never moves, even when the sprite does.
        const matte = document.createElement('canvas');
        matte.width = width;
        matte.height = height;
        const alpha = matte.getContext('2d', { alpha: true });
        if (!alpha) return;
        alpha.drawImage(tile, 0, 0, width, height);
        if (boundary) {
          alpha.globalCompositeOperation = 'destination-in';
          alpha.drawImage(boundary, 0, 0, width, height);
        }
        // Leave one physical pixel of inward-only feathering. This also guards against
        // fractional-DPR compositors filtering a colored texel across the fixed boundary.
        const data = alpha.getImageData(0, 0, width, height);
        const coverage = new Uint8Array(width * height);
        let clear = 0;
        for (let i = 0; i < coverage.length; i++) {
          coverage[i] = data.data[i * 4 + 3];
          if (!coverage[i]) clear++;
        }
        if (!clear || clear === width * height) return;
        const stride = width;
        let any = false;
        for (let i = 0; i < coverage.length; i++) {
          if (!coverage[i]) continue;
          let edge = 0;
          if (i >= stride && i < coverage.length - stride && i % stride && (i + 1) % stride) {
            edge = Math.min(coverage[i - stride - 1], coverage[i - stride], coverage[i - stride + 1],
              coverage[i - 1], coverage[i + 1], coverage[i + stride - 1], coverage[i + stride], coverage[i + stride + 1]);
          }
          data.data[i * 4 + 3] = Math.min(edge, coverage[i]);
          if (edge) any = true;
        }
        if (!any) return;
        alpha.putImageData(data, 0, 0);

        // A separately prepared static clean plate allows the alpha silhouette to move
        // inside its padded canvas. Unprepared layers retain the older, fixed matte.
        const independent = Boolean(patch && motionStrength && motionStrength > 0 && motionStrength <= 1 &&
          Number.isFinite(pivotY) && Number.isFinite(tipY) && pivotY >= 0 && tipY <= 1 && tipY - pivotY >= .1);
        const portrait = rect.width <= 680 && rect.height > rect.width;
        const rootPx = independent ? Math.max(0, Math.min(height, Math.round(pivotY * height))) : 0;
        let minOpaqueX = width;
        let maxOpaqueX = -1;
        if (independent) {
          for (let row = rootPx; row < height; row++) {
            const base = row * width;
            for (let col = 0; col < width; col++) {
              if (coverage[base + col] > 8) {
                if (col < minOpaqueX) minOpaqueX = col;
                if (col > maxOpaqueX) maxOpaqueX = col;
              }
            }
          }
        }
        const edgeGuard = Math.ceil(1.5 * dpr);
        const safeLeft = maxOpaqueX >= minOpaqueX ? Math.max(0, minOpaqueX - edgeGuard) : width * 0.15;
        const safeRight = maxOpaqueX >= minOpaqueX ? Math.max(0, width - 1 - maxOpaqueX - edgeGuard) : width * 0.15;
        const [negBound, posBound] =
          typeof swayNeg === 'number' && typeof swayPos === 'number' &&
          Number.isFinite(swayNeg) && Number.isFinite(swayPos) &&
          swayNeg <= 0 && swayNeg >= -1 && swayPos >= 0 && swayPos <= 1
            ? ([swayNeg, swayPos] as const)
            : ([-1, 1] as const);
        const targetAmp = (portrait ? 10.0 : 13.8) * (motionStrength ?? 0) * dpr;
        const ampLeft = independent ? Math.min(targetAmp * Math.abs(negBound), safeLeft) : 0;
        const ampRight = independent ? Math.min(targetAmp * Math.abs(posBound), safeRight) : 0;
        const amplitude = independent
          ? Math.max(ampLeft, ampRight)
          : Math.min(1.7 * dpr, width * 0.018, height * 0.012);
        const rise = independent ? Math.max(1, (tipY - pivotY) * height) : height;
        const stripCount = independent
          ? Math.min(28, Math.max(12, Math.round((height - rootPx) / Math.max(2, Math.round(2.5 * dpr)))))
          : 1;
        const srcYScale = tile.naturalHeight / height;
        const configuredWide = portrait ? widePortrait : wideDesktop;
        const wideAmp = independent && typeof configuredWide === 'number' &&
          Number.isFinite(configuredWide) && configuredWide >= 4 && configuredWide <= 45
          ? configuredWide * (motionStrength ?? 0) * dpr : 0;
        const lockMaxLeft = Math.min(wideAmp * Math.abs(negBound), safeLeft);
        const lockMaxRight = Math.min(wideAmp * Math.abs(posBound), safeRight);
        const bands: { y: number; freeLeft: number; freeRight: number; freeUp: number; freeDown: number }[] = [];
        if (wideAmp) {
          const count = Math.min(38, Math.max(17, Math.round((height - rootPx) / Math.max(2, 4.8 * dpr))));
          const rowLo = new Int32Array(height).fill(width);
          const rowHi = new Int32Array(height).fill(-1);
          let topAlpha = height, bottomAlpha = -1;
          for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
              if (coverage[y * width + x] <= 3) continue;
              if (rowLo[y] === width) rowLo[y] = x;
              rowHi[y] = x;
            }
            if (rowHi[y] >= 0) { topAlpha = Math.min(topAlpha,y); bottomAlpha = y; }
          }
          for (let n = 0; n <= count; n++) {
            const yy = rootPx + Math.round(n * (height - rootPx) / count);
            let minL = width, minR = width;
            const margin = Math.ceil((height - rootPx) / count) + 2;
            for (let j = Math.max(rootPx,yy-margin); j <= Math.min(height-1,yy+margin); j++) {
              if (rowHi[j] < 0) continue;
              minL = Math.min(minL,rowLo[j]);
              minR = Math.min(minR,width - 1 - rowHi[j]);
            }
            bands.push({y: yy, freeLeft: Math.max(0, minL - edgeGuard), freeRight: Math.max(0, minR - edgeGuard),
              freeUp: Math.max(0,topAlpha - edgeGuard), freeDown: Math.max(0,height - 1 - bottomAlpha - edgeGuard)});
          }
        }
        let last = -Infinity;
        const draw = (now: number) => {
          if (ticket !== generation) return;
          if (img.currentSrc !== src || !img.complete || connection?.saveData) { stop(); return; }
          frame = requestAnimationFrame(draw);
          if (now - last < (independent ? 33 : 40)) return;
          last = now;
          const t = now / 1000;
          ctx.clearRect(0, 0, width, height);
          if (patch) ctx.drawImage(patch, 0, 0, width, height);
          if (wideAmp && bands.length > 1) {
            // Anchor the fixed section, then interpolate the normalized travelling wave
            // at consecutive strip boundaries, sharing vertices to keep the contours joined.
            if (rootPx > 0) ctx.drawImage(tile, 0, 0, tile.naturalWidth, rootPx * srcYScale, 0, 0, width, rootPx);
            const nodes = bands.map(n => {
              const u = (n.y - rootPx) / rise;
              if (motionStyle === 'lock') {
                const v = shortLockOffset(u, t, phase);
                const maxX = v.x < 0 ? lockMaxLeft : lockMaxRight;
                const liftAmp = Math.min(wideAmp * 0.18, rise * 0.025, n.freeUp);
                return { y: n.y, x: v.x * maxX, dy: v.y * liftAmp };
              }
              const v=flagOffset(u, t, phase);
              const maxX = v.x < 0
                ? Math.min(wideAmp * Math.abs(negBound), n.freeLeft)
                : Math.min(wideAmp * Math.abs(posBound), n.freeRight);
              const liftAmp = Math.min(wideAmp * .27, rise * .041, v.y < 0 ? n.freeUp : n.freeDown);
              return {y:n.y, x:v.x*maxX, dy:v.y*liftAmp};
            });
            for (let k=1; k<nodes.length; k++) {
              const a=nodes[k-1], b=nodes[k], delta=b.y-a.y;
              if (delta<=0) continue;
              const skew=(b.x-a.x)/delta;
              const sy=1+(b.dy-a.dy)/delta;
              // Overlap adjacent sheared strips by <1px to prevent subpixel AA scanline seams.
              const bleed=k<nodes.length-1?Math.min(0.85,height-b.y):0;
              const drawH=delta+bleed;
              ctx.save();
              ctx.transform(1,0,skew,sy,a.x-skew*a.y,a.y+a.dy-sy*a.y);
              ctx.drawImage(tile,0,a.y*srcYScale,tile.naturalWidth,drawH*srcYScale,0,a.y,width,drawH);
              ctx.restore();
            }
          } else if (independent) {
            // Lock pixels at/above pivotY so hair roots and ribbon knots never detach,
            // then apply a smooth nonlinear breeze bend down toward the free tips.
            if (rootPx > 0) {
              ctx.drawImage(tile, 0, 0, tile.naturalWidth, rootPx * srcYScale, 0, 0, width, rootPx);
            }
            const span = height - rootPx;
            for (let s = 0; s < stripCount; s++) {
              const y0 = rootPx + Math.floor((s * span) / stripCount);
              const y1 = rootPx + Math.floor(((s + 1) * span) / stripCount);
              if (y1 <= y0) continue;
              // Never exceed the precomputed edge budget in a strip crossing the final row.
              const u = Math.min(1, ((y0 + y1) * 0.5 - rootPx) / rise);
              const bend = 0.22 * u + 0.78 * u * u;
              const wave = 0.76 * Math.sin(t * 1.18 + phase - u * 0.40) +
                0.24 * Math.sin(t * 1.82 + phase * 1.55 - u * 0.62);
              const dx = (wave >= 0 ? ampRight : ampLeft) * wave * bend;
              ctx.drawImage(
                tile,
                0, y0 * srcYScale, tile.naturalWidth, (y1 - y0) * srcYScale,
                dx, y0, width, y1 - y0,
              );
            }
          } else {
            const shift = amplitude * (0.77 * Math.sin(t * 0.92 + phase) + 0.23 * Math.sin(t * 1.47 + phase));
            ctx.save();
            // Pivot on the top edge, move only the cutout; no poster texture is ever read.
            const skew = shift / rise;
            ctx.transform(1, 0, skew, 1, 0, 0);
            ctx.drawImage(tile, 0, 0, width, height);
            ctx.restore();
            ctx.globalCompositeOperation = 'destination-in';
            ctx.drawImage(matte, 0, 0);
            ctx.globalCompositeOperation = 'source-over';
          }
          if (!canvas.dataset.motionReady) {
            canvas.dataset.motionReady = 'true';
            canvas.style.visibility = 'visible';
          }
        };
        frame = requestAnimationFrame(draw);
      } catch {
        if (ticket !== generation) return;
        stop();
        if (!retried && !layers && !document.hidden && navigator.onLine !== false) {
          retried = true;
          retryTimer = window.setTimeout(mount, 850);
        }
      }
    };
    const resume = () => { if (!canvas.dataset.motionReady) void mount(); };
    const observer = new ResizeObserver(mount);
    observer.observe(img);
    img.addEventListener('load', mount);
    img.addEventListener('error', stop);
    document.addEventListener('visibilitychange', mount);
    preference?.addEventListener?.('change', mount);
    window.addEventListener('resize', mount);
    window.addEventListener('pageshow', resume);
    window.addEventListener('online', resume);
    mount();
    return () => {
      stop();
      observer.disconnect();
      img.removeEventListener('load', mount);
      img.removeEventListener('error', stop);
      document.removeEventListener('visibilitychange', mount);
      preference?.removeEventListener?.('change', mount);
      window.removeEventListener('resize', mount);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('online', resume);
    };
  }, [posterFile, sw, sh, x, y, w, h, sprite, plate, mask, phase, motionStrength, pivotY, tipY, swayNeg, swayPos, wideDesktop, widePortrait, motionStyle, enabled]);

  return enabled ? (
    <canvas ref={ref} aria-hidden="true" data-masked-motion="true"
      style={{ position: 'absolute', pointerEvents: 'none', visibility: 'hidden' }} />
  ) : null;
}
