export type DetectedUsageLimit = {
  isUsageLimit: boolean;
  resetAt: Date | null;
};

const USAGE_LIMIT_PATTERNS = [
  /claude ai usage limit reached/i,
  /claude usage limit reached/i,
  /usage limit reached/i,
  /usage_limit_reached/i,
  /hit your (?:usage |rate |message |plan |5-?hour |weekly )?limit/i,
  /rate[- ]?limit(?:ed| exceeded| reached)?/i,
  /rate_limit_exceeded/i,
  /quota[- ]?(?:exceeded|exhausted|depleted|reached|limit)/i,
  /insufficient_quota/i,
  /resource_exhausted/i,
  /out of extra usage/i,
  /too many requests/i,
  /http\s*429\b|\bstatus(?:code)?["':\s]+429\b/i,
  /limit will reset at/i,
  /limit resets?\b/i,
  /overage_disabled_by_user/i,
  /基础配额已用尽/i,
  /(?:5\s*小时|5h|周|每周|每日|模型)?(?:额度|配额)(?:已用完|已用尽|已耗尽|已达上限|为\s*0)/i,
  /达到(?:使用|速率)?上限|触发限流/i,
];

export function detectUsageLimitError(rawText: string, nowMs = Date.now()): DetectedUsageLimit {
  if (!rawText || typeof rawText !== 'string') {
    return { isUsageLimit: false, resetAt: null };
  }
  const isUsageLimit = USAGE_LIMIT_PATTERNS.some((pattern) => pattern.test(rawText));
  if (!isUsageLimit) {
    return { isUsageLimit: false, resetAt: null };
  }

  const pipeMatch = rawText.match(/Claude AI usage limit reached\|(\d{10,13})/i);
  if (pipeMatch) {
    let ts = Number.parseInt(pipeMatch[1], 10);
    if (Number.isFinite(ts)) {
      if (ts < 1e12) ts *= 1000;
      return { isUsageLimit: true, resetAt: new Date(ts) };
    }
  }

  const isoMatch = rawText.match(
    /(?:reset(?:s|ting)?(?:\s+at)?|try again(?:\s+at|\s+after)?|available(?:\s+at)?|until|重置时间|刷新时间|恢复时间)[:：\s]*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i,
  );
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed)) {
      return { isUsageLimit: true, resetAt: new Date(parsed) };
    }
  }

  const relMatch = rawText.match(
    /(?:try again in|resets? in|retry (?:in|after)|wait|冷却|后重置|后再试)\s*(?:about\s+)?(?:(\d+)\s*(?:d|days?|天)\s*)?(?:(\d+)\s*(?:h|hr|hrs|hours?|小时)\s*)?(?:(\d+)\s*(?:m|min|mins|minutes?|分钟)\s*)?(?:(\d+)\s*(?:s|sec|secs|seconds?|秒))?/i,
  );
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3] || relMatch[4])) {
    const days = Number(relMatch[1] || 0);
    const hours = Number(relMatch[2] || 0);
    const mins = Number(relMatch[3] || 0);
    const secs = Number(relMatch[4] || 0);
    const deltaMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
    if (deltaMs > 0) {
      return { isUsageLimit: true, resetAt: new Date(nowMs + deltaMs) };
    }
  }

  const zhRelMatch = rawText.match(
    /(?:约\s*)?(?:(\d+)\s*天\s*)?(?:(\d+)\s*(?:小时|h)\s*)?(?:(\d+)\s*(?:分钟|分|m)\s*)?(?:(\d+)\s*(?:秒|s)\s*)?后(?:重置|刷新|恢复|再试)/i,
  );
  if (zhRelMatch && (zhRelMatch[1] || zhRelMatch[2] || zhRelMatch[3] || zhRelMatch[4])) {
    const days = Number(zhRelMatch[1] || 0);
    const hours = Number(zhRelMatch[2] || 0);
    const mins = Number(zhRelMatch[3] || 0);
    const secs = Number(zhRelMatch[4] || 0);
    const deltaMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
    if (deltaMs > 0) {
      return { isUsageLimit: true, resetAt: new Date(nowMs + deltaMs) };
    }
  }

  return { isUsageLimit: true, resetAt: null };
}

export function formatCountdownUntil(targetMs: number, nowMs = Date.now()): string {
  const diff = targetMs - nowMs;
  if (diff <= 0) return '即将重置';
  const totalSec = Math.ceil(diff / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.ceil(diff / 60_000);
  if (totalMin < 60) return `${totalMin} 分钟`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours < 24) return mins ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}
