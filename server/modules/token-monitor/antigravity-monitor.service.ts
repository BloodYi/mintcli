import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { antigravityBridge } from '@/modules/antigravity/index.js';
import {
  buildSessionModelUsage,
  computeTokensPerSec,
  emptyMonitorTokens,
} from './model-usage.service.js';
import type {
  AnyRecord as Row,
  MonitorTimedUsageEvent,
  MonitorTokens,
  ReplyModelEvidence,
} from '@/shared/index.js';

function extractSafeTransport(route: Row): 'claude_agy' | 'acp' | 'cli' | null {
  const raw = typeof route.transport === 'string' ? route.transport.trim().toLowerCase() : '';
  if (raw === 'claude_agy' || raw === 'claude-agy') return 'claude_agy';
  if (raw === 'acp') return 'acp';
  if (raw === 'cli') return 'cli';
  return null;
}

function extractSafePlugins(route: Row): string[] {
  const plugins: string[] = [];
  const armor = route.armor;
  if (armor === true || (armor && typeof armor === 'object' && (armor as Row).enabled !== false)) {
    plugins.push('Armor');
  }
  const transam = route.transam;
  if (transam === true || (transam && typeof transam === 'object' && (transam as Row).enabled !== false)) {
    const tier = transam && typeof transam === 'object' && typeof (transam as Row).tier === 'string'
      ? String((transam as Row).tier).trim().toUpperCase()
      : '';
    plugins.push(/^4[AHN]$/.test(tier) ? `TRANS-AM ${tier}` : 'TRANS-AM');
  }
  const agyFast = route.agy_fast;
  if (agyFast === true || (agyFast && typeof agyFast === 'object' && (agyFast as Row).enabled !== false)) {
    plugins.push('agy-fast');
  }
  const thinkLang = route.think_lang;
  if (thinkLang === true || (thinkLang && typeof thinkLang === 'object' && (thinkLang as Row).enabled !== false)) {
    plugins.push('思考跟随');
  }
  return plugins;
}

function addTokens(target: MonitorTokens, delta: MonitorTokens): void {
  target.input += delta.input;
  target.output += delta.output;
  target.cacheRead += delta.cacheRead;
  target.cacheWrite += delta.cacheWrite;
  target.reasoning += delta.reasoning;
  target.total += delta.total;
}

let resolvedAgyPaths: { messagesDir: string; sessionDbDir: string } | null = null;

/** Used by the supplemental usage scan to find the same native conversations and stored replies. */
export function getAgyStoragePaths(): { messagesDir: string; sessionDbDir: string } {
  if (resolvedAgyPaths) return resolvedAgyPaths;
  let messagesDir = process.env.AGY_MESSAGES_DIR?.trim() || '';
  if (!messagesDir && process.env.ANTIGRAVITY_ENV_FILE) {
    try {
      const envContent = readFileSync(process.env.ANTIGRAVITY_ENV_FILE, 'utf8');
      for (const line of envContent.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('AGY_MESSAGES_DIR=')) {
          messagesDir = trimmed.slice('AGY_MESSAGES_DIR='.length).trim().replace(/^['"]|['"]$/g, '');
          break;
        }
      }
    } catch {
      // Fall back to default home path when env file is absent.
    }
  }
  if (!messagesDir) {
    messagesDir = path.join(os.homedir(), 'antigravity-home', 'data', 'messages');
  }
  const agyHome = path.dirname(path.dirname(messagesDir));
  resolvedAgyPaths = {
    messagesDir,
    sessionDbDir: path.join(agyHome, '.gemini', 'antigravity-cli', 'conversations'),
  };
  return resolvedAgyPaths;
}

type AgyMonitorResult = Awaited<ReturnType<typeof buildAntigravityMonitorSnapshot>>;
const agyMonitorCache = new Map<string, { key: string; value: AgyMonitorResult }>();

async function computeAgyDiskCacheKey(cid: string, configuredModel: string | null): Promise<string | null> {
  if (!/^[a-zA-Z0-9._-]{1,120}$/.test(cid)) return null;
  const { messagesDir, sessionDbDir } = getAgyStoragePaths();
  try {
    const msgStat = await stat(path.join(messagesDir, `${cid}.json`));
    const dbStat = await stat(path.join(sessionDbDir, `${cid}.db`)).catch(() => null);
    return `${cid}\0${configuredModel || ''}\0${msgStat.size}:${msgStat.mtimeMs}:${dbStat ? `${dbStat.size}:${dbStat.mtimeMs}` : 'none'}`;
  } catch {
    return null;
  }
}

/** Used by the monitor service to inspect persisted AGY replies and their response evidence. */
export async function readAntigravityMonitor(session: Row) {
  const cid = String(session.provider_session_id || session.session_id || '');
  const configuredModel = (session.model as string | null) || null;
  const cacheKey = await computeAgyDiskCacheKey(cid, configuredModel);
  if (cacheKey) {
    const cached = agyMonitorCache.get(cid);
    if (cached?.key === cacheKey) {
      return {
        ...cached.value,
        sessionId: session.session_id,
        provider: session.provider,
        configuredModel,
        checkedAt: Date.now(),
      };
    }
  }
  const built = await buildAntigravityMonitorSnapshot(session);
  if (cacheKey) {
    if (agyMonitorCache.size >= 256) {
      const oldest = agyMonitorCache.keys().next().value;
      if (oldest !== undefined) agyMonitorCache.delete(oldest);
    }
    agyMonitorCache.set(cid, { key: cacheKey, value: built });
  }
  return built;
}

async function buildAntigravityMonitorSnapshot(session: Row) {
  const base = {
    sessionId: session.session_id,
    provider: session.provider,
    configuredModel: session.model || null,
    returnedModel: null as string | null,
    checkedAt: Date.now(),
  };
  const response = await antigravityBridge.request(
    'GET',
    '/api/conversations/' + encodeURIComponent(session.provider_session_id || session.session_id) + '/messages',
    undefined,
    AbortSignal.timeout(15000),
  );
  if (!response.ok) throw new Error('AGY 原始记录暂不可读');
  const data = (await response.json()) as Row;
  const seen = new Set<string>();
  const replyModels: ReplyModelEvidence[] = [];
  const replies = [];
  const usage: MonitorTimedUsageEvent[] = [];
  const recorded = new Set<string>();
  const reported = new Set<string>();
  let snapshotCount = 0;
  let previousSnapshot: MonitorTokens | null = null;
  const detail: MonitorTimedUsageEvent[] = [];
  let cacheBasisKnown = true;
  let promptRead = 0;
  let promptBasis = 0;

  for (const [index, message] of (data.messages || []).entries()) {
    if (message.role !== 'assistant') continue;
    const id = String(message.id || index);
    if (seen.has(id)) continue;
    seen.add(id);
    const route = (message.routeInfo && typeof message.routeInfo === 'object' ? message.routeInfo : {}) as Row;
    const valid = (value: unknown): value is string =>
      typeof value === 'string' && !!value.trim() && value.length <= 256;
    const models: string[] = (
      Array.isArray(route.returned_model_fulls) && route.returned_model_fulls.length
        ? route.returned_model_fulls
        : route.returned_models || []
    ).filter(valid);
    models.forEach(model => reported.add(model));
    if (valid(message.requestedModel || message.model)) {
      recorded.add(message.requestedModel || message.model);
    }
    base.returnedModel = models.at(-1) || null;
    const timestamp = message.timestamp || message.created_at || '';
    const requested = message.requestedModel || route.requested_model || message.model;
    const requestedModel = valid(requested) ? requested : null;
    const transport = extractSafeTransport(route);
    const plugins = extractSafePlugins(route);
    const isPerTurn = transport === 'claude_agy' || transport === 'acp';

    const stepIds = Array.isArray(message.steps)
      ? message.steps
          .filter((step: Row) => step?.type === 'text' && typeof step.id === 'string' && step.id)
          .map((step: Row) => String(step.id))
      : [];

    const content = String(message.content || '');
    const metrics = typeof message.metrics === 'string' ? message.metrics : '';
    const count = (pattern: RegExp) => Number(metrics.match(pattern)?.[1]?.replaceAll(',', '') || 0);
    const durationSeconds = Number(metrics.match(/⏱️\s*(\d+(?:\.\d+)?)s/)?.[1] || 0);
    const rawDurationMs = durationSeconds > 0 ? Math.round(durationSeconds * 1000) : null;
    let effectiveDurationMs: number | null = null;
    let tokensPerSec: number | null = null;

    if (/^[\d,]+ tokens/.test(metrics)) {
      const tokens: MonitorTokens = {
        total: count(/^([\d,]+) tokens/),
        input: count(/输入 ([\d,]+)/),
        output: count(/输出 ([\d,]+)/),
        cacheRead: count(/缓存 ([\d,]+)/),
        cacheWrite: count(/缓存写入 ([\d,]+)/),
        reasoning: count(/思考 ([\d,]+)/),
      };
      // Legacy AGY print-mode (`snapshot`) reports cumulative output and conversation wall-clock age
      // since Turn 1 (including inter-turn user idle time) on resumed turns (`snapshotCount >= 1`).
      // Only Turn 1 (`snapshotCount === 0`) or per-turn ACP/Claude->agy entries measure pure generation time.
      const isTimedTurn = isPerTurn || snapshotCount === 0;
      if (!isPerTurn) snapshotCount += 1;
      effectiveDurationMs = isTimedTurn ? rawDurationMs : null;
      tokensPerSec = computeTokensPerSec(tokens.output, effectiveDurationMs);
      usage.push({
        kind: isPerTurn ? 'turn' : 'snapshot',
        timestamp,
        tokens,
        model: new Set(models).size === 1 ? base.returnedModel : null,
        requestedModel,
        durationMs: effectiveDurationMs,
        tokensPerSec,
      });
      const entry = usage[usage.length - 1];
      const step = { ...tokens };
      let reset = false;
      if (!isPerTurn && previousSnapshot) {
        for (const key of Object.keys(step) as Exclude<keyof MonitorTokens, 'cacheWrite1h' | 'billing'>[]) {
          step[key] -= previousSnapshot[key];
          if (step[key] < 0) reset = true;
        }
      }
      if (!isPerTurn) previousSnapshot = tokens;
      // Claude SDK reports uncached input. Other historical transports do not
      // always specify whether input includes cache reads; preserve unknowns.
      const separate = transport === 'claude_agy' || step.cacheRead > step.input ||
        step.total === step.input + step.output + step.cacheRead + step.cacheWrite;
      const known = !reset && /输入 [\d,]+/.test(metrics) && (separate || step.cacheRead === 0);
      cacheBasisKnown &&= known;
      if (known) {
        promptRead += step.cacheRead;
        promptBasis += step.input + step.cacheRead + step.cacheWrite;
      }
      detail.push({ ...entry, kind: reset ? 'snapshot' : 'turn', tokens: reset ? tokens : step,
        newInputTokens: known ? step.input : null });

    }

    replyModels.push({
      messageIds: [...new Set([id, ...stepIds])],
      timestamp: String(timestamp),
      requestedModel,
      reportedModel: base.returnedModel,
      ...(effectiveDurationMs !== null && tokensPerSec !== null ? { durationMs: effectiveDurationMs, tokensPerSec } : {}),
      ...(transport ? { transport } : {}),
      ...(plugins.length ? { plugins } : {}),
    });

    replies.push({
      id,
      timestamp,
      model: base.returnedModel,
      content: content.slice(0, 100000),
      truncated: content.length > 100000,
      raw: {
        id,
        role: 'assistant',
        ...(base.returnedModel ? { model: base.returnedModel } : {}),
        content: content.slice(0, 100000),
        reportedModels: models,
        ...(transport ? { transport } : {}),
        ...(plugins.length ? { plugins } : {}),
        ...(metrics ? { metrics } : {}),
      },
    });
  }

  const hasPerTurn = usage.some(entry => entry.kind === 'turn');
  const hasSnapshot = usage.some(entry => entry.kind === 'snapshot');
  let totals: MonitorTokens | null = null;
  let turnsForAttribution: MonitorTimedUsageEvent[] = usage;
  let nativeCumulative = true;

  if (usage.length > 0) {
    if (!hasPerTurn) {
      // Legacy AGY print-mode sessions store cumulative session snapshots; never sum them together.
      totals = usage.at(-1)?.tokens || null;
      nativeCumulative = true;
    } else if (!hasSnapshot) {
      // Modern ACP and Claude -> agy turns emit exact per-turn usage; sum across turns.
      const sum = emptyMonitorTokens();
      for (const entry of usage) addTokens(sum, entry.tokens);
      totals = sum;
      nativeCumulative = false;
    } else {
      // Mixed history: take the latest legacy cumulative snapshot once plus per-turn ACP/Claude->agy entries.
      const sum = emptyMonitorTokens();
      const normalizedTurns: MonitorTimedUsageEvent[] = [];
      let prevSnap = emptyMonitorTokens();
      let latestSnap: MonitorTokens | null = null;
      let seenSnapshots = 0;
      for (const entry of usage) {
        if (entry.kind === 'snapshot') {
          latestSnap = entry.tokens;
          const delta: MonitorTokens = {
            input: Math.max(0, entry.tokens.input - prevSnap.input),
            output: Math.max(0, entry.tokens.output - prevSnap.output),
            cacheRead: Math.max(0, entry.tokens.cacheRead - prevSnap.cacheRead),
            cacheWrite: Math.max(0, entry.tokens.cacheWrite - prevSnap.cacheWrite),
            reasoning: Math.max(0, entry.tokens.reasoning - prevSnap.reasoning),
            total: Math.max(0, entry.tokens.total - prevSnap.total),
          };
          const keepTiming = seenSnapshots === 0;
          seenSnapshots += 1;
          normalizedTurns.push({
            ...entry,
            kind: 'turn',
            tokens: delta,
            durationMs: keepTiming ? entry.durationMs : null,
            tokensPerSec: keepTiming ? computeTokensPerSec(delta.output, entry.durationMs) : null,
          });
          prevSnap = entry.tokens;
        } else {
          addTokens(sum, entry.tokens);
          normalizedTurns.push(entry);
        }
      }
      if (latestSnap) addTokens(sum, latestSnap);
      totals = sum;
      turnsForAttribution = normalizedTurns;
      nativeCumulative = false;
    }
  }

  const recordedModels = [...recorded];
  const reportedModels = [...reported];
  const attribution = buildSessionModelUsage({
    totals,
    turns: turnsForAttribution,
    recordedModels,
    reportedModels,
    configuredModel: base.configuredModel,
    nativeCumulative,
  });

  const totalsScope = hasPerTurn ? 'session' : 'native';
  const usageNote = !usage.length
    ? undefined
    : hasPerTurn
      ? 'ACP / Claude → agy 按逐轮真实返回累计用量，缓存单独报告。'
      : 'AGY 用量来自原生累计快照，缓存单独报告；总计沿用原生口径，不叠加各次累计值。';

  return {
    ...base,
    status: 'ok',
    replies: replies.slice(-30).reverse(),
    cacheReadShare: cacheBasisKnown && promptBasis > 0 ? promptRead / promptBasis : null,
    usage: detail.slice(-60).reverse(),
    replyModels,
    totals,
    totalsScope,
    speed: attribution.speed,
    latestSpeed: attribution.latestSpeed,
    timedOutputTokens: attribution.timedOutputTokens,
    timedDurationMs: attribution.timedDurationMs,
    modelUsage: attribution.modelUsage,
    limited: replies.length > 30,
    recordedModels,
    reportedModels,
    usageNote,
    alerts: [],
  };
}
