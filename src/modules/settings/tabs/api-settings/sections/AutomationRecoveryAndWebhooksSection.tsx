import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Webhook,
  X,
} from 'lucide-react';

import { api } from '@/shared/api';
import { copyTextToClipboard } from '@/shared/utils';

type RestartContinuationConfig = {
  enabled: boolean;
  maxResumesInWindow: number;
  windowMinutes: number;
  maxInterruptedAgeMinutes: number;
};

type InterruptedRunRecord = {
  sessionId: string;
  provider: string;
  lastCommandPreview: string;
  status: string;
  autoResumeCount: number;
  reason: string | null;
  updatedAt: string;
};

type BackgroundCompactionConfig = {
  enabled: boolean;
  thresholdPercent: number;
  minTokens: number;
  cooldownMinutes: number;
};

type WebhookRecord = {
  id: string;
  name: string;
  projectId: string;
  projectPath: string;
  provider: string;
  useWorktree: boolean;
  promptTemplate: string;
  signatureHeader: string;
  secret: string;
  enabled: boolean;
  filters?: Array<{ path: string; operator: string; value?: string }>;
  createdAt: string;
};

type WebhookDeliveryRecord = {
  id: string;
  webhookId: string;
  status: string;
  sessionId: string | null;
  summary?: string;
  reason?: string | null;
  createdAt: string;
};

type ProjectOption = {
  projectId: string;
  displayName?: string;
  name?: string;
  path?: string;
};

export default function AutomationRecoveryAndWebhooksSection() {
  const [restartCfg, setRestartCfg] = useState<RestartContinuationConfig>({
    enabled: true,
    maxResumesInWindow: 3,
    windowMinutes: 5,
    maxInterruptedAgeMinutes: 30,
  });
  const [interruptedRuns, setInterruptedRuns] = useState<InterruptedRunRecord[]>([]);
  const [savingRestart, setSavingRestart] = useState(false);
  const [restartMsg, setRestartMsg] = useState<string | null>(null);

  const [bgCfg, setBgCfg] = useState<BackgroundCompactionConfig>({
    enabled: true,
    thresholdPercent: 65,
    minTokens: 60_000,
    cooldownMinutes: 10,
  });
  const [savingBg, setSavingBg] = useState(false);
  const [bgMsg, setBgMsg] = useState<string | null>(null);

  const [webhooks, setWebhooks] = useState<WebhookRecord[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryRecord[]>([]);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [showNewForm, setShowNewForm] = useState(false);
  const [creatingWebhook, setCreatingWebhook] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [webhookMsg, setWebhookMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [newName, setNewName] = useState('');
  const [newProjectId, setNewProjectId] = useState('');
  const [newProvider, setNewProvider] = useState('claude');
  const [newUseWorktree, setNewUseWorktree] = useState(true);
  const [newSignatureHeader, setNewSignatureHeader] = useState('x-hub-signature-256');
  const [newFilterPath, setNewFilterPath] = useState('');
  const [newFilterOp, setNewFilterOp] = useState<'equals' | 'contains' | 'exists'>('equals');
  const [newFilterValue, setNewFilterValue] = useState('');
  const [newPromptTemplate, setNewPromptTemplate] = useState(
    '收到外部 Webhook 事件：{{event}} / {{payload.action}}。\n请分析以下载荷并在必要时修复提交：\n{{payload_json}}',
  );

  const loadAll = useCallback(async () => {
    try {
      const [rcRes, histRes, bgRes, whRes, projRes] = await Promise.all([
        api.scheduledMessages.getRestartContinuationConfig(),
        api.scheduledMessages.restartContinuationHistory(),
        api.scheduledMessages.getBackgroundCompactionConfig(),
        api.webhooks.list(),
        api.projects(),
      ]);

      if (rcRes.ok) {
        const json = (await rcRes.json()) as { data?: Partial<RestartContinuationConfig> };
        if (json.data) setRestartCfg((prev) => ({ ...prev, ...json.data }));
      }
      if (histRes.ok) {
        const json = (await histRes.json()) as { data?: { records?: InterruptedRunRecord[] } };
        if (Array.isArray(json.data?.records)) setInterruptedRuns(json.data.records);
      }
      if (bgRes.ok) {
        const json = (await bgRes.json()) as { data?: Partial<BackgroundCompactionConfig> };
        if (json.data) setBgCfg((prev) => ({ ...prev, ...json.data }));
      }
      if (whRes.ok) {
        const json = (await whRes.json()) as {
          data?: { webhooks?: WebhookRecord[]; deliveries?: WebhookDeliveryRecord[] };
        };
        if (Array.isArray(json.data?.webhooks)) setWebhooks(json.data.webhooks);
        if (Array.isArray(json.data?.deliveries)) setDeliveries(json.data.deliveries);
      }
      if (projRes.ok) {
        const raw = (await projRes.json()) as ProjectOption[] | { projects?: ProjectOption[] };
        const list = Array.isArray(raw) ? raw : Array.isArray(raw.projects) ? raw.projects : [];
        setProjects(list);
        if (list.length > 0 && !newProjectId) {
          setNewProjectId(list[0].projectId);
        }
      }
    } catch {
      // Ignore during offline tests.
    }
  }, [newProjectId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveRestart = async () => {
    setSavingRestart(true);
    setRestartMsg(null);
    try {
      const res = await api.scheduledMessages.updateRestartContinuationConfig(restartCfg);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setRestartMsg('重启自动续跑配置已保存');
    } catch (err) {
      setRestartMsg(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingRestart(false);
    }
  };

  const handleResumeSession = async (sessionId: string) => {
    const res = await api.scheduledMessages.resumeInterruptedSession(sessionId);
    if (res.ok) {
      void loadAll();
    }
  };

  const handleDismissSession = async (sessionId: string) => {
    const res = await api.scheduledMessages.dismissInterruptedSession(sessionId);
    if (res.ok) {
      void loadAll();
    }
  };

  const handleSaveBgCompaction = async () => {
    setSavingBg(true);
    setBgMsg(null);
    try {
      const res = await api.scheduledMessages.updateBackgroundCompactionConfig(bgCfg);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setBgMsg('后台预压缩策略已保存');
    } catch (err) {
      setBgMsg(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingBg(false);
    }
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !newProjectId || !newPromptTemplate.trim()) return;
    setCreatingWebhook(true);
    setWebhookMsg(null);
    try {
      const selectedProject = projects.find((p) => p.projectId === newProjectId);
      const filters = newFilterPath.trim()
        ? [{ path: newFilterPath.trim(), operator: newFilterOp, value: newFilterValue.trim() || undefined }]
        : [];
      const res = await api.webhooks.create({
        name: newName.trim(),
        projectId: newProjectId,
        projectPath: selectedProject?.path,
        provider: newProvider,
        useWorktree: newUseWorktree,
        signatureHeader: newSignatureHeader.trim() || 'x-hub-signature-256',
        filters,
        promptTemplate: newPromptTemplate.trim(),
        enabled: true,
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as { error?: { message?: string } | string } | null;
        const detail = typeof errJson?.error === 'string' ? errJson.error : errJson?.error?.message;
        throw new Error(detail || `HTTP ${res.status}`);
      }
      setNewName('');
      setNewFilterPath('');
      setNewFilterValue('');
      setShowNewForm(false);
      setWebhookMsg({ kind: 'ok', text: '入站 Webhook 已创建' });
      void loadAll();
    } catch (err) {
      setWebhookMsg({ kind: 'err', text: err instanceof Error ? err.message : '创建失败' });
    } finally {
      setCreatingWebhook(false);
    }
  };

  const handleToggleWebhook = async (wh: WebhookRecord) => {
    const res = await api.webhooks.update(wh.id, { enabled: !wh.enabled });
    if (res.ok) void loadAll();
  };

  const handleDeleteWebhook = async (id: string) => {
    const res = await api.webhooks.remove(id);
    if (res.ok) void loadAll();
  };

  const handleTestWebhook = async (id: string) => {
    setTestingId(id);
    setWebhookMsg(null);
    try {
      const res = await api.webhooks.test(id);
      const json = (await res.json().catch(() => null)) as {
        data?: { delivery?: WebhookDeliveryRecord };
      } | null;
      const status = json?.data?.delivery?.status ?? (res.ok ? 'triggered' : 'error');
      const detail = json?.data?.delivery?.summary || json?.data?.delivery?.reason;
      setWebhookMsg({
        kind: res.ok ? 'ok' : 'err',
        text: `测试投递完成：${status}${detail ? `（${detail}）` : ''}`,
      });
      void loadAll();
    } finally {
      setTestingId(null);
    }
  };

  const copyValue = async (key: string, value: string) => {
    const ok = await copyTextToClipboard(value);
    if (!ok) return;
    setCopiedId(key);
    window.setTimeout(() => setCopiedId((prev) => (prev === key ? null : prev)), 2000);
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3122';

  return (
    <div className="space-y-6">
      {/* 1. Restart Continuation */}
      <section className="space-y-4 rounded-xl border border-border bg-card/50 p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <RotateCcw className="h-4 w-4 text-sky-500" />
              服务重启后自动续跑中断会话（Restart Continuation）
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              服务升级或重启后自动识别被中断的活跃 Agent 会话，跳过已归档/静默/等待审批或凭据的会话，并发送带状态自检提示的续跑指令。
            </p>
          </div>
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium">
            <input
              type="checkbox"
              checked={restartCfg.enabled}
              onChange={(e) => setRestartCfg((prev) => ({ ...prev, enabled: e.target.checked }))}
              className="h-4 w-4 rounded border-border accent-primary"
            />
            <span>重启自动续跑</span>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">窗口内最多续跑次数</span>
            <input
              type="number"
              min={1}
              max={10}
              value={restartCfg.maxResumesInWindow}
              onChange={(e) =>
                setRestartCfg((prev) => ({ ...prev, maxResumesInWindow: Number(e.target.value) || 3 }))
              }
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
            />
          </label>
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">防循环窗口（分钟）</span>
            <input
              type="number"
              min={1}
              max={60}
              value={restartCfg.windowMinutes}
              onChange={(e) =>
                setRestartCfg((prev) => ({ ...prev, windowMinutes: Number(e.target.value) || 5 }))
              }
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
            />
          </label>
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">最大可恢复中断时长（分钟）</span>
            <input
              type="number"
              min={1}
              max={180}
              value={restartCfg.maxInterruptedAgeMinutes}
              onChange={(e) =>
                setRestartCfg((prev) => ({ ...prev, maxInterruptedAgeMinutes: Number(e.target.value) || 30 }))
              }
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={savingRestart}
            onClick={() => void handleSaveRestart()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {savingRestart ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            保存续跑策略
          </button>
          {restartMsg && <span className="text-xs text-muted-foreground">{restartMsg}</span>}
        </div>

        {interruptedRuns.length > 0 && (
          <div className="space-y-1.5 rounded-lg border border-border/70 bg-background/70 p-2.5">
            <div className="text-[11px] font-medium text-muted-foreground">最近运行中断 / 恢复记录</div>
            {interruptedRuns.slice(0, 6).map((item) => (
              <div
                key={item.sessionId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-[11px] text-foreground">{item.sessionId.slice(0, 14)}</span>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase">{item.provider}</span>
                    <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-600 dark:text-sky-300">
                      {item.status}
                    </span>
                  </div>
                  {item.reason && <p className="truncate text-[11px] text-muted-foreground">{item.reason}</p>}
                </div>
                {(item.status === 'interrupted' || item.status === 'skipped') && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void handleResumeSession(item.sessionId)}
                      className="rounded border border-primary/40 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/20"
                    >
                      立即续跑
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDismissSession(item.sessionId)}
                      className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted"
                    >
                      忽略
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 2. Background Pre-Compaction */}
      <section className="space-y-4 rounded-xl border border-border bg-card/50 p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Sparkles className="h-4 w-4 text-emerald-500" />
              65% 上下文后台无感预压缩（Background Compaction）
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              对话达到设定水位时提前在后台异步生成高质量工程摘要，触顶时在输入框旁一键瞬切应用，避免卡住干等压缩。
            </p>
          </div>
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium">
            <input
              type="checkbox"
              checked={bgCfg.enabled}
              onChange={(e) => setBgCfg((prev) => ({ ...prev, enabled: e.target.checked }))}
              className="h-4 w-4 rounded border-border accent-primary"
            />
            <span>启用后台预压缩</span>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">触发上下文占比 (%)</span>
            <input
              type="number"
              min={40}
              max={95}
              value={bgCfg.thresholdPercent}
              onChange={(e) => setBgCfg((prev) => ({ ...prev, thresholdPercent: Number(e.target.value) || 65 }))}
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
            />
          </label>
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">最低 Token 数</span>
            <input
              type="number"
              min={10_000}
              max={500_000}
              step={10_000}
              value={bgCfg.minTokens}
              onChange={(e) => setBgCfg((prev) => ({ ...prev, minTokens: Number(e.target.value) || 60_000 }))}
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
            />
          </label>
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">冷却间隔（分钟）</span>
            <input
              type="number"
              min={1}
              max={120}
              value={bgCfg.cooldownMinutes}
              onChange={(e) => setBgCfg((prev) => ({ ...prev, cooldownMinutes: Number(e.target.value) || 10 }))}
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={savingBg}
            onClick={() => void handleSaveBgCompaction()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {savingBg ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            保存预压缩策略
          </button>
          {bgMsg && <span className="text-xs text-muted-foreground">{bgMsg}</span>}
        </div>
      </section>

      {/* 3. Inbound Event-Driven Webhooks */}
      <section className="space-y-4 rounded-xl border border-border bg-card/50 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Webhook className="h-4 w-4 text-violet-500" />
              入站 Webhook 事件触发任务（Event-Driven Tasks）
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              将 GitHub CI 失败、Sentry 告警或自定义系统事件通过 HMAC 签名 Webhook 推送至 mintcli，自动开启 Worktree 会话排查处理。
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void loadAll()}
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新
            </button>
            <button
              type="button"
              onClick={() => setShowNewForm((prev) => !prev)}
              className="inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              {showNewForm ? <X className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
              {showNewForm ? '取消' : '新建 Webhook'}
            </button>
          </div>
        </div>

        {webhookMsg && (
          <div
            className={`rounded-lg border px-3 py-2 text-xs ${
              webhookMsg.kind === 'ok'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'border-destructive/40 bg-destructive/10 text-destructive'
            }`}
          >
            {webhookMsg.text}
          </div>
        )}

        {showNewForm && (
          <form onSubmit={(e) => void handleCreateWebhook(e)} className="space-y-3 rounded-xl border border-border bg-background p-3.5 text-xs">
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block space-y-1">
                <span className="font-medium text-foreground">名称</span>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="例如：GitHub CI 失败自动排查"
                  className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
                />
              </label>
              <label className="block space-y-1">
                <span className="font-medium text-foreground">目标项目</span>
                <select
                  value={newProjectId}
                  onChange={(e) => setNewProjectId(e.target.value)}
                  className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
                >
                  {projects.map((p) => (
                    <option key={p.projectId} value={p.projectId}>
                      {p.displayName || p.name || p.projectId}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="font-medium text-foreground">执行引擎</span>
                <select
                  value={newProvider}
                  onChange={(e) => setNewProvider(e.target.value)}
                  className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
                >
                  <option value="claude">Claude Code</option>
                  <option value="codex">Codex</option>
                  <option value="cursor">Cursor</option>
                  <option value="opencode">OpenCode</option>
                  <option value="antigravity">Antigravity</option>
                </select>
              </label>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block space-y-1">
                <span className="font-medium text-foreground">HMAC 签名请求头</span>
                <input
                  type="text"
                  value={newSignatureHeader}
                  onChange={(e) => setNewSignatureHeader(e.target.value)}
                  className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
              <label className="block space-y-1">
                <span className="font-medium text-foreground">过滤字段路径（可选）</span>
                <input
                  type="text"
                  value={newFilterPath}
                  onChange={(e) => setNewFilterPath(e.target.value)}
                  placeholder="例如：action 或 workflow_run.conclusion"
                  className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                <label className="block space-y-1">
                  <span className="font-medium text-foreground">匹配条件</span>
                  <select
                    value={newFilterOp}
                    onChange={(e) => setNewFilterOp(e.target.value as 'equals' | 'contains' | 'exists')}
                    className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-xs"
                  >
                    <option value="equals">等于</option>
                    <option value="contains">包含</option>
                    <option value="exists">存在</option>
                  </select>
                </label>
                <label className="block space-y-1">
                  <span className="font-medium text-foreground">期望值</span>
                  <input
                    type="text"
                    value={newFilterValue}
                    onChange={(e) => setNewFilterValue(e.target.value)}
                    placeholder="failure"
                    className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-xs"
                  />
                </label>
              </div>
            </div>

            <label className="block space-y-1">
              <span className="font-medium text-foreground">Prompt 模板（支持 {'{{payload.xxx}}'}、{'{{event}}'} 与 {'{{payload_json}}'}）</span>
              <textarea
                rows={3}
                required
                value={newPromptTemplate}
                onChange={(e) => setNewPromptTemplate(e.target.value)}
                className="w-full rounded-lg border border-border bg-background p-2 font-mono text-xs"
              />
            </label>

            <div className="flex items-center justify-between">
              <label className="inline-flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={newUseWorktree}
                  onChange={(e) => setNewUseWorktree(e.target.checked)}
                  className="h-4 w-4 rounded border-border accent-primary"
                />
                <span>触发时自动创建隔离 Git Worktree</span>
              </label>
              <button
                type="submit"
                disabled={creatingWebhook || !newName.trim() || !newProjectId}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {creatingWebhook ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                创建 Webhook
              </button>
            </div>
          </form>
        )}

        {webhooks.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
            尚未配置入站 Webhook。点击右上角「新建 Webhook」即可生成带签名的专属触发地址。
          </div>
        ) : (
          <div className="space-y-2">
            {webhooks.map((wh) => {
              const ingestUrl = `${origin}/api/webhooks/ingest/${wh.id}`;
              return (
                <div key={wh.id} className="space-y-2 rounded-lg border border-border bg-background p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-foreground">{wh.name}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase">{wh.provider}</span>
                      {wh.useWorktree && (
                        <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-600 dark:text-indigo-300">
                          Worktree
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground">
                        <input
                          type="checkbox"
                          checked={wh.enabled}
                          onChange={() => void handleToggleWebhook(wh)}
                          className="h-3.5 w-3.5 rounded accent-primary"
                        />
                        <span>{wh.enabled ? '启用' : '停用'}</span>
                      </label>
                      <button
                        type="button"
                        disabled={testingId === wh.id}
                        onClick={() => void handleTestWebhook(wh.id)}
                        className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[11px] text-foreground hover:bg-accent disabled:opacity-40"
                      >
                        {testingId === wh.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
                        测试触发
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteWebhook(wh.id)}
                        className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        title="删除 Webhook"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="grid gap-1.5 sm:grid-cols-2">
                    <div className="flex items-center gap-1 rounded border border-border/60 bg-muted/30 px-2 py-1">
                      <span className="shrink-0 text-[10px] text-muted-foreground">URL:</span>
                      <code className="min-w-0 flex-1 truncate font-mono text-[11px]">{ingestUrl}</code>
                      <button
                        type="button"
                        onClick={() => void copyValue(`url:${wh.id}`, ingestUrl)}
                        className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
                        title="复制 Webhook URL"
                      >
                        {copiedId === `url:${wh.id}` ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                      </button>
                    </div>
                    <div className="flex items-center gap-1 rounded border border-border/60 bg-muted/30 px-2 py-1">
                      <span className="shrink-0 text-[10px] text-muted-foreground">Secret ({wh.signatureHeader}):</span>
                      <code className="min-w-0 flex-1 truncate font-mono text-[11px]">{wh.secret.slice(0, 10)}••••</code>
                      <button
                        type="button"
                        onClick={() => void copyValue(`sec:${wh.id}`, wh.secret)}
                        className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
                        title="复制 HMAC Secret"
                      >
                        {copiedId === `sec:${wh.id}` ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {deliveries.length > 0 && (
          <div className="space-y-1 rounded-lg border border-border/70 bg-background/70 p-2.5 text-[11px]">
            <div className="font-medium text-muted-foreground">最近投递日志</div>
            {deliveries.slice(0, 5).map((d) => (
              <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-1 first:border-t-0 first:pt-0">
                <div className="flex items-center gap-2">
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono uppercase">{d.status}</span>
                  <span className="text-muted-foreground">{d.summary || d.reason || d.sessionId || 'OK'}</span>
                </div>
                <span className="font-mono text-[10px] text-muted-foreground">
                  {new Date(d.createdAt).toLocaleTimeString()}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
