import fs from 'node:fs';
import path from 'node:path';
import { render } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

import { MaskedMotionLayer, resolveCoverOffset } from '@/modules/animated-themes/MaskedMotionLayer';
import rawOregairuLayers from '@/modules/animated-themes/oregairu-v2-mask-manifest.json';
import { CYCLE, shortLockOffset } from '@/modules/animated-themes/windCurve';

describe('MaskedMotionLayer', () => {
  const layer = {
    posterFile: 'card.webp',
    sourceSize: [1600, 900],
    box: [570, 150, 100, 160],
    sprite: '/streamer.png',
    plate: '/plate.png',
    occluder: '/occluder.png',
    mask: '/matte.png',
  } as const;

  test('disabled mode creates no surface and requests no image', () => {
    const spy = vi.spyOn(window, 'Image');
    const { container } = render(<MaskedMotionLayer {...layer} enabled={false} />);
    expect(container.querySelector('canvas')).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  test('missing, unmatched or misregistered posters never display a guessed crop', () => {
    const spy = vi.spyOn(window, 'Image');
    const { container, rerender } = render(<MaskedMotionLayer {...layer} />);
    const canvas = container.querySelector('canvas');
    expect(canvas?.style.visibility).toBe('hidden');
    expect(canvas?.getAttribute('aria-hidden')).toBe('true');
    expect(canvas?.style.pointerEvents).toBe('none');
    rerender(<div><img data-theme-poster="true" alt="" src="/different.webp" />
      <MaskedMotionLayer {...layer} box={[1599, 100, 105, 112]} /></div>);
    expect(container.querySelector('[data-motion-ready]')).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('cover offset registration', () => {
  test('keeps percent offsets, keywords, pixel and mixed end offsets aligned', () => {
    expect(resolveCoverOffset('67% 50%', -100, 0)).toEqual([-67, 0]);
    expect(resolveCoverOffset('right center', -180, 20)).toEqual([-180, 10]);
    expect(resolveCoverOffset('-16px 8.5px', 0, -25)).toEqual([-16, 8.5]);
    expect(resolveCoverOffset('calc(100% - 12px) 0px', -80, 0)).toEqual([-92, 0]);
    expect(resolveCoverOffset('bogus calc(??)', 0, 0)).toBeNull();
  });
});

describe('shortLockOffset wind curve', () => {
  test('locks the root hinge, loops cleanly over CYCLE, and never stretches downward', () => {
    expect(shortLockOffset(0, 2.5, 1.65)).toEqual({ x: 0, y: 0 });
    expect(shortLockOffset(0.12, 2.5, 1.65)).toEqual({ x: 0, y: 0 });
    const a = shortLockOffset(0.85, 1.7, 2.05);
    const b = shortLockOffset(0.85, 1.7 + CYCLE, 2.05);
    expect(Math.abs(a.x - b.x)).toBeLessThan(1e-9);
    expect(Math.abs(a.y - b.y)).toBeLessThan(1e-9);
    for (let i = 0; i < 40; i++) {
      const sample = shortLockOffset(1, (i / 40) * CYCLE, 1.65);
      expect(Math.abs(sample.x)).toBeLessThanOrEqual(1.01);
      expect(sample.y).toBeLessThanOrEqual(0);
    }
  });
});

describe('oregairu-v2 mask manifest integrity', () => {
  test('every layer box fits within sourceSize and references existing sprite, plate, and occluder assets', () => {
    const themeDir = path.resolve(process.cwd(), 'public/themes');
    for (const [poster, layers] of Object.entries(rawOregairuLayers)) {
      expect(fs.existsSync(path.join(themeDir, poster))).toBe(true);
      for (const spec of layers) {
        const [sw, sh] = spec.sourceSize;
        const [x, y, w, h] = spec.box;
        expect(x).toBeGreaterThanOrEqual(0);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(x + w).toBeLessThanOrEqual(sw);
        expect(y + h).toBeLessThanOrEqual(sh);
        expect(spec.pivotY).toBeGreaterThanOrEqual(0);
        expect(spec.tipY).toBeLessThanOrEqual(1);
        expect(spec.tipY - spec.pivotY).toBeGreaterThanOrEqual(0.1);
        expect(fs.existsSync(path.join(themeDir, spec.sprite))).toBe(true);
        expect(fs.existsSync(path.join(themeDir, spec.plate))).toBe(true);
        if ('occluder' in spec && typeof spec.occluder === 'string') {
          expect(fs.existsSync(path.join(themeDir, spec.occluder))).toBe(true);
        }
      }
    }
  });
});
