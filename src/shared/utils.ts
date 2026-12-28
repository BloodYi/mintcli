import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

import type {
  FileTreeNode,
  MonitorCostBreakdown,
  MonitorCostSummary,
  MonitorModelPrice,
  MonitorPricing,
  MonitorSessionModelUsage,
  MonitorTierPrice,
  MonitorTokens,
  MonitorUsageLedger,
  Project,
  ProjectFilePath,
  ProjectSession,
  QuickSettingsTab,
  SlashCommand,
} from '@/shared/types';

//----------------- DEPLOYMENT MODE ------------

/**
 * Indicates whether the app runs in Platform mode (hosted) or OSS mode (self-hosted).
 * Read it to hide or gate features that only exist in one of the two deployments.
 */
export const IS_PLATFORM = import.meta.env?.VITE_IS_PLATFORM === 'true';

// ---------------------------

//----------------- TAILWIND CLASS COMPOSITION ------------

/**
 * Merges conditional class names and resolves conflicting Tailwind utilities so the
 * last-specified utility wins. Use it for every className built from props or state.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// ---------------------------

//----------------- CLIPBOARD ------------

/**
 * Copies text with `document.execCommand`, the only path that works in browsers or
 * contexts where the async Clipboard API is unavailable. Private to `copyTextToClipboard`.
 */
function fallbackCopyToClipboard(text: string): boolean {
  if (!text || typeof document === 'undefined') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
  }

  return copied;
}

/**
 * Copies text to the clipboard, falling back to a hidden textarea when the Clipboard API
 * is blocked. Resolves to whether the copy succeeded so callers can show copied feedback.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  let copied = false;

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    copied = fallbackCopyToClipboard(text);
  }

  return copied;
}

// ---------------------------

//----------------- NOTIFICATION SOUND ------------

/** localStorage key holding the user's completion-sound preference. Private to the sound helpers. */
const NOTIFICATION_SOUND_ENABLED_STORAGE_KEY = 'notificationSoundEnabled';

/** The browser's AudioContext constructor, including the webkit-prefixed fallback; undefined outside a browser. */
const AudioContextConstructor =
  typeof window !== 'undefined'
    ? window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    : undefined;

/** Lazily created and reused, because browsers cap how many AudioContexts a page may open. */
let audioContext: AudioContext | null = null;

/** Reports whether the user has left completion sounds on; defaults to on when unset. */
export const isNotificationSoundEnabled = (): boolean => {
  if (typeof localStorage === 'undefined') {
    return true;
  }

  return localStorage.getItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY) !== 'false';
};

/** Persists the user's completion-sound preference; call it from settings toggles. */
export const setNotificationSoundEnabled = (enabled: boolean): void => {
  if (typeof localStorage === 'undefined') {
    return;
  }

  localStorage.setItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY, String(enabled));
};

/** Returns the shared AudioContext, creating it on first use. Private to the sound helpers. */
const getAudioContext = (): AudioContext | null => {
  if (!AudioContextConstructor) {
    return null;
  }

  if (!audioContext) {
    audioContext = new AudioContextConstructor();
  }

  return audioContext;
};

/** Schedules one synthesized sine tone on the shared context. Private to `playNotificationSound`. */
const playTone = (
  context: AudioContext,
  frequency: number,
  startsAt: number,
  duration: number,
  peakVolume: number,
): void => {
  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, startsAt);

  // Shape the volume so the synthesized tone starts and stops cleanly.
  gain.gain.setValueAtTime(0.0001, startsAt);
  gain.gain.exponentialRampToValueAtTime(peakVolume, startsAt + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startsAt + duration);

  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(startsAt);
  oscillator.stop(startsAt + duration + 0.02);
};

/**
 * Plays the two-tone notification chime, honouring the user's preference unless `force`
 * is set (settings previews pass `force` so the user can hear the sound while it is off).
 */
export const playNotificationSound = async ({ force = false } = {}): Promise<void> => {
  if (!force && !isNotificationSoundEnabled()) {
    return;
  }

  const context = getAudioContext();
  if (!context) {
    return;
  }

  try {
    if (context.state === 'suspended') {
      await context.resume();
    }

    const now = context.currentTime;
    playTone(context, 740, now, 0.12, 0.075);
    playTone(context, 988, now + 0.11, 0.16, 0.06);
  } catch (error) {
    // Browsers may block audio until the page receives a user gesture.
    console.warn('Unable to play notification sound:', error);
  }
};

/** Plays the chime for a finished assistant turn; named for the chat call site it serves. */
export const playChatCompletionSound = (options = {}): Promise<void> => playNotificationSound(options);

// ---------------------------

//----------------- DOCUMENT TITLE ------------

/** Browser tab title shown when no project or session is selected. Private to the title helpers. */
const DEFAULT_PAGE_TITLE = 'mintcli';

/**
 * Resolves the human-readable label for a session: the persisted `summary` (the custom
 * name the sessions API returns for every provider, Cursor included), else the `name` a
 * Cursor session object may carry locally, else the provider's placeholder. Reads the
 * same fields in the same order as the sidebar row, so the header, document title and
 * sidebar never disagree about a session's name.
 */
export const getSessionTitle = (session: ProjectSession): string => {
  const title = (session.summary as string) || (session.name as string);
  if (session.__provider === 'cursor') {
    return title || 'Untitled Session';
  }

  return title || 'New Session';
};

/**
 * Builds the browser tab title for the current selection: the session title when one is
 * open, otherwise the project name, otherwise the app name.
 */
export const getPageTitle = (
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): string => {
  if (selectedSession) {
    return getSessionTitle(selectedSession);
  }

  const displayName = selectedProject?.displayName?.trim();
  return displayName ? `${displayName} - ${DEFAULT_PAGE_TITLE}` : DEFAULT_PAGE_TITLE;
};

// ---------------------------

//----------------- SLASH COMMANDS ------------

/**
 * Whether a slash command is a provider skill (as opposed to a built-in or a
 * custom `.md` command). Skills are mapped with `type: 'skill'`; the metadata
 * check catches entries that only carry the skill marker there. Used wherever
 * commands are grouped or executed differently by kind.
 */
export const isSkillCommand = (command: SlashCommand): boolean =>
  command.type === 'skill' || command.metadata?.type === 'skill';

// ---------------------------

//----------------- QUICK SETTINGS PANEL ------------

/** DOM id of a quick settings tab button; pairs with `getQuickSettingsTabPanelId` for aria-controls / aria-labelledby. */
export const getQuickSettingsTabId = (tab: QuickSettingsTab): string => `quick-settings-tab-${tab}`;

/** DOM id of the tabpanel a quick settings tab controls; pairs with `getQuickSettingsTabId`. */
export const getQuickSettingsTabPanelId = (tab: QuickSettingsTab): string => `quick-settings-tabpanel-${tab}`;

// ---------------------------

//----------------- TOKEN MONITOR FORMATTING ------------

/**
 * Formats a measured model generation speed in `tok/s` (adapted from Javis603/token-monitor).
 * Returns `null` when duration or output tokens were not reported so callers never show a fake `0 tok/s`.
 */
export const formatTokenSpeed = (tokensPerSec: number | null | undefined): string | null => {
  if (typeof tokensPerSec !== 'number' || !Number.isFinite(tokensPerSec) || tokensPerSec <= 0) {
    return null;
  }
  const formatted =
    tokensPerSec >= 100
      ? Math.round(tokensPerSec).toLocaleString()
      : tokensPerSec.toFixed(1).replace(/\.0$/, '');
  return `${formatted} tok/s`;
};

/** Formats a positive generation duration in milliseconds into a compact human-readable string. */
export const formatMonitorDuration = (durationMs: number | null | undefined): string | null => {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  const seconds = durationMs / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1).replace(/\.0$/, '')}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainSeconds = Math.round(seconds % 60);
  return remainSeconds > 0 ? `${minutes}m ${remainSeconds}s` : `${minutes}m`;
};

const monitorCount = (value: unknown): number => {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
};

/** Returns an all-zero cost breakdown for Token Monitor cost accumulators. */
export const emptyMonitorCost = (): MonitorCostBreakdown => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

/**
 * Prices one disjoint token bucket at API list prices (USD per token). Reasoning is part of output and
 * is not billed twice; `cacheWrite1h` is the subset of cache writes billed at the 1-hour rate. Tokens
 * listed in `billing` are priced at their own tier. Mirrors the server's `monitorTokenUsd`.
 * Returns null without a price so callers can show "未计价" instead of a misleading $0.
 */
export const computeMonitorTokenCost = (
  tokens: Partial<MonitorTokens> | null | undefined,
  price: MonitorModelPrice | null | undefined,
): MonitorCostBreakdown | null => {
  if (!tokens || !price) return null;
  const cost = emptyMonitorCost();
  const add = (bucket: Partial<MonitorTokens>, rates: MonitorTierPrice, sign: 1 | -1) => {
    const writes = monitorCount(bucket.cacheWrite);
    const writes1h = Math.min(writes, monitorCount(bucket.cacheWrite1h));
    cost.input += sign * monitorCount(bucket.input) * rates.input;
    cost.output += sign * monitorCount(bucket.output) * rates.output;
    cost.cacheRead += sign * monitorCount(bucket.cacheRead) * rates.cacheRead;
    cost.cacheWrite += sign * ((writes - writes1h) * rates.cacheWrite + writes1h * rates.cacheWrite1h);
  };
  add(tokens, price, 1);
  for (const [tier, bucket] of Object.entries(tokens.billing ?? {})) {
    const rates = price.tiers?.[tier];
    if (!rates) continue;
    add(bucket, rates, 1);
    add(bucket, price, -1);
  }
  cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
  return cost;
};

/**
 * Sums API-equivalent cost across per-model token rows (session breakdowns or global model rows).
 * Rows without a known price contribute to `unpricedTokens` instead of the total.
 */
export const summarizeMonitorCost = (
  rows: { model: string; tokens: Partial<MonitorTokens> | null | undefined }[],
  pricing: MonitorPricing | null | undefined,
): MonitorCostSummary => {
  const summary: MonitorCostSummary = { cost: emptyMonitorCost(), pricedTokens: 0, unpricedTokens: 0, unpricedModels: [], normalized: false, aliased: false };
  for (const row of rows) {
    const total = monitorCount(row.tokens?.total);
    const price = pricing?.models[row.model] ?? null;
    const cost = computeMonitorTokenCost(row.tokens, price);
    if (!cost) {
      if (total > 0) {
        summary.unpricedTokens += total;
        if (!summary.unpricedModels.includes(row.model)) summary.unpricedModels.push(row.model);
      }
      continue;
    }
    summary.pricedTokens += total;
    if (price?.match === 'normalized') summary.normalized = true;
    if (price?.match === 'alias') summary.aliased = true;
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) summary.cost[key] += cost[key];
  }
  return summary;
};

/**
 * Prices one indexed conversation: per-model rows when available, otherwise its totals under the
 * response-reported model, then the configured model. Used by the history list, inspector and composer.
 */
export const summarizeMonitorSessionCost = (
  session: {
    modelUsage?: MonitorSessionModelUsage[];
    totals?: Partial<MonitorTokens> | null;
    returnedModel?: string | null;
    reportedModels?: string[];
    configuredModel?: string | null;
  },
  pricing: MonitorPricing | null | undefined,
): MonitorCostSummary | null => {
  if (!pricing) return null;
  if (session.modelUsage?.length) return summarizeMonitorCost(session.modelUsage, pricing);
  if (!session.totals) return null;
  const model = session.returnedModel || session.reportedModels?.[0] || session.configuredModel || '__unattributed';
  return summarizeMonitorCost([{ model, tokens: session.totals }], pricing);
};

// Keep the monitor's compact precision while rounding decimal ties consistently.
const [wholeDollars, dollarsWithCents, fractionalDollars] = [0, 2, 3].map(digits => new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits,
}));

/** Format USD amounts for monitor displays, keeping sub-cent usage visible. */
export const formatMonitorUsd = (value: number | null | undefined): string => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '$0.00';
  if (value < 0.01) return '<$0.01';
  const formatter = value < 1 ? fractionalDollars : value < 1000 ? dollarsWithCents : wholeDollars;
  return formatter.format(value);
};

/**
 * Builds the hover text for a monitor cost: the per-category split and, when given, the list price
 * per million tokens and the catalog key it came from. Used by the monitor dialog and the composer card.
 */
export const describeMonitorCost = (cost: MonitorCostBreakdown, price?: MonitorModelPrice | null): string => {
  const lines = [
    `输入 ${formatMonitorUsd(cost.input)} · 输出 ${formatMonitorUsd(cost.output)} · 缓存读 ${formatMonitorUsd(cost.cacheRead)} · 缓存写 ${formatMonitorUsd(cost.cacheWrite)}`,
  ];
  if (price) {
    const perMillion = (value: number) => `$${Number((value * 1e6).toPrecision(4)).toLocaleString('en-US')}`;
    const write = price.cacheWrite1h !== price.cacheWrite
      ? `${perMillion(price.cacheWrite)}（1 小时 ${perMillion(price.cacheWrite1h)}）`
      : perMillion(price.cacheWrite);
    lines.push(`每百万 Token：输入 ${perMillion(price.input)} · 输出 ${perMillion(price.output)} · 缓存读 ${perMillion(price.cacheRead)} · 缓存写 ${write}`);
    if (price.longContextAbove && price.tiers?.long) {
      lines.push(`单次提示词超过 ${price.longContextAbove.toLocaleString('en-US')} Token：输入 ${perMillion(price.tiers.long.input)} · 输出 ${perMillion(price.tiers.long.output)}（已按请求计入）`);
    }
    const how = price.match === 'normalized' ? '（去除强度/渠道后缀匹配）' : price.match === 'alias' ? '（AGY 旧路由 ID，按上游别名对应的 Gemini 4 型号计价）' : '';
    lines.push(`价格来源：${price.matchedKey}${how}`);
  }
  return lines.join('\n');
};

const MONITOR_SUPPLEMENT_LABELS: Record<string, string> = {
  'agy-session': 'AGY 会话内漏记的请求',
  'agy-unlisted': 'AGY 未列出的对话',
  'codex-subagent': 'Codex 子代理',
  'codex-unlisted': 'Codex 旧线程（切换引擎后留下）',
  'claude-subagent': 'Claude 子代理',
  'claude-unlisted': 'Claude 未列出的会话',
  'cursor-unlisted': 'Cursor 未列出的会话',
  'think-translate': '思考翻译',
  'text-generation': '标题、提交说明与侧边对话',
};

/** Label and item count of one supplemental usage source. Used by the usage dialog and the monitor's ledger card. */
export const describeMonitorSupplement = (row: MonitorUsageLedger['supplement'][number]): { label: string; items: string } => ({
  label: MONITOR_SUPPLEMENT_LABELS[row.source] ?? row.source,
  items: `${row.items.toLocaleString('en-US')} ${row.source === 'think-translate' || row.source === 'text-generation' ? '次调用' : '个对话'}`,
});

/** Adds booked sessions and supplemental sources together. Used by the usage dialog and the monitor's ledger card. */
export const sumMonitorLedger = (rows: { tokens: number; usd: number; unpriced: number }[]): { tokens: number; usd: number; unpriced: number } =>
  rows.reduce((sum, row) => ({ tokens: sum.tokens + row.tokens, usd: sum.usd + row.usd, unpriced: sum.unpriced + row.unpriced }), { tokens: 0, usd: 0, unpriced: 0 });

/** Formats a ledger amount, showing "未计价" when none of its tokens has a price. */
export const formatMonitorLedgerUsd = (row: { tokens: number; usd: number; unpriced: number }): string =>
  row.tokens > 0 && row.unpriced >= row.tokens && row.usd <= 0 ? '未计价' : formatMonitorUsd(row.usd);

/** Formats a `[0, 1]` token share ratio as a percentage, preserving `<1%` for non-zero slivers. */
export const formatMonitorSharePercent = (share: number): string => {
  if (!Number.isFinite(share) || share <= 0) return '0%';
  const percent = share * 100;
  if (percent > 0 && percent < 1) return '<1%';
  return `${Math.round(Math.min(100, percent))}%`;
};

// ---------------------------

//----------------- QUOTA DISPLAY ------------

/**
 * Text and fill classes for a remaining-quota percentage (null = not returned by the provider).
 * Shared by QuotaWindow and the collapsed quota pill so both use the same 40% / 20% warning thresholds.
 */
export const quotaTone = (percent: number | null): { text: string; fill: string } => ({
  text: percent === null ? 'text-muted-foreground' : percent < 20 ? 'text-red-600 dark:text-red-400' : percent < 40 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400',
  fill: percent === null ? 'bg-muted-foreground/20' : percent < 20 ? 'bg-red-500' : percent < 40 ? 'bg-amber-500' : 'bg-emerald-500',
});

// ---------------------------

//----------------- ACCOUNT LABELS ------------

/**
 * Short label for an account chip: the name, or an email's local part, falling back to 账号管理.
 * Shared by the mobile header pill and the desktop account switcher so both show the same name.
 */
export function formatCompactAccountLabel(account: { name?: string; email?: string } | null | undefined): string {
  const raw = (account?.name || account?.email || '').trim();
  if (!raw) return '账号管理';
  if (raw.includes('@')) {
    const localPart = raw.split('@')[0]?.trim();
    if (localPart) return localPart;
  }
  return raw;
}

// ---------------------------

//----------------- APP DATA PATHS ------------

/**
 * True when a path points into the server's global chat-attachment store. New uploads live under
 * `/.mintcli/assets/`; transcripts written before the rename still say `/.cloudcli/assets/`, which the
 * server keeps resolving through a symlink. Used by the markdown image, video and download renderers.
 */
export function isAppAssetPath(path: string): boolean {
  return path.includes('/.mintcli/assets/') || path.includes('/.cloudcli/assets/');
}

/**
 * The desktop app's notification bridge. Desktop builds made before the rename expose it as
 * `cloudcliDesktopNotifications`, newer ones as `mintcliDesktopNotifications`; either is accepted.
 */
export function getDesktopNotificationsBridge(): unknown {
  if (typeof window === 'undefined') return null;
  const host = window as unknown as { mintcliDesktopNotifications?: unknown; cloudcliDesktopNotifications?: unknown };
  return host.mintcliDesktopNotifications || host.cloudcliDesktopNotifications || null;
}

// ---------------------------

//----------------- APPLICATION VERSION ------------

/** True when `candidate` is a later major.minor.patch version than `version`. Used for the update and restart notices. */
export function isNewerVersion(candidate: string, version: string): boolean {
  return candidate.localeCompare(version, 'en', { numeric: true }) > 0;
}

/** The release label shown to people: 1.0.2 is v1.02 and 1.0.12 is v1.12. Versions with a minor number stay as they are. */
export function formatAppVersion(version: string): string {
  return version.replace(/^(\d+)\.0\.(\d+)$/, (_, major: string, patch: string) => `${major}.${patch.padStart(2, '0')}`);
}

// ---------------------------

//----------------- PROJECT FILE LISTS ------------

/** Used by file pickers and editor links to flatten matching branches, retaining both forms of the path in tree order. */
export function flattenProjectFiles(nodes: FileTreeNode[]): ProjectFilePath[] {
  const files: ProjectFilePath[] = [];
  function visit(level: FileTreeNode[], parent: string) {
    for (const node of level) {
      const relativePath = parent + node.name;
      if (node.type === 'directory') {
        if (node.children) visit(node.children, relativePath + '/');
      } else {
        files.push({ name: node.name, path: node.path, relativePath });
      }
    }
  }
  visit(nodes, '');
  return files;
}
