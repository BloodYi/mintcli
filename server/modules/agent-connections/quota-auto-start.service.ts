import { createHash } from 'node:crypto';

import { antigravityBridge } from '@/modules/antigravity/index.js';
import { claudeAccounts } from '@/modules/claude-accounts/index.js';
import { connectionService } from '@/modules/codex-connections/index.js';
import { appConfigDb, getConnection } from '@/modules/database/index.js';
import type { AnyRecord } from '@/shared/types.js';

const CONFIG_KEY = 'agent_quota_auto_start_v1';
const FIVE_HOURS = 5 * 60 * 60_000;
const CHECK_INTERVAL = 5 * 60_000;
const SEND_TIMEOUT = 60_000;

type Attempt = { at: number; result: 'pending' | 'sent' | 'failed' };
type Preference = { enabled: boolean; identity: string; attempts: Record<string, Attempt> };
type Preferences = Record<string, Preference>;

// The same account slot can be reauthorized with a different login. Never let a new
// email inherit a previous opt-in. Some CLI accounts have only a stable profile ID.
function identity(email?: string): string {
  return email ? createHash('sha256').update(email.trim().toLowerCase()).digest('hex') : '';
}

function readPreferences(strict = false): Preferences {
  const raw = appConfigDb.get(CONFIG_KEY);
  if (raw === null) return {};
  try {
    const all: Preferences = JSON.parse(raw);
    if (all && typeof all === 'object' && !Array.isArray(all) && Object.entries(all).every(([id, pref]) =>
      /^(codex|claude|antigravity):.+$/.test(id) && typeof pref?.enabled === 'boolean'
      && typeof pref.identity === 'string' && pref.attempts && typeof pref.attempts === 'object'
      && !Array.isArray(pref.attempts) && Object.values(pref.attempts).every(attempt =>
        Number.isSafeInteger(attempt?.at) && attempt.at > 0 && ['pending', 'sent', 'failed'].includes(attempt.result)))) {
      return all;
    }
  } catch { /* Corrupt preferences must not bring down the catalog or timer. */ }
  if (strict) throw new Error('自动启动设置损坏，已暂停发送');
  return {};
}

// Claim before sending. Even a crash after upstream acceptance must not cause another
// request on restart. Disabling an account keeps its last claims for the same reason.
function update(id: string, change: (pref: Preference) => boolean): boolean {
  return getConnection().transaction(() => {
    const all = readPreferences(true);
    const pref = all[id] ??= { enabled: false, identity: '', attempts: {} };
    if (!change(pref)) return false;
    appConfigDb.set(CONFIG_KEY, JSON.stringify(all));
    return true;
  }).immediate();
}

function status(pref?: Preference) {
  const latest = Object.values(pref?.attempts ?? {}).sort((a, b) => b.at - a.at)[0];
  const enabled = pref?.enabled === true;
  if (!latest) return { enabled };
  // An interrupted process can leave a claim without a response.
  const interrupted = latest.result === 'pending' && Date.now() - latest.at > SEND_TIMEOUT;
  return { enabled, lastAttemptAt: latest.at, lastResult: interrupted ? 'failed' as const : latest.result };
}

function isIdle(window: AnyRecord, checkedAt: number) {
  if (window.remainingPercent !== 100 || (window.usedPercent != null && window.usedPercent !== 0)) return false;
  // Some providers return "now + 5h" on every idle read. Once the timestamp is
  // counting down, a rounded display of 100% is insufficient evidence of a reset.
  const reset = window.resetsAt;
  return reset == null || (Number.isFinite(reset) && Math.abs(reset * 1000 - checkedAt - FIVE_HOURS) <= 60_000);
}

function idleGroups(id: string, snapshot: AnyRecord): string[] | null {
  const { checkedAt, windows } = snapshot;
  if (snapshot.connectionId !== id || snapshot.status !== 'available' || snapshot.authExpired
    || snapshot.cached || snapshot.stale || snapshot.quotaMode === 'managed'
    || snapshot.ordinaryUsageAllowed === false || snapshot.spendControlReached
    || !Number.isFinite(checkedAt) || Math.abs(Date.now() - checkedAt) > 90_000
    || !Array.isArray(windows)) return null;

  const rows: AnyRecord[] = windows;
  const usable = (row: AnyRecord) => Number.isFinite(row.remainingPercent) && row.remainingPercent > 0 && row.remainingPercent <= 100
    && row.included !== false && !row.payg;
  if (id.startsWith('antigravity:')) {
    if (snapshot.creditsIneligible) return [];
    // Gemini and third-party models have separate 5h and weekly limits.
    return ['Gemini Models', 'Claude and GPT models'].filter(group => {
      const matching = rows.filter(w => w.model?.toLowerCase() === group.toLowerCase());
      return matching.some(w => w.type === 'five_hour' && isIdle(w, checkedAt))
        && matching.every(usable);
    });
  }
  if (id.startsWith('codex:')) {
    const base = rows.filter(w => /^codex$/i.test(w.limitId ?? w.bucket));
    return base.some(w => w.minutes === 300 && isIdle(w, checkedAt)) && base.every(usable) ? ['codex'] : [];
  }
  if (id.startsWith('claude:')) {
    const base = rows.filter(w => w.bucket === '5 小时' || /^7 天(?: \((?:all models|.*haiku.*)\))?$/i.test(w.bucket));
    return base.some(w => w.bucket === '5 小时' && isIdle(w, checkedAt)) && base.every(usable) ? ['claude'] : [];
  }
  return [];
}

async function send(id: string, group: string, signal: AbortSignal) {
  const account = id.slice(id.indexOf(':') + 1);
  if (group === 'codex') return connectionService.startQuotaWindow(account, signal);
  if (group === 'claude') return claudeAccounts.startQuotaWindow(account, signal);
  return antigravityBridge.startQuotaWindow(account, group, signal);
}

/** Used by agent-connections to poll opted-in accounts even when no browser is open. */
export function createQuotaAutoStart(
  readQuota: (id: string, signal: AbortSignal) => Promise<AnyRecord>,
  readLogin: (id: string, signal: AbortSignal) => Promise<string> = async () => '',
) {
  let timer: NodeJS.Timeout | undefined;
  const running = new Map<string, AbortController>();
  const nextCheck = new Map<string, number>();

  async function check(id: string) {
    if (!timer || running.has(id) || (nextCheck.get(id) ?? 0) > Date.now()) return;
    const controller = new AbortController();
    const { signal } = controller;
    running.set(id, controller);
    nextCheck.set(id, Date.now() + CHECK_INTERVAL);
    try {
      const snapshot = await readQuota(id, signal);
      if (signal.aborted) return;
      const groups = idleGroups(id, snapshot);
      if (!groups) return;
      // A known active window cannot refill until its reset. Only trust times from
      // this fresh read, and wake for the earliest of multiple AGY model groups.
      if (!groups.length) {
        const resets = snapshot.windows
          .filter((w: AnyRecord) => w.minutes === 300 || w.type === 'five_hour' || w.bucket === '5 小时')
          .map((w: AnyRecord) => w.resetsAt * 1000);
        const firstReset = Math.min(...resets);
        if (firstReset > Date.now() && firstReset <= Date.now() + FIVE_HOURS) nextCheck.set(id, firstReset);
        return;
      }
      const login = identity(await readLogin(id, signal));
      let sent = false;
      for (const group of groups) {
        if (signal.aborted) return;
        const at = Date.now();
        if (at - snapshot.checkedAt > 90_000) break;
        const claimed = update(id, pref => {
          const last = pref.attempts[group];
          if (!pref.enabled || pref.identity !== login || (last && at - last.at < FIVE_HOURS)) return false;
          pref.attempts[group] = { at, result: 'pending' };
          return true;
        });
        if (!claimed) continue;
        let result: Attempt['result'] = 'failed';
        try {
          await send(id, group, AbortSignal.any([signal, AbortSignal.timeout(SEND_TIMEOUT)]));
          result = 'sent';
          sent = true;
        } catch { /* The provider may already have received the message. Keep the claim. */ }
        update(id, pref => {
          if (pref.attempts[group]?.at !== at) return false;
          pref.attempts[group].result = result;
          return true;
        });
      }
      // Let the official service publish the new reset time, then refresh the
      // stored snapshot. Never manufacture a local countdown on a successful send.
      if (sent && !signal.aborted) nextCheck.set(id, Date.now() + 15_000);
    } catch { /* A missing account or failed live read cannot authorize a message. */ }
    finally {
      if (running.get(id) === controller) running.delete(id);
    }
  }

  function sweep() {
    const prefs = readPreferences();
    const dueFirst = Object.keys(prefs).sort((a, b) => (nextCheck.get(a) ?? 0) - (nextCheck.get(b) ?? 0));
    for (const id of dueFirst) {
      // Bound the number of quota CLI processes launched together after startup.
      if (running.size >= 4) break;
      if (prefs[id].enabled) void check(id);
    }
  }

  return {
    forCatalog() {
      const prefs = readPreferences();
      return (id: string, email?: string) => status(prefs[id]?.identity === identity(email) ? prefs[id] : undefined);
    },
    configure(id: string, enabled: boolean, email?: string) {
      update(id, pref => {
        if (!enabled && !pref.enabled) return false;
        if (enabled && pref.identity !== identity(email)) {
          pref.identity = identity(email);
          pref.attempts = {};
        }
        pref.enabled = enabled;
        return true;
      });
      if (enabled) void check(id);
      else {
        running.get(id)?.abort();
        running.delete(id);
        nextCheck.delete(id);
      }
      return status(readPreferences()[id]);
    },
    start() {
      if (timer) return;
      timer = setInterval(sweep, 60_000);
      timer.unref();
      sweep();
    },
    close() {
      clearInterval(timer);
      timer = undefined;
      for (const controller of running.values()) controller.abort();
      running.clear();
      nextCheck.clear();
    },
  };
}
