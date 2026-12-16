import { useCallback, useEffect, useState } from 'react';
import { api, readApiJson } from '@/shared/api';
import type { AntigravityAccount, AntigravityModel } from '@/shared/types';

export const AUTO_FREE_FREEPRO_ACCOUNT_ID = 'agy:auto-free-freepro';

export type ThinkTranslateQuotaSummary = {
  five_hour_pct: number | null;
  weekly_pct: number | null;
  exhausted: boolean;
  reason?: string | null;
};

export type ThinkTranslateAccount = AntigravityAccount & {
  platform?: 'agy' | 'codex';
  label?: string;
  raw_id?: string;
  subscription_tier?: string;
  translate_quota?: ThinkTranslateQuotaSummary | null;
};

/** Formats cached 5-hour / weekly quota status for translation account pool summaries. */
export function formatThinkTranslateAccountPoolStatus(acc: ThinkTranslateAccount): string {
  const base = formatThinkTranslateAccountLabel(acc);
  const q = acc.translate_quota;
  if (!q) return base;
  const parts: string[] = [];
  if (typeof q.five_hour_pct === 'number') parts.push(`5h ${q.five_hour_pct}%`);
  if (typeof q.weekly_pct === 'number') parts.push(`周 ${q.weekly_pct}%`);
  if (!parts.length) return base;
  const statusTag = q.exhausted ? ' · 已自动跳过' : '';
  return `${base} [${parts.join(' / ')}${statusTag}]`;
}

/** Returns true if an AGY translation account belongs to the Free or FreePro auto-switch pool. */
export function isThinkTranslateFreeOrFreeProAccount(
  acc: Pick<ThinkTranslateAccount, 'id' | 'platform' | 'subscription_tier'>,
): boolean {
  const platform = acc.platform || (acc.id.startsWith('codex:') ? 'codex' : 'agy');
  if (platform !== 'agy') return false;
  const normalized = (acc.subscription_tier ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!normalized) return false;
  if (normalized === 'freepro' || normalized === 'free pro') return true;
  if (/(ultra|paid|plus|enterprise|business|premium|edu pro)/.test(normalized)) return false;
  if (
    normalized === 'free'
    || normalized === 'free tier'
    || normalized === 'standard'
    || normalized === 'standard tier'
    || normalized === 'legacy'
    || normalized === 'legacy tier'
    || normalized === 'edu'
    || normalized === 'starter'
    || normalized === 'none'
    || normalized === 'trial'
    || normalized === 'unsubscribed'
  ) {
    return true;
  }
  return /\b(free|starter|trial|unsubscribed)\b/.test(normalized);
}

export type ThinkTranslateResultMeta = {
  accountId?: string;
  model?: string;
  reportedModel?: string | null;
  fallbackUsed?: boolean;
  fallbackReason?: string | null;
};

/** Used by the plugins tab and AntigravityWorkspace to show readable translation account options. */
export function formatThinkTranslateAccountLabel(acc: ThinkTranslateAccount): string {
  const tier = typeof acc.subscription_tier === 'string' && acc.subscription_tier.trim()
    ? acc.subscription_tier.trim()
    : '';
  if (acc.label && acc.label.trim()) {
    const base = acc.label.trim();
    if (tier && !base.includes(`(${tier})`)) return `${base} (${tier})`;
    return base;
  }
  const platform = acc.platform || (acc.id.startsWith('codex:') ? 'codex' : 'agy');
  const identifier = acc.email || acc.name || acc.raw_id || acc.id.replace(/^(?:agy|codex):/, '');
  return tier ? `${platform}:${identifier} (${tier})` : `${platform}:${identifier}`;
}

export type ThinkTranslateConfig = {
  account_id: string;
  model: string;
  target_lang: string;
  updated_at?: string | null;
};

export type ThinkTranslateConfigResponse = ThinkTranslateConfig & {
  accounts: ThinkTranslateAccount[];
  models: AntigravityModel[];
};

type ConfigChangedPayload = {
  config: ThinkTranslateConfig;
  models?: AntigravityModel[];
};

const CONFIG_CHANGED_EVENT = 'mintcli:think-translate-config-changed';
const translationCache = new Map<string, string>();
const translationMetaCache = new Map<string, ThinkTranslateResultMeta>();
const inFlightTranslations = new Map<string, Promise<string>>();
const MAX_CLIENT_CACHE = 200;

let latestConfigSnapshot: ThinkTranslateConfig = {
  account_id: '',
  model: '',
  target_lang: 'zh-CN',
  updated_at: null,
};

function cacheKeyFor(text: string): string {
  return `${latestConfigSnapshot.account_id}|${latestConfigSnapshot.model}|${latestConfigSnapshot.target_lang}|${text}`;
}

export function clearClientTranslationCache(): void {
  translationCache.clear();
  translationMetaCache.clear();
}

/** Used by ThinkingTranslateBlock to read already-cached translations synchronously on mount. */
export function getCachedThinkingTranslation(text: string): string | null {
  const cleaned = text.trim();
  if (!cleaned) return null;
  return translationCache.get(cacheKeyFor(cleaned)) ?? null;
}

/** Used by ThinkingTranslateBlock to display automatic quota-failover provenance on translated blocks. */
export function getCachedThinkingTranslationMeta(text: string): ThinkTranslateResultMeta | null {
  const cleaned = text.trim();
  if (!cleaned) return null;
  return translationMetaCache.get(cacheKeyFor(cleaned)) ?? null;
}

const NON_PROSE_PATTERNS: RegExp[] = [
  /```[\s\S]*?(?:```|$)/g, // fenced code (an unterminated fence runs to the end)
  /`[^`\n]*`/g, // inline code
  /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, // URLs
  /\S*[\\/]\S*/g, // paths
  /\S*[_=<>{}()[\]#$@]\S*/g, // identifiers, flags, expressions
  /\S+\.[a-z0-9]{1,5}\b/gi, // file names
];

/**
 * Heuristic used only by auto-translate: true when the text contains English
 * prose. Proper nouns and technical tokens alone (Claude Code, React, a file
 * name, `code`) are kept as-is by the translator, so text that is Chinese
 * apart from those is left alone and does not spend quota. Manual button
 * clicks bypass this.
 *
 * Prose is a run of at least three Latin words of which at least two are
 * lower-case: proper nouns are capitalised, sentences are not.
 */
export function shouldAutoTranslateThinking(text: string): boolean {
  let prose = text.trim();
  if (prose.length < 4) return false;
  for (const pattern of NON_PROSE_PATTERNS) prose = prose.replace(pattern, ' ');
  const runs = prose.match(/[A-Za-z][A-Za-z'’-]*(?:[ \t]*[,;:]?[ \t]+[A-Za-z][A-Za-z'’-]*){2,}/g) || [];
  return runs.some((run) => {
    const words = run.split(/[^A-Za-z'’-]+/).filter(Boolean);
    return words.filter((word) => /^[a-z]/.test(word)).length >= 2;
  });
}

export async function translateThinkingText(text: string): Promise<string> {
  const cleaned = text.trim();
  if (!cleaned) return '';

  const key = cacheKeyFor(cleaned);
  const cached = translationCache.get(key);
  if (cached !== undefined) return cached;

  const existing = inFlightTranslations.get(key);
  if (existing) return existing;

  const promise = (async () => {
    const res = await api.antigravity.translateThinking({ text: cleaned });
    const data = await readApiJson<{
      ok?: boolean;
      translated?: string;
      account_id?: string;
      model?: string;
      reported_model?: string | null;
      fallback_used?: boolean;
      fallback_reason?: string | null;
      detail?: string;
      error?: string;
    }>(res);
    if (!res.ok || !data?.translated) {
      throw new Error(data?.detail || data?.error || '思考翻译失败，请检查所选账号和模型');
    }
    if (translationCache.size >= MAX_CLIENT_CACHE) {
      const oldestKey = translationCache.keys().next().value;
      if (oldestKey !== undefined) {
        translationCache.delete(oldestKey);
        translationMetaCache.delete(oldestKey);
      }
    }
    translationCache.set(key, data.translated);
    translationMetaCache.set(key, {
      accountId: data.account_id,
      model: data.model,
      reportedModel: data.reported_model ?? null,
      fallbackUsed: Boolean(data.fallback_used),
      fallbackReason: data.fallback_reason ?? null,
    });
    return data.translated;
  })();

  inFlightTranslations.set(key, promise);
  try {
    return await promise;
  } finally {
    inFlightTranslations.delete(key);
  }
}

export function useThinkTranslateConfig(enabled = true, eagerCatalog = false) {
  const [config, setConfig] = useState<ThinkTranslateConfig>(latestConfigSnapshot);
  const [accounts, setAccounts] = useState<ThinkTranslateAccount[]>([]);
  const [models, setModels] = useState<AntigravityModel[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (opts?: { lite?: boolean }) => {
    const isLite = Boolean(opts?.lite);
    if (!isLite) setLoading(true);
    try {
      const res = await api.antigravity.thinkTranslateConfig(isLite ? { lite: true } : undefined);
      if (!res.ok) return;
      const data = await readApiJson<ThinkTranslateConfigResponse>(res);
      const nextCfg: ThinkTranslateConfig = {
        account_id: data.account_id || '',
        model: data.model || '',
        target_lang: data.target_lang || 'zh-CN',
        updated_at: data.updated_at ?? null,
      };
      latestConfigSnapshot = nextCfg;
      setConfig(nextCfg);
      if (!isLite) {
        setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
        setModels(Array.isArray(data.models) ? data.models : []);
      }
      setError(null);
    } catch {
      // Non-fatal while bridge starts up.
    } finally {
      if (!isLite) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh({ lite: !eagerCatalog });
  }, [eagerCatalog, enabled, refresh]);

  useEffect(() => {
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<ConfigChangedPayload>).detail;
      if (detail?.config) {
        latestConfigSnapshot = detail.config;
        setConfig(detail.config);
      }
      if (Array.isArray(detail?.models)) {
        setModels(detail.models);
      }
    };
    window.addEventListener(CONFIG_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CONFIG_CHANGED_EVENT, onChanged);
  }, []);

  const saveConfig = useCallback(
    async (patch: Partial<Pick<ThinkTranslateConfig, 'account_id' | 'model' | 'target_lang'>>) => {
      setSaving(true);
      setMessage(null);
      setError(null);
      try {
        const res = await api.antigravity.saveThinkTranslateConfig(patch);
        const data = await readApiJson<ThinkTranslateConfig & { ok?: boolean; detail?: string; models?: AntigravityModel[] }>(res);
        if (!res.ok) {
          throw new Error(data?.detail || '保存翻译配置失败');
        }
        const nextCfg: ThinkTranslateConfig = {
          account_id: data.account_id || '',
          model: data.model || '',
          target_lang: data.target_lang || 'zh-CN',
          updated_at: data.updated_at ?? null,
        };
        const nextModels = Array.isArray(data.models) ? data.models : undefined;
        latestConfigSnapshot = nextCfg;
        clearClientTranslationCache();
        setConfig(nextCfg);
        if (nextModels !== undefined) {
          setModels(nextModels);
        }
        setMessage(
          nextCfg.account_id === AUTO_FREE_FREEPRO_ACCOUNT_ID
            ? '已保存，后续翻译将在免费与 FreePro 账号间自动切换'
            : '已保存，后续翻译将一直使用所选账号和模型',
        );
        window.dispatchEvent(new CustomEvent<ConfigChangedPayload>(CONFIG_CHANGED_EVENT, {
          detail: { config: nextCfg, models: nextModels },
        }));
      } catch (err) {
        setError(err instanceof Error ? err.message : '保存翻译配置失败');
      } finally {
        setSaving(false);
      }
    },
    [],
  );

  return {
    config,
    accounts,
    models,
    loading,
    saving,
    message,
    error,
    refresh,
    saveConfig,
  };
}
