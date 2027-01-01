import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { AppError } from '@/shared/index.js';

import { readCreditBalance } from './credit-balance.service.js';

type Window = { bucket: string; limitId: string; minutes: number | null; usedPercent: number | null; remainingPercent: number | null; resetsAt: number | null };
type ResetCredit = { id: string; title: string | null; description: string | null; expiresAt: number | null };
export type CodexCreditsSnapshot = { hasCredits: boolean; unlimited: boolean; balance: string | null;
  /** Parts of the balance that expire, soonest first. Only known when the workspace balance could be read. */
  expiring?: { granted: number | null; remaining: number; expiresAt: number | null }[] };
/** Used by connectionService to type unified Codex quota snapshots including auth-expired states. */
export type CodexQuotaSnapshot = { status: string; authExpired?: boolean; planType?: string; windows: Window[]; checkedAt: number; reason?: string;
  ordinaryUsageAllowed?: boolean | null; spendControlReached?: boolean | null; credits?: CodexCreditsSnapshot | null;
  resetCredits?: { availableCount: number; credits: ResetCredit[] | null } | null; resetOutcome?: string };
type Snapshot = CodexQuotaSnapshot;
type ResetAttempt = { idempotencyKey: string; creditId?: string };
const resets = new Map<string, { key: string; expires: number; value: Promise<Snapshot>; active: boolean }>();
const pending = new Map<string, { expires: number; value: Promise<Snapshot> }>();
const unavailable = (): Snapshot => ({ status: 'unavailable', windows: [], checkedAt: Date.now(), resetCredits: null, reason: '暂时无法读取官方额度，请稍后刷新或重新授权账号。' });
const authExpired = (): Snapshot => ({ status: 'auth_expired', authExpired: true, windows: [], checkedAt: Date.now(), resetCredits: null, reason: '授权已失效，请重新登录' });
const AUTH_REVOKED_RE = /token_revoked|refresh_token_invalidated|refresh_token_reused|refresh token was revoked|invalidated oauth token|your session has ended|workspace routing discovery unauthorized\s*\(401\)|401\s+unauthorized/i;
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;

function isAuthRevokedSignal(value: unknown): boolean {
  if (!value) return false;
  if (typeof value === 'string') return AUTH_REVOKED_RE.test(value);
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.message === 'string' && AUTH_REVOKED_RE.test(rec.message)) return true;
    try { return AUTH_REVOKED_RE.test(JSON.stringify(value)); } catch { return false; }
  }
  return false;
}

function resetCredits(value: unknown): Snapshot['resetCredits'] {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const count = number(raw.availableCount);
  if (count === null || !Number.isSafeInteger(count) || count < 0) return null;
  const credits = Array.isArray(raw.credits) ? raw.credits.flatMap(item => {
    if (!item || typeof item !== 'object' || item.status !== 'available' || item.resetType !== 'codexRateLimits'
      || typeof item.id !== 'string' || !item.id || item.id.length > 512) return [];
    return [{ id: item.id, title: typeof item.title === 'string' ? item.title.slice(0, 200) : null,
      description: typeof item.description === 'string' ? item.description.slice(0, 2000) : null, expiresAt: number(item.expiresAt) }];
  }) : null;
  return { availableCount: count, credits };
}

function parseCredits(value: unknown): CodexCreditsSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.hasCredits !== 'boolean' && typeof raw.unlimited !== 'boolean' && raw.balance === undefined) return null;
  return {
    hasCredits: raw.hasCredits === true,
    unlimited: raw.unlimited === true,
    balance: typeof raw.balance === 'string' && raw.balance.trim()
      ? raw.balance.trim().slice(0, 64)
      : typeof raw.balance === 'number' && Number.isFinite(raw.balance)
        ? String(raw.balance)
        : null,
  };
}

function snapshot(value: Record<string, unknown>, planType: string): Snapshot {
  const byId = value.rateLimitsByLimitId as Record<string, Record<string, unknown>> | undefined;
  const legacy = value.rateLimits as Record<string, unknown> | undefined;
  const buckets = byId && Object.keys(byId).length ? Object.entries(byId) : legacy ? [[String(legacy.limitId || 'codex'), legacy] as const] : [];
  const windows: Window[] = [];
  let credits: CodexCreditsSnapshot | null = null;
  let spendControlReached: boolean | null = null;
  for (const [id, bucket] of buckets) {
    if (!bucket || typeof bucket !== 'object') continue;
    if (!credits) credits = parseCredits(bucket.credits);
    if (spendControlReached === null && typeof bucket.spendControlReached === 'boolean') {
      spendControlReached = bucket.spendControlReached;
    }
    for (const slot of ['primary', 'secondary']) {
      const window = bucket[slot] as Record<string, unknown> | null;
      if (!window || typeof window !== 'object') continue;
      // Invalid or tiny nonzero usage must not become an unused quota window.
      const raw = number(window.usedPercent), used = raw === null || raw < 0 ? null : Math.min(100, raw);
      windows.push({ bucket: String(bucket.limitName || id).slice(0, 80), limitId: id, minutes: number(window.windowDurationMins),
        usedPercent: used, remainingPercent: used === null ? null : used < 0.1 ? 100 - used : Math.round((100 - used) * 10) / 10,
        resetsAt: number(window.resetsAt) });
    }
  }
  if (!credits && legacy) credits = parseCredits(legacy.credits);
  if (spendControlReached === null && legacy && typeof legacy.spendControlReached === 'boolean') {
    spendControlReached = legacy.spendControlReached;
  }
  const ordinaryUsageAllowed = typeof value.ordinaryUsageAllowed === 'boolean' ? value.ordinaryUsageAllowed : null;
  return {
    status: windows.length ? 'available' : 'unavailable',
    planType,
    windows,
    checkedAt: Date.now(),
    ...(ordinaryUsageAllowed !== null ? { ordinaryUsageAllowed } : {}),
    ...(spendControlReached !== null ? { spendControlReached } : {}),
    // An explicit null replaces a saved balance, a missing field keeps it (accountQuotasDb).
    credits,
    resetCredits: resetCredits(value.rateLimitResetCredits),
    ...(windows.length ? {} : { reason: '官方本次没有返回额度窗口。' }),
  };
}

function requestQuota(env: Record<string, string>, refreshToken = false, reset?: ResetAttempt): Promise<Snapshot> {
  return new Promise(resolve => {
    const child = spawn(env.CODEX_QUOTA_BIN || 'codex', ['app-server'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const reader = createInterface({ input: child.stdout });
    let done = false, planType = '', bytes = 0, stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (done) return;
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-8192);
    });
    const finish = (value: Snapshot) => {
      if (done) return;
      done = true; clearTimeout(timer); reader.close(); child.stdin.end(); child.kill();
      const force = setTimeout(() => child.kill('SIGKILL'), 1000); force.unref();
      child.once('close', () => clearTimeout(force)); resolve(value);
    };
    const timer = setTimeout(() => finish(unavailable()), 25000); timer.unref();
    const send = (id: number, method: string, params?: unknown) => {
      child.stdin.write(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }) + '\n');
    };
    child.stdin.on('error', () => finish(unavailable()));
    child.once('error', () => finish(unavailable()));
    child.once('close', () => finish(isAuthRevokedSignal(stderrTail) ? authExpired() : unavailable()));
    reader.on('line', line => {
      if (done) return;
      bytes += Buffer.byteLength(line);
      if (bytes > 4 * 1024 * 1024) { finish(unavailable()); return; }
      let reply: { id?: number; error?: unknown; result?: Record<string, unknown> };
      try { reply = JSON.parse(line); } catch { return; }
      if (reply.error) {
        finish(isAuthRevokedSignal(reply.error) || isAuthRevokedSignal(stderrTail) ? authExpired() : unavailable());
        return;
      }
      if (reply.id === 0) {
        child.stdin.write('{"method":"initialized"}\n'); send(1, 'account/read', { refreshToken });
      } else if (reply.id === 1) {
        const account = reply.result?.account as { type?: string; planType?: string } | undefined;
        if (account?.type !== 'chatgpt') { finish(unavailable()); return; }
        planType = typeof account.planType === 'string' ? account.planType : '';
        if (refreshToken) { finish({ status: 'refreshed', planType, windows: [], checkedAt: Date.now() }); return; }
        if (reset) send(2, 'account/rateLimitResetCredit/consume', reset);
        else send(2, 'account/rateLimits/read');
      } else if (reply.id === 2) {
        if (!reset) { finish(snapshot(reply.result || {}, planType)); return; }
        const outcome = reply.result?.outcome;
        finish(typeof outcome === 'string' && ['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed'].includes(outcome)
          ? { status: 'completed', resetOutcome: outcome, windows: [], checkedAt: Date.now() } : unavailable());
      }
    });
    send(0, 'initialize', { clientInfo: { name: 'mintcli_usage_reader', title: 'mintcli usage', version: '1.0.0' } });
  });
}

/** Codex reports that an account has credits, but for workspaces not how many. */
async function withCreditBalance(value: Snapshot, env: Record<string, string>): Promise<Snapshot> {
  if (!value.credits?.hasCredits || value.credits.unlimited) return value;
  const known = await readCreditBalance(env);
  return known ? { ...value, credits: { ...value.credits, balance: String(known.balance), expiring: known.expiring } } : value;
}

/** Used by connectionService for isolated, deduplicated official quota reads without model calls. */
export function readAccountQuota(env: Record<string, string>, force = false): Promise<Snapshot> {
  const key = env.CODEX_HOME;
  const existing = pending.get(key);
  if (!force && existing && existing.expires > Date.now()) return existing.value;
  const value = requestQuota(env).then(result => withCreditBalance(result, env)).catch(unavailable);
  pending.set(key, { expires: Date.now() + 60000, value });
  return value;
}

/** Used by connectionService after re-authorization or removal to drop cached quota and auth-expired probes. */
export function clearAccountQuotaCache(home: string): void {
  pending.delete(home);
}

/** Used by the live model catalog only after an upstream401 to retry normal managed authorization refresh. */
export async function refreshOfficialAccount(env: Record<string, string>): Promise<boolean> {
  return (await requestQuota(env, true)).status === 'refreshed';
}

/** Used by connectionService only after explicit UI confirmation; native idempotency prevents double redemption on retries. */
export function consumeAccountReset(env: Record<string, string>, idempotencyKey: string, creditId?: string): Promise<Snapshot> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idempotencyKey)
    || (creditId !== undefined && (!creditId || creditId.length > 512 || /[\x00-\x1f]/.test(creditId)))) {
    throw new AppError('重置请求格式不正确', { code: 'INVALID_RESET_REQUEST', statusCode: 400 });
  }
  const home = env.CODEX_HOME;
  const key = idempotencyKey + ':' + (creditId || '');
  for (const [id, attempt] of resets) if (!attempt.active && attempt.expires < Date.now()) resets.delete(id);
  const existing = resets.get(home);
  if (existing?.key === key) return existing.value;
  if (existing?.active) throw new AppError('这个账号正在处理重置，请稍后刷新额度', { code: 'RESET_IN_PROGRESS', statusCode: 409 });
  const attempt = { key, expires: Date.now() + 300000, active: true, value: Promise.resolve(unavailable()) };
  attempt.value = requestQuota(env, false, { idempotencyKey, ...(creditId ? { creditId } : {}) })
    .finally(() => { attempt.active = false; pending.delete(home); });
  resets.set(home, attempt);
  return attempt.value;
}
