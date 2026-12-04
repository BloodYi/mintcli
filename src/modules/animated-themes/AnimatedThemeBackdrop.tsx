import { useEffect, useMemo } from 'react';

import { useAnimatedThemes } from '@/modules/animated-themes/context/useAnimatedThemes';
import { useTheme } from '@/shared/context/ThemeContext';
import type { AnimatedThemeId } from '@/shared/types';

type ThemePackMedia = {
  fullWallpaper: string;
  headerStrip: string;
  profileArtwork: string;
  profilePosition: string;
  profileAspect?: number;
  bottomDock: string;
  dockIcons: readonly [string, string, string, string, string];
  badge: string;
  auroraGradient: string;
};

const BUILTIN_PACKS: Record<AnimatedThemeId, { light: ThemePackMedia; dark: ThemePackMedia }> = {
  bella: {
    light: {
      fullWallpaper: 'themes/bella-asoul-4k.jpg',
      headerStrip: 'themes/bella-light-head-hd.webp',
      profileArtwork: 'themes/bella-light-profile.webp',
      profilePosition: 'center 18%',
      bottomDock: 'themes/bella-light-tail-hd.webp',
      dockIcons: [
        'themes/bella-light-i1.png',
        'themes/bella-light-i2.png',
        'themes/bella-light-i-center.png',
        'themes/bella-light-i3.png',
        'themes/bella-light-i4.png',
      ],
      badge: 'themes/bella-badge.png',
      auroraGradient: 'radial-gradient(ellipse 70% 50% at 78% 12%, rgba(209,144,223,0.28), rgba(232,106,146,0.12) 48%, transparent 78%)',
    },
    dark: {
      fullWallpaper: 'themes/bella-asoul-4k.jpg',
      headerStrip: 'themes/bella-dark-head-hd.webp',
      profileArtwork: 'themes/bella-dark-profile.webp',
      profilePosition: 'center 28%',
      bottomDock: 'themes/bella-dark-tail-hd.webp',
      dockIcons: [
        'themes/bella-dark-i1.png',
        'themes/bella-dark-i2.png',
        'themes/bella-dark-i-center.png',
        'themes/bella-dark-i3.png',
        'themes/bella-dark-i4.png',
      ],
      badge: 'themes/bella-badge.png',
      auroraGradient: 'radial-gradient(ellipse 70% 50% at 78% 12%, rgba(153,192,215,0.28), rgba(168,120,255,0.15) 48%, transparent 78%)',
    },
  },
  mygo: {
    light: {
      fullWallpaper: 'themes/mygo-5members-4k.jpg',
      headerStrip: 'themes/mygo-light-head-hd.webp',
      profileArtwork: 'themes/mygo-light-profile.webp',
      profilePosition: 'center top',
      bottomDock: 'themes/mygo-light-tail-hd.webp',
      dockIcons: [
        'themes/mygo-light-i1.png',
        'themes/mygo-light-i2.png',
        'themes/mygo-light-i-center.png',
        'themes/mygo-light-i3.png',
        'themes/mygo-light-i4.png',
      ],
      badge: 'themes/mygo-badge.png',
      auroraGradient: 'radial-gradient(ellipse 70% 50% at 78% 12%, rgba(51,136,187,0.24), rgba(0,210,255,0.12) 48%, transparent 78%)',
    },
    dark: {
      fullWallpaper: 'themes/mygo-5members-4k.jpg',
      headerStrip: 'themes/mygo-dark-head-hd.webp',
      profileArtwork: 'themes/mygo-dark-profile.webp',
      profilePosition: 'center 34%',
      profileAspect: 1.9,
      bottomDock: 'themes/mygo-dark-tail-hd.webp',
      dockIcons: [
        'themes/mygo-dark-i1.png',
        'themes/mygo-dark-i2.png',
        'themes/mygo-dark-i-center.png',
        'themes/mygo-dark-i3.png',
        'themes/mygo-dark-i4.png',
      ],
      badge: 'themes/mygo-badge.png',
      auroraGradient: 'radial-gradient(ellipse 70% 50% at 78% 12%, rgba(158,128,121,0.30), rgba(105,89,98,0.18) 48%, transparent 78%)',
    },
  },
};

const BELLA_STARS = [
  { left: '8%', top: '14%', size: 12, delay: '0s' },
  { left: '22%', top: '26%', size: 9, delay: '1.2s' },
  { left: '84%', top: '14%', size: 13, delay: '1.8s' },
  { left: '92%', top: '30%', size: 9, delay: '2.5s' },
] as const;

const MYGO_RAINDROPS = [
  { left: '9%', delay: '0s', duration: '2.5s', color: '#77BBDD' },
  { left: '19%', delay: '0.8s', duration: '2.9s', color: '#FF8899' },
  { left: '83%', delay: '0.5s', duration: '2.7s', color: '#FFDD88' },
  { left: '90%', delay: '1.4s', duration: '2.4s', color: '#7777AA' },
  { left: '95%', delay: '1.0s', duration: '2.6s', color: '#77DD77' },
] as const;

/**
 * Used by ProjectWorkspaceShell to show the full-page wallpaper and Bilibili theme decorations.
 */
export default function AnimatedThemeBackdrop() {
  const { isDarkMode } = useTheme();
  const context = useAnimatedThemes();
  const activeTheme = context?.activeTheme ?? null;
  const intensity = context?.intensity ?? 'standard';
  const customFile = activeTheme ? context?.customBackdrops[activeTheme] : undefined;

  const customMedia = useMemo(() => {
    if (!customFile) return null;
    const isVideo = customFile.type.startsWith('video/') || /\.(mp4|webm)$/i.test(customFile.name);
    return { url: URL.createObjectURL(customFile), isVideo };
  }, [customFile]);

  useEffect(() => {
    if (!customMedia) return;
    return () => URL.revokeObjectURL(customMedia.url);
  }, [customMedia]);

  if (!activeTheme || intensity === 'off') return null;

  const base = import.meta.env.BASE_URL;
  const variant = isDarkMode ? 'dark' : 'light';
  const media = BUILTIN_PACKS[activeTheme][variant];
  const wallpaperOpacity = intensity === 'standard'
    ? (isDarkMode ? 0.44 : 0.38)
    : (isDarkMode ? 0.24 : 0.20);
  const edgeOpacity = intensity === 'standard' ? 0.85 : 0.42;

  return (
    <div
      aria-hidden="true"
      data-dynamic-theme={activeTheme}
      data-dynamic-variant={variant}
      data-dynamic-intensity={intensity}
      className="pointer-events-none absolute inset-0 z-0 select-none overflow-hidden"
    >
      {/* Layer 1: Full-page 2K/4K HD wallpaper */}
      <div className="fixed inset-0" style={{ opacity: wallpaperOpacity }}>
        {customMedia ? (
          customMedia.isVideo ? (
            <video
              key={customMedia.url}
              src={customMedia.url}
              autoPlay
              loop
              muted
              playsInline
              className="h-full w-full object-cover object-center"
            />
          ) : (
            <img
              src={customMedia.url}
              alt=""
              className="animate-theme-banner h-full w-full object-cover object-center"
            />
          )
        ) : (
          <img
            src={`${base}${media.fullWallpaper}`}
            alt=""
            className="animate-theme-banner h-full w-full object-cover object-[center_28%]"
          />
        )}
      </div>

      {/* Layer 2: Coding-friendly adaptive reading veil (calmer center for text & code, vivid edges for art) */}
      <div
        className="fixed inset-0"
        style={{
          background: isDarkMode
            ? 'radial-gradient(ellipse 66% 78% at 52% 48%, hsl(var(--background) / 0.62) 0%, hsl(var(--background) / 0.30) 68%, hsl(var(--background) / 0.12) 100%)'
            : 'radial-gradient(ellipse 66% 78% at 52% 48%, hsl(var(--background) / 0.64) 0%, hsl(var(--background) / 0.30) 68%, hsl(var(--background) / 0.10) 100%)',
        }}
      />

      {/* Layer 3: Official Bilibili top header accent strip & ambient aurora */}
      <div
        data-theme-edge="top"
        className="absolute inset-x-0 top-0 z-10 h-[var(--theme-top-strip-height)]"
        style={{
          opacity: edgeOpacity,
          maskImage: 'linear-gradient(to bottom, #000 77%, transparent)',
          WebkitMaskImage: 'linear-gradient(to bottom, #000 77%, transparent)',
        }}
      >
        <img
          src={`${base}${media.headerStrip}`}
          alt=""
          className="h-full w-full object-cover object-[center_45%]"
        />
        <img
          src={`${base}${media.profileArtwork}`}
          alt=""
          className="absolute inset-y-0 right-0 h-full object-cover"
          style={{
            width: `min(100%, calc(var(--theme-top-strip-height) * ${media.profileAspect ?? 2.45}))`,
            objectPosition: media.profilePosition,
            maskImage: 'linear-gradient(to right, transparent, #000 14%)',
            WebkitMaskImage: 'linear-gradient(to right, transparent, #000 14%)',
          }}
        />
      </div>

      <div
        className="animate-theme-aurora absolute inset-x-0 top-0 h-64"
        style={{ backgroundImage: media.auroraGradient }}
      />

      {/* Official theme emblem badge */}
      <img
        src={`${base}${media.badge}`}
        alt=""
        className="absolute right-4 top-16 hidden h-8 w-8 object-contain opacity-80 drop-shadow sm:block"
      />

      {/* Subtle edge-placed theme particles (never cluttering center reading/coding area) */}
      {activeTheme === 'bella' ? (
        <div className="absolute inset-0">
          {BELLA_STARS.map((star) => (
            <svg
              key={`${star.left}-${star.top}`}
              viewBox="0 0 24 24"
              width={star.size}
              height={star.size}
              className={
                isDarkMode
                  ? 'animate-theme-twinkle absolute text-sky-200 drop-shadow-[0_0_6px_rgba(165,220,255,0.85)]'
                  : 'animate-theme-twinkle absolute text-fuchsia-400 drop-shadow-[0_0_5px_rgba(209,144,223,0.8)]'
              }
              style={{ left: star.left, top: star.top, animationDelay: star.delay }}
            >
              <path d="M12 1 L14.5 9.5 L23 12 L14.5 14.5 L12 23 L9.5 14.5 L1 12 L9.5 9.5 Z" fill="currentColor" />
            </svg>
          ))}
        </div>
      ) : (
        <div className="absolute inset-0">
          {MYGO_RAINDROPS.map((drop) => (
            <span
              key={`${drop.left}-${drop.delay}`}
              className="animate-theme-rain absolute top-0 block h-10 w-[2px] rounded-full"
              style={{
                left: drop.left,
                background: `linear-gradient(to bottom, transparent, ${drop.color})`,
                animationDelay: drop.delay,
                animationDuration: drop.duration,
              }}
            />
          ))}
        </div>
      )}

      {/* Layer 4: Keep the native top contour of the Bilibili dock behind its five theme icons. */}
      <div
        data-theme-edge="bottom"
        className="absolute inset-x-0 bottom-0 z-10 h-[var(--theme-bottom-strip-height)] overflow-hidden"
        style={{ opacity: edgeOpacity }}
      >
        <img
          src={`${base}${media.bottomDock}`}
          alt=""
          className="h-full w-full object-cover object-top"
        />
        <div className="absolute inset-0 mx-auto grid max-w-4xl grid-cols-5 place-items-center px-2 sm:px-6">
          {media.dockIcons.map((icon) => (
            <img
              key={icon}
              src={`${base}${icon}`}
              alt=""
              className="h-10 w-14 max-w-full object-contain drop-shadow-sm sm:h-12 sm:w-16"
            />
          ))}
        </div>
      </div>
    </div>
  );
}
