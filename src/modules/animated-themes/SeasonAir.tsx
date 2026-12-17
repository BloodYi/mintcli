import { useEffect, useRef } from 'react';

import '@/modules/animated-themes/season-air.css';

// x/y are viewport percentages; negative phase lets a fresh mount look settled.
// Deliberately asymmetric: keep the reading area and the face line quiet.
type Accent = readonly [x: number, y: number, size: number, seconds: number, phase: number];

const PETALS: readonly Accent[] = [
  [98, 42, 12, 12.8, 0.07], [49, 9, 9, 16.5, 0.52],
  [71, 73, 13, 11.2, 0.78], [34, 48, 8, 15.6, 0.27],
  [93, 69, 15, 13.7, 0.46], [54, 32, 11, 12.5, 0.68],
  [86, 1, 8, 17.4, 0.12], [27, 62, 7, 16.2, 0.81],
  [44, 68, 12, 15.9, 0.35], [101, 24, 8, 18.3, 0.54],
];

const FIREFLIES: readonly Accent[] = [
  [88, 85, 6, 10.1, 0.72], [49, 49, 4, 14.1, 0.19],
  [94, 64, 4, 11.5, 0.35], [57, 88, 7, 13.4, 0.46],
  [39, 79, 5, 11.9, 0.85], [97, 39, 5, 12.7, 0.26],
  [75, 81, 4, 15.5, 0.90], [46, 63, 5, 13.9, 0.10],
  [64, 94, 8, 15.7, 0.61], [29, 74, 4, 9.7, 0.54],
];

// The horizontal streaks widen towards the near edge of the water.
const GLINTS: readonly Accent[] = [
  [21, 63, 21, 6.1, 0.31], [34, 56, 10, 4.2, 0.45],
  [38, 65, 19, 5.5, 0.69], [27, 59, 13, 5.2, 0.07],
  [41, 61, 13, 7.1, 0.18], [29, 67, 23, 5.8, 0.62],
  [33, 58, 12, 6.4, 0.73], [35, 61, 16, 4.9, 0.39],
  [18, 57, 9, 6.8, 0.89], [26, 64, 18, 4.1, 0.51],
];

function accents(kind: string, anchors: readonly Accent[]) {
  return anchors.map(([x, y, size, seconds, phase]) => (
    <i
      key={`${kind}-${x}-${y}`}
      className={`season-air__${kind}`}
      style={{
        left: `${x}%`,
        top: `${y}%`,
        fontSize: size,
        animationDuration: `${seconds}s`,
        animationDelay: `-${(phase * seconds).toFixed(3)}s`,
      }}
    />
  ));
}

export default function SeasonAir({ dark }: { dark: boolean }) {
  const layer = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sync = () => layer.current?.toggleAttribute('data-paused', document.hidden);
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  return (
    <div ref={layer} aria-hidden="true" data-season-air={dark ? 'dark' : 'light'} className="season-air">
      {accents('glint', GLINTS)}
      {dark ? accents('firefly', FIREFLIES) : accents('petal', PETALS)}
      {dark && <i className="season-air__meteor" />}
    </div>
  );
}
