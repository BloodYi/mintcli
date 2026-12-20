type NativeUsageGroup = {
  model: string;
  description?: string;
  summary?: string;
  included?: boolean;
  payg?: boolean;
};

type NativeQuota = {
  timestamp: number;
  subscription_tier?: string | null;
  quota_mode?: string;
  dashboard_url?: string | null;
  quotas?: { model: string; type: string; type_name?: string; label?: string; percentage?: number; resets_at?: string }[];
  usage_groups?: NativeUsageGroup[];
};

export type AntigravityQuotaWindow = {
  model: string;
  type: string;
  bucket: string;
  remainingPercent: number | null;
  resetsAt: number | null;
  note?: string;
  description?: string;
  included?: boolean;
  payg?: boolean;
};

export type AntigravityQuotaSnapshot = {
  status: 'available' | 'managed' | 'unavailable';
  quotaMode?: 'managed';
  planType?: string;
  reason?: string;
  source?: string;
  dashboardUrl?: string;
  checkedAt: number;
  windows: AntigravityQuotaWindow[];
};

const GEMINI_ADMIN_CONSOLE_URL = 'https://gemini.admin.google.com';

/** Used by connections.routes to preserve native agy model groups and account-specific windows. */
export function antigravityQuotaSnapshot(quota: NativeQuota): AntigravityQuotaSnapshot {
  const planType = typeof quota.subscription_tier === 'string' && quota.subscription_tier.trim()
    ? quota.subscription_tier.trim()
    : undefined;
  const windows = (quota.quotas || []).map(item => ({
    model: item.model,
    type: item.type,
    bucket: item.type_name || item.label || item.type,
    remainingPercent: typeof item.percentage === 'number' && Number.isFinite(item.percentage) ? item.percentage : null,
    resetsAt: item.resets_at ? Date.parse(item.resets_at) / 1000 || null : null,
  }));

  if (windows.length) {
    return {
      status: 'available',
      ...(planType ? { planType } : {}),
      source: 'agy 原生用量',
      checkedAt: quota.timestamp * 1000,
      windows,
    };
  }

  const usageGroups = (quota.usage_groups || []).filter(
    item => item && typeof item.model === 'string' && item.model.trim() && (item.summary || item.description),
  );
  if (usageGroups.length || quota.quota_mode === 'managed') {
    const managedWindows = usageGroups.map(group => ({
      model: group.model.trim(),
      type: 'managed',
      bucket: group.included === false
        ? '未包含在基础配额'
        : group.payg && !group.included
          ? '按量计费'
          : '企业/团队共享配额',
      note: (group.summary || group.description || '').trim(),
      ...(group.description ? { description: group.description.trim() } : {}),
      ...(typeof group.included === 'boolean' ? { included: group.included } : {}),
      ...(typeof group.payg === 'boolean' ? { payg: group.payg } : {}),
      remainingPercent: null,
      resetsAt: null,
    }));
    return {
      status: 'managed',
      quotaMode: 'managed',
      ...(planType ? { planType } : {}),
      reason: '企业/团队共享配额由管理员统一管理，官方不提供个人 5 小时/每周百分比窗口。',
      source: 'agy 原生用量',
      dashboardUrl: quota.dashboard_url || GEMINI_ADMIN_CONSOLE_URL,
      checkedAt: quota.timestamp * 1000,
      windows: managedWindows,
    };
  }

  return {
    status: 'unavailable',
    ...(planType ? { planType } : {}),
    reason: 'agy 未返回额度',
    checkedAt: quota.timestamp * 1000,
    windows: [],
  };
}
