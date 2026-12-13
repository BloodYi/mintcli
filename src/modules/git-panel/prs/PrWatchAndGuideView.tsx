import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  ExternalLink,
  Eye,
  EyeOff,
  GitPullRequest,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
} from 'lucide-react';

import { api } from '@/shared/api';
import { addReviewComment, inferFenceLanguage } from '@/shared/reviewComments';

type PrSummary = {
  number: number;
  title: string;
  url: string;
  state: string;
  headRefName: string;
  baseRefName: string;
  isDraft: boolean;
  mergeable: string;
  reviewDecision: string;
};

type PrWatchItem = {
  id: string;
  sessionId: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  status: 'watching' | 'stopped' | 'completed';
  consecutiveCommentWakes: number;
  maxCommentWakes: number;
  lastEventSummary: string | null;
  lastCheckedAt: string | null;
};

type ReviewGuideSection = {
  id: string;
  order: number;
  priority: 'look_closely' | 'core_logic' | 'mechanical';
  file: string;
  startLine: number;
  endLine: number;
  title: string;
  rationale: string;
  diffSnippet: string;
  additions: number;
  deletions: number;
};

type PrReviewGuide = {
  prNumber: number;
  title: string;
  url: string;
  overview: string;
  riskSummary: string;
  generatedBy: 'ai' | 'heuristic';
  sections: ReviewGuideSection[];
};

type PrWatchAndGuideViewProps = {
  projectId: string;
  projectPath: string;
  sessionId: string | null;
  onOpenCreatePr?: () => void;
};

export default function PrWatchAndGuideView({
  projectId,
  projectPath,
  sessionId,
  onOpenCreatePr,
}: PrWatchAndGuideViewProps) {
  const [prs, setPrs] = useState<PrSummary[]>([]);
  const [watches, setWatches] = useState<PrWatchItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guide, setGuide] = useState<PrReviewGuide | null>(null);
  const [guideLoadingPr, setGuideLoadingPr] = useState<number | null>(null);
  const [watchBusyPr, setWatchBusyPr] = useState<number | null>(null);
  const [noteToast, setNoteToast] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!projectPath) return;
    setLoading(true);
    setError(null);
    try {
      const [prsRes, watchesRes] = await Promise.all([
        api.github.listPrs(projectPath),
        api.github.listWatches(projectPath),
      ]);
      if (prsRes.ok) {
        const json = (await prsRes.json()) as { data?: { prs?: PrSummary[] } };
        setPrs(Array.isArray(json.data?.prs) ? json.data.prs : []);
      } else {
        const errJson = (await prsRes.json().catch(() => null)) as { error?: { message?: string } } | null;
        setError(errJson?.error?.message || '无法拉取 PR 列表（请确认仓库关联 GitHub 且 gh 已登录）');
      }
      if (watchesRes.ok) {
        const json = (await watchesRes.json()) as { data?: { watches?: PrWatchItem[] } };
        setWatches(Array.isArray(json.data?.watches) ? json.data.watches : []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 PR 数据失败');
    } finally {
      setLoading(false);
    }
  }, [projectPath]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleToggleWatch = async (pr: PrSummary) => {
    const activeWatch = watches.find((w) => w.prNumber === pr.number && w.status === 'watching');
    setWatchBusyPr(pr.number);
    setError(null);
    try {
      if (activeWatch) {
        await api.github.stopWatch(activeWatch.id);
      } else {
        if (!sessionId) {
          setError('请先打开或创建一个会话后再开启 PR 自动看护（Babysit PR）。');
          return;
        }
        const res = await api.github.startWatch({
          sessionId,
          projectPath,
          prNumber: pr.number,
        });
        if (!res.ok) {
          const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
          throw new Error(json?.error?.message || `HTTP ${res.status}`);
        }
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作 PR 看护失败');
    } finally {
      setWatchBusyPr(null);
    }
  };

  const handlePollNow = async (watchId: string) => {
    await api.github.pollWatch(watchId);
    await refresh();
  };

  const handleWriteGuide = async (prNumber: number) => {
    setGuideLoadingPr(prNumber);
    setError(null);
    try {
      const res = await api.github.generateReviewGuide({ projectPath, prNumber });
      const json = (await res.json().catch(() => null)) as {
        data?: { guide?: PrReviewGuide };
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.data?.guide) {
        throw new Error(json?.error?.message || `HTTP ${res.status}`);
      }
      setGuide(json.data.guide);
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成 AI Review Guide 失败');
    } finally {
      setGuideLoadingPr(null);
    }
  };

  const handleAddSectionComment = (sec: ReviewGuideSection) => {
    addReviewComment({
      projectId,
      source: 'diff',
      filePath: sec.file,
      rangeLabel: `L${sec.startLine}-L${sec.endLine}`,
      startLine: sec.startLine,
      endLine: sec.endLine,
      excerpt: sec.diffSnippet.slice(0, 1500),
      fenceLanguage: inferFenceLanguage(sec.file),
      comment: `[PR #${guide?.prNumber} 导览 · ${sec.priority}] 请重点检查此改动：${sec.rationale}`,
    });
    setNoteToast(`已将 ${sec.file} 批注加入对话输入框`);
    setTimeout(() => setNoteToast(null), 3000);
  };

  return (
    <div className="flex-1 space-y-4 overflow-y-auto p-3 text-xs">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <GitPullRequest className="h-4 w-4 text-primary" />
          PR 自动看护 (Babysit PR) 与 AI Review Guide
        </div>
        <div className="flex items-center gap-1.5">
          {onOpenCreatePr && (
            <button
              type="button"
              onClick={onOpenCreatePr}
              className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
            >
              <GitPullRequest className="h-3 w-3" />
              一键创建 PR
            </button>
          )}
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] hover:bg-accent"
          >
          <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
        </div>
      </div>

      {noteToast && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-emerald-700 dark:text-emerald-300">
          {noteToast}
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive">
          {error}
        </div>
      )}

      {/* Active PR Watches */}
      {watches.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            看护中的 PR ({watches.filter((w) => w.status === 'watching').length})
          </h4>
          {watches.map((watch) => (
            <div
              key={watch.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card/60 p-2.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                      watch.status === 'watching'
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    {watch.status === 'watching' ? '看护中 (每2分钟)' : watch.status}
                  </span>
                  <span className="truncate font-medium text-foreground">
                    #{watch.prNumber} {watch.prTitle}
                  </span>
                </div>
                {watch.lastEventSummary && (
                  <p className="mt-1 text-[11px] text-muted-foreground">{watch.lastEventSummary}</p>
                )}
              </div>
              {watch.status === 'watching' && (
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handlePollNow(watch.id)}
                    className="rounded border border-border px-2 py-1 text-[11px] hover:bg-accent"
                  >
                    立即巡检
                  </button>
                  <button
                    type="button"
                    onClick={() => void api.github.stopWatch(watch.id).then(() => refresh())}
                    className="rounded border border-destructive/30 px-2 py-1 text-[11px] text-destructive hover:bg-destructive/10"
                  >
                    停止
                  </button>
                </div>
              )}
            </div>
          ))}
        </section>
      )}

      {/* Open PR List */}
      <section className="space-y-1.5">
        <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          开放中的 Pull Requests ({prs.length})
        </h4>
        {prs.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border p-4 text-center text-muted-foreground">
            {loading ? '正在拉取 GitHub PR…' : '当前仓库暂无 Open Pull Request。'}
          </div>
        ) : (
          prs.map((pr) => {
            const watching = watches.some((w) => w.prNumber === pr.number && w.status === 'watching');
            return (
              <div
                key={pr.number}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card/50 p-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono font-semibold text-primary">#{pr.number}</span>
                    <span className="truncate font-medium text-foreground">{pr.title}</span>
                    <a
                      href={pr.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-muted-foreground hover:text-primary"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                  <div className="mt-0.5 text-[11px] text-muted-foreground">
                    {pr.headRefName} → {pr.baseRefName}
                    {pr.mergeable ? ` · ${pr.mergeable}` : ''}
                    {pr.reviewDecision ? ` · ${pr.reviewDecision}` : ''}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={watchBusyPr === pr.number}
                    onClick={() => void handleToggleWatch(pr)}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium ${
                      watching
                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                        : 'border-border hover:bg-accent'
                    }`}
                  >
                    {watching ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                    {watching ? '停止看护' : '开启看护'}
                  </button>
                  <button
                    type="button"
                    disabled={guideLoadingPr === pr.number}
                    onClick={() => void handleWriteGuide(pr.number)}
                    className="inline-flex items-center gap-1 rounded-md bg-primary/10 px-2 py-1 text-[11px] font-medium text-primary hover:bg-primary/20 disabled:opacity-50"
                  >
                    {guideLoadingPr === pr.number ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <BookOpen className="h-3 w-3" />
                    )}
                    生成导览
                  </button>
                </div>
              </div>
            );
          })
        )}
      </section>

      {/* AI PR Review Guide */}
      {guide && (
        <section className="space-y-2.5 rounded-xl border border-primary/30 bg-primary/[0.03] p-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="flex items-center gap-1.5 font-semibold text-foreground">
                <BookOpen className="h-4 w-4 text-primary" />
                PR #{guide.prNumber} Review Guide
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                  {guide.generatedBy === 'ai' ? 'AI 生成' : '风险启发式分析'}
                </span>
              </div>
              <p className="mt-1 text-foreground/90">{guide.overview}</p>
              <p className="mt-0.5 text-[11px] text-amber-600 dark:text-amber-400">{guide.riskSummary}</p>
            </div>
            <button
              type="button"
              onClick={() => setGuide(null)}
              className="text-[11px] text-muted-foreground hover:text-foreground"
            >
              关闭导览
            </button>
          </div>

          <div className="space-y-2">
            {guide.sections.map((sec) => (
              <div key={sec.id} className="space-y-1.5 rounded-lg border border-border bg-background p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="font-mono text-[10px] text-muted-foreground">#{sec.order}</span>
                    {sec.priority === 'look_closely' ? (
                      <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                        <AlertTriangle className="h-2.5 w-2.5" />
                        Look closely
                      </span>
                    ) : sec.priority === 'core_logic' ? (
                      <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
                        Core logic
                      </span>
                    ) : (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        Mechanical
                      </span>
                    )}
                    <span className="truncate font-mono text-[11px] font-medium text-foreground">
                      {sec.file}
                    </span>
                    <span className="font-mono text-[10px] text-emerald-600">+{sec.additions}</span>
                    <span className="font-mono text-[10px] text-rose-500">-{sec.deletions}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleAddSectionComment(sec)}
                    className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[10px] hover:bg-accent"
                  >
                    <MessageSquarePlus className="h-3 w-3" />
                    批注到对话
                  </button>
                </div>
                <p className="text-[11px] text-muted-foreground">{sec.rationale}</p>
                {sec.diffSnippet && (
                  <details>
                    <summary className="cursor-pointer text-[10px] text-muted-foreground hover:text-foreground">
                      展开 Diff 片段 (L{sec.startLine}-L{sec.endLine})
                    </summary>
                    <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted/50 p-2 font-mono text-[10px]">
                      {sec.diffSnippet}
                    </pre>
                  </details>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
