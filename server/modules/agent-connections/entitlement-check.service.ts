import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Persisted marker of the last full entitlement (subscription tier) check. */
type EntitlementCheckState = { day: string; checkedAt: number; trigger: 'daily' | 'manual' };

const stateFile = () => path.join(process.env.AGENT_CONNECTIONS_ROOT || path.join(os.homedir(), 'unified'), 'entitlement-check.json');

/** Calendar day in the server's local time zone (override with ENTITLEMENT_CHECK_TZ), e.g. 2026-12-11. */
function localDay(now: number): string {
  const timeZone = process.env.ENTITLEMENT_CHECK_TZ || undefined;
  return new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function readState(): EntitlementCheckState | null {
  try {
    const value = JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as EntitlementCheckState;
    return typeof value?.day === 'string' && typeof value.checkedAt === 'number' ? value : null;
  } catch { return null; }
}

function writeState(value: EntitlementCheckState) {
  fs.mkdirSync(path.dirname(stateFile()), { recursive: true, mode: 0o700 });
  const temp = stateFile() + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temp, stateFile());
}

/**
 * Used by the connections catalog: the first catalog load of each day (i.e. the first sign-in / app open)
 * claims a full entitlement re-check, so tiers that changed upstream (upgrade, downgrade, expired seat) show up
 * without waiting for per-provider caches. Manual refreshes also record the check time.
 */
export function createEntitlementCheck(now: () => number = Date.now) {
  let memory: EntitlementCheckState | null = null;
  const current = () => memory || (memory = readState());
  const record = (trigger: EntitlementCheckState['trigger']) => {
    const at = now();
    memory = { day: localDay(at), checkedAt: at, trigger };
    try { writeState(memory); } catch { /* The in-memory marker still prevents repeated checks until restart. */ }
    return memory;
  };
  return {
    /** Returns true exactly once per local day; the marker is written before the check runs so concurrent polls never repeat it. */
    claimDaily(): boolean {
      if (current()?.day === localDay(now())) return false;
      record('daily');
      return true;
    },
    recordManual() { return record('manual'); },
    state(): EntitlementCheckState | null { return current(); },
  };
}

/** Shared process-wide daily entitlement marker. */
export const entitlementCheck = createEntitlementCheck();
