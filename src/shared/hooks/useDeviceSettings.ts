import { useEffect, useState } from 'react';

import { SHORT_TOUCH_SCREEN_QUERY } from '@/shared/constants';

type UseDeviceSettingsOptions = {
  mobileBreakpoint?: number;
  trackMobile?: boolean;
  trackPWA?: boolean;
};

const getIsMobile = (mobileBreakpoint: number): boolean => {
  if (typeof window === 'undefined') {
    return false;
  }

  return window.innerWidth < mobileBreakpoint || Boolean(window.matchMedia?.(SHORT_TOUCH_SCREEN_QUERY).matches);
};

const getIsPWA = (): boolean => {
  if (typeof window === 'undefined') {
    return false;
  }

  const navigatorWithStandalone = window.navigator as Navigator & { standalone?: boolean };

  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    Boolean(navigatorWithStandalone.standalone) ||
    document.referrer.includes('android-app://')
  );
};

type NavigatorWithUAData = Navigator & {
  userAgentData?: {
    mobile?: boolean;
  };
};

export type TouchDeviceEnv = {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  userAgentDataMobile?: boolean;
  coarsePointer?: boolean;
  noHover?: boolean;
};

const MOBILE_OR_TABLET_UA_RE =
  /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet|Silk|Kindle|PlayBook|HarmonyOS|OpenHarmony/i;

/**
 * Distinguishes phones and tablets (including iPadOS 13+ desktop-mode UA and
 * wide landscape tablets) from desktop/laptop computers (including narrow
 * desktop browser windows and touchscreen laptops with a primary mouse/trackpad).
 */
export const detectTouchMobileOrTablet = (env?: TouchDeviceEnv): boolean => {
  if (!env && typeof window === 'undefined') {
    return false;
  }

  const nav = !env && typeof navigator !== 'undefined' ? (navigator as NavigatorWithUAData) : undefined;
  const userAgent = env?.userAgent ?? nav?.userAgent ?? '';
  const platform = env?.platform ?? nav?.platform ?? '';
  const maxTouchPoints = env?.maxTouchPoints ?? nav?.maxTouchPoints ?? 0;
  const userAgentDataMobile = env?.userAgentDataMobile ?? nav?.userAgentData?.mobile === true;

  if (userAgentDataMobile) {
    return true;
  }

  if (MOBILE_OR_TABLET_UA_RE.test(userAgent)) {
    return true;
  }

  // iPadOS 13+ and iOS "Request Desktop Website" report Macintosh / MacIntel
  // with multi-touch support, whereas macOS computers report maxTouchPoints <= 1.
  if ((platform === 'MacIntel' || /Macintosh/i.test(userAgent)) && maxTouchPoints > 1) {
    return true;
  }

  const coarsePointer =
    env?.coarsePointer ??
    (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches
      : false);
  const noHover =
    env?.noHover ??
    (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(hover: none)').matches
      : false);

  // Android "Desktop site" and pure touch tablets report a coarse primary
  // pointer without hover capability.
  if (coarsePointer && noHover) {
    return true;
  }

  return false;
};

/**
 * Decides whether pressing Enter in a chat composer submits the message rather
 * than inserting a newline:
 * - Desktop: Enter sends directly; Shift+Enter inserts a newline; Ctrl/Cmd+Enter sends.
 * - Phone / Tablet: Enter inserts a newline; Ctrl/Cmd+Enter or the Send button sends.
 */
export const shouldSubmitOnEnterKey = (
  event: {
    key: string;
    shiftKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
  },
  isTouchMobileOrTablet: boolean,
): boolean => {
  if (event.key !== 'Enter') {
    return false;
  }

  if ((event.ctrlKey || event.metaKey) && !event.shiftKey) {
    return true;
  }

  if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !isTouchMobileOrTablet) {
    return true;
  }

  return false;
};

export function useIsTouchMobileOrTablet(): boolean {
  const [isTouchMobileOrTablet, setIsTouchMobileOrTablet] = useState<boolean>(
    () => detectTouchMobileOrTablet(),
  );

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const update = () => {
      setIsTouchMobileOrTablet(detectTouchMobileOrTablet());
    };

    update();

    const queries = typeof window.matchMedia === 'function'
      ? [window.matchMedia('(pointer: coarse)'), window.matchMedia('(hover: none)')]
      : [];

    const cleanups = queries.map((mq) => {
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', update);
        return () => mq.removeEventListener('change', update);
      }
      mq.addListener(update);
      return () => mq.removeListener(update);
    });

    window.addEventListener('resize', update);

    return () => {
      window.removeEventListener('resize', update);
      cleanups.forEach((cleanup) => cleanup());
    };
  }, []);

  return isTouchMobileOrTablet;
}

export function useDeviceSettings(options: UseDeviceSettingsOptions = {}) {
  const {
    mobileBreakpoint = 768,
    trackMobile = true,
    trackPWA = true
  } = options;

  // Keep the workspace, drawer and composer in sync as the device rotates.
  const [isMobile, setIsMobile] = useState<boolean>(() => (
    trackMobile ? getIsMobile(mobileBreakpoint) : false
  ));
  const [isPWA, setIsPWA] = useState<boolean>(() => (
    trackPWA ? getIsPWA() : false
  ));

  useEffect(() => {
    if (!trackMobile || typeof window === 'undefined') {
      return;
    }

    const checkMobile = () => {
      setIsMobile(getIsMobile(mobileBreakpoint));
    };

    const shortTouch = window.matchMedia?.(SHORT_TOUCH_SCREEN_QUERY);
    checkMobile();
    window.addEventListener('resize', checkMobile);
    shortTouch?.addEventListener?.('change', checkMobile);

    return () => {
      window.removeEventListener('resize', checkMobile);
      shortTouch?.removeEventListener?.('change', checkMobile);
    };
  }, [mobileBreakpoint, trackMobile]);

  useEffect(() => {
    if (!trackPWA || typeof window === 'undefined') {
      return;
    }

    const mediaQuery = window.matchMedia('(display-mode: standalone)');
    const checkPWA = () => {
      setIsPWA(getIsPWA());
    };

    checkPWA();

    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', checkPWA);
      return () => {
        mediaQuery.removeEventListener('change', checkPWA);
      };
    }

    mediaQuery.addListener(checkPWA);
    return () => {
      mediaQuery.removeListener(checkPWA);
    };
  }, [trackPWA]);

  return { isMobile, isPWA };
}
