import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { APP_SERVER_VERSION, APP_VERSION } from '@/shared/constants';
import { isNewerVersion } from '@/shared/utils';

type CheckResult = Awaited<ReturnType<typeof api.appVersion.check>>
  | { status: 'checking' | 'failed'; latest: null };

/** The protected sidebar mounts on sign-in, even while the mobile drawer is closed. */
export function useVersionCheck() {
  // Keep the local restart warning independent of GitHub availability.
  const [restartRequired, setRestartRequired] = useState(false);
  // One result supplies both the navigation badge and the version dialog.
  const [result, setResult] = useState<CheckResult>({ status: 'checking', latest: null });
  // Prevent overlapping clicks and discard responses after logout.
  const pending = useRef<AbortController | null>(null);

  const check = useCallback(async () => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setResult({ status: 'checking', latest: null });
    const timer = window.setTimeout(() => controller.abort(), 10000);
    try {
      const next = await api.appVersion.check(APP_VERSION, controller.signal);
      if (pending.current === controller) setResult(next);
    } catch {
      if (pending.current === controller) setResult({ status: 'failed', latest: null });
    } finally {
      window.clearTimeout(timer);
      if (pending.current === controller) pending.current = null;
    }
  }, []);

  useEffect(() => {
    const local = new AbortController();
    // Start after mount so Strict Mode's throwaway mount never sends a request.
    const start = window.setTimeout(() => {
      void check();
      void api.appVersion.health(local.signal).then(async response => {
        if (!response.ok) return;
        const { version } = await response.json();
        if (!local.signal.aborted && typeof version === 'string') {
          setRestartRequired(isNewerVersion(APP_SERVER_VERSION, version));
        }
      }).catch(() => undefined);
    }, 0);
    return () => {
      window.clearTimeout(start);
      local.abort();
      pending.current?.abort();
      pending.current = null;
    };
  }, [check]);

  return { ...result, check, restartRequired, updateAvailable: result.status === 'available' };
}
