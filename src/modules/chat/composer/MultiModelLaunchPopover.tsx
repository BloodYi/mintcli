import { useTranslation } from 'react-i18next';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, GitBranch, KeyRound, Layers, Loader2, Rocket } from 'lucide-react';

import { ComposerMoreContext } from '@/modules/chat/context/ComposerMoreContext';
import { api } from '@/shared/api';
import { OPEN_ACCOUNT_MANAGER_EVENT } from '@/shared/constants';
import type { LLMProvider } from '@/shared/types';
import type { OrchestratorApiConnectionSummary, OrchestratorCapabilities } from '@/modules/chat/orchestrator/types';

type MultiModelLaunchPopoverProps = {
  projectPath?: string;
  currentInput: string;
  onClearInput?: () => void;
  onOpenSession?: (sessionId: string) => void;
};

const POPOVER_WIDTH = 288;
const VIEWPORT_MARGIN = 8;
const POPOVER_GAP = 8;

type PopoverAnchor = {
  left: number;
  bottom: number;
  width: number;
  maxHeight: number;
};

const PROVIDERS: Array<{ id: LLMProvider; label: string }> = [
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'opencode', label: 'OpenCode' },
];

export default function MultiModelLaunchPopover({
  projectPath,
  currentInput,
  onClearInput,
  onOpenSession,
}: MultiModelLaunchPopoverProps) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>(['claude', 'codex']);
  const [apiConnections, setApiConnections] = useState<OrchestratorApiConnectionSummary[]>([]);
  const [isolation, setIsolation] = useState<'worktree' | 'shared'>('worktree');
  const [launching, setLaunching] = useState(false);
  const [launched, setLaunched] = useState<Array<{ sessionId: string; provider: string; connectionName?: string | null; branchName: string | null }>>([]);
  const [error, setError] = useState<string | null>(null);
  const { t } = useTranslation('chat');
  const more = useContext(ComposerMoreContext);
  const ownRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<PopoverAnchor | null>(null);

  // Portalled to <body> with fixed coordinates: PromptInput uses overflow-hidden,
  // which otherwise clips the upper portion of this popover inside the composer.
  const triggerRef = more ?? ownRef;
  const updateAnchor = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const width = Math.min(POPOVER_WIDTH, Math.max(200, viewportWidth - VIEWPORT_MARGIN * 2));
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, viewportWidth - VIEWPORT_MARGIN - width));
    const bottom = Math.max(VIEWPORT_MARGIN, viewportHeight - rect.top + POPOVER_GAP);
    const maxHeight = Math.max(160, rect.top - POPOVER_GAP - VIEWPORT_MARGIN);
    setAnchor({ left, bottom, width, maxHeight });
  }, [triggerRef]);

  useLayoutEffect(() => {
    if (!open) return;
    updateAnchor();
    window.addEventListener('resize', updateAnchor);
    window.addEventListener('scroll', updateAnchor, true);
    return () => {
      window.removeEventListener('resize', updateAnchor);
      window.removeEventListener('scroll', updateAnchor, true);
    };
  }, [open, updateAnchor]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const loadCaps = async () => {
      try {
        const res = await api.orchestrator.getCapabilities();
        if (!cancelled && res.ok) {
          const json = (await res.json()) as { data?: OrchestratorCapabilities };
          setApiConnections(json.data?.apiConnections ?? []);
        }
      } catch {
        // Ignore in offline/test mode.
      }
    };
    void loadCaps();
    const onUpdated = () => void loadCaps();
    window.addEventListener('codex-account-updated', onUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener('codex-account-updated', onUpdated);
    };
  }, [open]);

  const apiByConnectionId = useMemo(
    () => new Map(apiConnections.map((item) => [item.connectionId, item])),
    [apiConnections],
  );

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onOutside);
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      document.removeEventListener('pointerdown', onOutside);
      window.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, [open, triggerRef]);

  const toggleTarget = (key: string) => {
    setSelected((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
  };

  const handleLaunch = async () => {
    if (!projectPath || !currentInput.trim() || selected.length < 2 || launching) return;
    setLaunching(true);
    setError(null);
    try {
      const targets = selected.map((key) => {
        const apiConn = apiByConnectionId.get(key);
        if (apiConn) {
          return {
            provider: apiConn.provider,
            connectionId: apiConn.connectionId,
            model: apiConn.defaultModel || undefined,
          };
        }
        return { provider: key };
      });
      const res = await api.orchestrator.multiLaunch({
        projectPath,
        prompt: currentInput.trim(),
        isolation,
        targets,
      });
      const json = (await res.json().catch(() => null)) as {
        data?: { sessions?: Array<{ sessionId: string; provider: string; connectionName?: string | null; branchName: string | null }> };
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.data?.sessions) {
        throw new Error(json?.error?.message || `HTTP ${res.status}`);
      }
      setLaunched(json.data.sessions);
      onClearInput?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '多模型并行发车失败');
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="relative">
      <button
        ref={ownRef}
        type="button"
        onClick={() => {
          updateAnchor();
          setOpen((prev) => !prev);
        }}
        title="多模型并行发车（同时拉起多个引擎 / Worktree 并行执行当前输入）"
        aria-label={t('composer.parallel', { defaultValue: '多模型并行发车' })}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={`flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground ${
          open ? 'bg-primary/10 text-primary' : ''
        }`}
      >
        <Layers className="h-4 w-4" />{more && t('composer.parallel', { defaultValue: '多模型并行发车' })}
      </button>

      {open && anchor && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          data-escape-layer
          role="dialog"
          aria-label={t('composer.parallel', { defaultValue: '多模型并行发车' })}
          style={{
            left: anchor.left,
            bottom: anchor.bottom,
            width: anchor.width,
            maxHeight: anchor.maxHeight,
          }}
          className="fixed z-[100] space-y-2.5 overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-3 text-xs text-popover-foreground shadow-xl"
        >
          <div className="font-semibold text-foreground">多模型并行发车</div>
          <p className="text-[11px] text-muted-foreground">
            勾选多个引擎，一次性把当前输入框里的 Prompt 分发到多个独立会话并行跑。
          </p>

          <div className="flex flex-wrap gap-1.5">
            {PROVIDERS.map((p) => {
              const active = selected.includes(p.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => toggleTarget(p.id)}
                  className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                    active
                      ? 'border-primary bg-primary/15 text-primary'
                      : 'border-border text-muted-foreground hover:bg-accent'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>

          {apiConnections.length > 0 ? (
            <div className="space-y-1 border-t border-border/60 pt-2">
              <div className="text-[10px] font-medium text-muted-foreground">第三方 API</div>
              <div className="flex flex-wrap gap-1.5">
                {apiConnections.map((conn) => {
                  const active = selected.includes(conn.connectionId);
                  return (
                    <button
                      key={conn.connectionId}
                      type="button"
                      disabled={!conn.authorized}
                      onClick={() => toggleTarget(conn.connectionId)}
                      title={`${conn.name} (${conn.agent} / ${conn.protocol})`}
                      className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-40 ${
                        active
                          ? 'border-emerald-500 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'border-border text-muted-foreground hover:bg-accent'
                      }`}
                    >
                      API · {conn.name}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event(OPEN_ACCOUNT_MANAGER_EVENT))}
              className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
            >
              <KeyRound className="h-3 w-3" />
              添加第三方 API 后也可在此并排发车
            </button>
          )}

          <label className="flex items-center gap-2 text-[11px] text-foreground">
            <input
              type="checkbox"
              checked={isolation === 'worktree'}
              onChange={(e) => setIsolation(e.target.checked ? 'worktree' : 'shared')}
              className="h-3.5 w-3.5 accent-primary"
            />
            <GitBranch className="h-3 w-3 text-emerald-500" />
            每个模型分配独立 Git Worktree
          </label>

          {error && <div className="text-[11px] text-destructive">{error}</div>}

          <button
            type="button"
            disabled={!currentInput.trim() || selected.length < 2 || launching || !projectPath}
            onClick={() => void handleLaunch()}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {launching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Rocket className="h-3.5 w-3.5" />}
            同时启动 {selected.length} 个引擎
          </button>

          {launched.length > 0 && (
            <div className="space-y-1 border-t border-border pt-2">
              <div className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                已启动 {launched.length} 个并行会话：
              </div>
              {launched.map((item) => (
                <button
                  key={item.sessionId}
                  type="button"
                  onClick={() => {
                    onOpenSession?.(item.sessionId);
                    setOpen(false);
                  }}
                  className="flex w-full items-center justify-between rounded-md border border-border/70 px-2 py-1 text-left text-[11px] hover:bg-accent"
                >
                  <span className="truncate font-medium">
                    {item.connectionName ? `API · ${item.connectionName}` : item.provider}{item.branchName ? ` · ${item.branchName}` : ''}
                  </span>
                  <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground" />
                </button>
              ))}
            </div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
