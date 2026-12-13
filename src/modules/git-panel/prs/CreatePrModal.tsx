import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, GitPullRequest, Loader2, Sparkles, X } from 'lucide-react';

import { api } from '@/shared/api';

type CreatePrModalProps = {
  isOpen: boolean;
  projectPath: string;
  currentBranch: string;
  branches: string[];
  onClose: () => void;
  onCreated?: (pr: { number: number; title: string; url: string }) => void;
};

/**
 * One-click Pull Request creation modal: pushes branch, drafts title & body via
 * lightweight text generation (or commit-log heuristic), and creates a GitHub PR.
 */
export default function CreatePrModal({
  isOpen,
  projectPath,
  currentBranch,
  branches,
  onClose,
  onCreated,
}: CreatePrModalProps) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [baseBranch, setBaseBranch] = useState(() =>
    branches.includes('main') ? 'main' : branches.includes('master') ? 'master' : branches[0] || 'main',
  );
  const [draft, setDraft] = useState(false);
  const [autoPush, setAutoPush] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdPr, setCreatedPr] = useState<{ number: number; title: string; url: string } | null>(null);

  const generateDraft = async () => {
    if (!projectPath || generating) return;
    setGenerating(true);
    setError(null);
    try {
      const res = await api.github.generatePrDraft({ projectPath, baseBranch });
      const json = (await res.json()) as {
        data?: { draft?: { title: string; body: string; baseBranch?: string } };
        error?: { message?: string } | string;
      };
      if (!res.ok) {
        const msg = typeof json.error === 'string' ? json.error : json.error?.message || '生成 PR 草稿失败';
        setError(msg);
        return;
      }
      if (json.data?.draft) {
        setTitle(json.data.draft.title);
        setBody(json.data.draft.body);
        if (json.data.draft.baseBranch) {
          setBaseBranch(json.data.draft.baseBranch);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成草稿失败');
    } finally {
      setGenerating(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      setCreatedPr(null);
      setError(null);
      void generateDraft();
    }
  }, [isOpen, projectPath]);

  if (!isOpen) return null;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!title.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.github.createPr({
        projectPath,
        title: title.trim(),
        body,
        baseBranch,
        draft,
        autoPush,
      });
      const json = (await res.json()) as {
        data?: { pr?: { number: number; title: string; url: string } };
        error?: { message?: string } | string;
      };
      if (!res.ok) {
        const msg = typeof json.error === 'string' ? json.error : json.error?.message || '创建 PR 失败';
        setError(msg);
        return;
      }
      if (json.data?.pr) {
        setCreatedPr(json.data.pr);
        onCreated?.(json.data.pr);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建 PR 失败');
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="一键创建 Pull Request"
    >
      <div className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-2xl">
        <header className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <GitPullRequest className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">一键创建 Pull Request</h3>
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              {currentBranch}
            </span>
          </div>
          <button type="button" onClick={onClose} className="rounded-md p-1 text-muted-foreground hover:bg-muted">
            <X className="h-4 w-4" />
          </button>
        </header>

        {createdPr ? (
          <div className="space-y-4 p-5 text-sm">
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-700 dark:text-emerald-300">
              <p className="font-semibold">PR #{createdPr.number} 已创建成功！</p>
              <p className="mt-1 text-xs opacity-90">{createdPr.title}</p>
            </div>
            <div className="flex items-center justify-end gap-2">
              {createdPr.url && (
                <a
                  href={createdPr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  在 GitHub 打开
                </a>
              )}
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted"
              >
                关闭
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
            {error && (
              <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                {error}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5 text-muted-foreground">
                <span>目标 Base 分支</span>
                <input
                  type="text"
                  value={baseBranch}
                  onChange={(e) => setBaseBranch(e.target.value)}
                  list="create-pr-base-branches"
                  className="w-36 rounded-md border border-border bg-card px-2 py-1 font-mono text-xs text-foreground"
                />
                <datalist id="create-pr-base-branches">
                  {branches.map((b) => <option key={b} value={b} />)}
                </datalist>
              </label>
              <button
                type="button"
                disabled={generating}
                onClick={() => void generateDraft()}
                className="ml-auto inline-flex items-center gap-1 rounded-md border border-primary/35 bg-primary/10 px-2.5 py-1 font-medium text-primary hover:bg-primary/15 disabled:opacity-50"
              >
                {generating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                <span>AI 重新生成</span>
              </button>
            </div>

            <label className="space-y-1">
              <span className="font-medium text-foreground">PR 标题</span>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="输入清晰的 Pull Request 标题…"
                className="w-full rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground focus:border-primary focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="font-medium text-foreground">PR 描述（Markdown）</span>
              <textarea
                rows={8}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="## Summary&#10;- ..."
                className="w-full rounded-lg border border-border bg-card p-3 font-mono text-xs text-foreground focus:border-primary focus:outline-none"
              />
            </label>

            <div className="flex flex-wrap items-center gap-4 text-muted-foreground">
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={autoPush}
                  onChange={(e) => setAutoPush(e.target.checked)}
                  className="rounded border-border accent-primary"
                />
                <span>创建前自动推送当前分支 (`git push -u origin`)</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={draft}
                  onChange={(e) => setDraft(e.target.checked)}
                  className="rounded border-border accent-primary"
                />
                <span>创建为 Draft PR</span>
              </label>
            </div>

            <footer className="mt-1 flex items-center justify-end gap-2 border-t border-border pt-3">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={submitting || !title.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>创建 Pull Request</span>
              </button>
            </footer>
          </form>
        )}
      </div>
    </div>,
    document.body,
  );
}
