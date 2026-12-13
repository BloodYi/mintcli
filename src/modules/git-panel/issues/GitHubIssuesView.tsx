import { useCallback, useEffect, useState } from 'react';
import {
  CircleDot,
  ExternalLink,
  GitFork,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  Send,
  Settings2,
} from 'lucide-react';

import { api } from '@/shared/api';
import { addReviewComment } from '@/shared/reviewComments';
import type { Project } from '@/shared/types';

type IssueItem = {
  number: number;
  title: string;
  state: string;
  url: string;
  author: string;
  labels: Array<{ name: string; color?: string }>;
  commentsCount: number;
  updatedAt: string;
  bodyPreview: string;
};

type IssueDetail = IssueItem & {
  body: string;
  assignees: string[];
  comments: Array<{ id: string; author: string; body: string; createdAt: string }>;
};

type ExternalIssue = {
  provider: 'linear' | 'jira';
  id: string;
  identifier: string;
  title: string;
  state: string;
  url: string;
  labels: string[];
  description: string;
  updatedAt: string;
};

type ExternalTrackerConfig = {
  linearApiKeyConfigured: boolean;
  linearTeamKey: string;
  jiraBaseUrl: string;
  jiraEmail: string;
  jiraTokenConfigured: boolean;
  jiraProjectKey: string;
};

type GitHubIssuesViewProps = {
  projectId: string;
  projectPath: string;
  onProjectSelect?: (project: Project) => void;
  onProjectsRefresh?: () => void;
};

/**
 * GitHub Issues + optional Linear/Jira issue browser mounted inside GitPanel.
 * Supports filtering, inspecting details/comments, replying, attaching context to Composer,
 * and spinning up an isolated Worktree directly from an issue.
 */
export default function GitHubIssuesView({
  projectId,
  projectPath,
  onProjectSelect,
  onProjectsRefresh,
}: GitHubIssuesViewProps) {
  const [source, setSource] = useState<'github' | 'linear' | 'jira'>('github');
  const [stateFilter, setStateFilter] = useState<'open' | 'closed' | 'all'>('open');
  const [search, setSearch] = useState('');
  const [issues, setIssues] = useState<IssueItem[]>([]);
  const [externalIssues, setExternalIssues] = useState<ExternalIssue[]>([]);
  const [selectedDetail, setSelectedDetail] = useState<IssueDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [commentText, setCommentText] = useState('');
  const [postingComment, setPostingComment] = useState(false);
  const [launchingIssue, setLaunchingIssue] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [showTrackerConfig, setShowTrackerConfig] = useState(false);
  const [trackerConfig, setTrackerConfig] = useState<ExternalTrackerConfig | null>(null);
  const [linearKeyInput, setLinearKeyInput] = useState('');
  const [jiraUrlInput, setJiraUrlInput] = useState('');
  const [jiraEmailInput, setJiraEmailInput] = useState('');
  const [jiraTokenInput, setJiraTokenInput] = useState('');
  const [jiraProjectInput, setJiraProjectInput] = useState('');

  const loadIssues = useCallback(async () => {
    if (!projectPath) return;
    setLoading(true);
    setError(null);
    try {
      if (source === 'github') {
        const res = await api.github.listIssues({
          projectPath,
          state: stateFilter,
          q: search.trim() || undefined,
          limit: 30,
        });
        const json = (await res.json()) as { data?: { issues?: IssueItem[] }; error?: { message?: string } | string };
        if (!res.ok) {
          setError(typeof json.error === 'string' ? json.error : json.error?.message || '加载 GitHub Issues 失败');
          setIssues([]);
          return;
        }
        setIssues(json.data?.issues ?? []);
      } else {
        const res = await api.github.listExternalIssues(source, search.trim() || undefined);
        const json = (await res.json()) as { data?: { issues?: ExternalIssue[] }; error?: { message?: string } | string };
        if (!res.ok) {
          setError(typeof json.error === 'string' ? json.error : json.error?.message || `加载 ${source} Issues 失败`);
          setExternalIssues([]);
          return;
        }
        setExternalIssues(json.data?.issues ?? []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 Issues 失败');
    } finally {
      setLoading(false);
    }
  }, [projectPath, search, source, stateFilter]);

  useEffect(() => {
    const delayMs = search.trim() ? 300 : 0;
    const timer = window.setTimeout(() => {
      void loadIssues();
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [loadIssues, search]);

  const loadTrackerConfig = async () => {
    try {
      const res = await api.github.getExternalTrackerConfig();
      if (!res.ok) return;
      const json = (await res.json()) as { data?: { config?: ExternalTrackerConfig } };
      if (json.data?.config) {
        setTrackerConfig(json.data.config);
        setJiraUrlInput(json.data.config.jiraBaseUrl);
        setJiraEmailInput(json.data.config.jiraEmail);
        setJiraProjectInput(json.data.config.jiraProjectKey);
      }
    } catch {
      // ignore
    }
  };

  const handleOpenDetail = async (issueNumber: number) => {
    setDetailLoading(true);
    try {
      const res = await api.github.getIssue(projectPath, issueNumber);
      if (!res.ok) return;
      const json = (await res.json()) as { data?: { issue?: IssueDetail } };
      if (json.data?.issue) setSelectedDetail(json.data.issue);
    } finally {
      setDetailLoading(false);
    }
  };

  const attachIssueToComposer = (identifier: string, title: string, url: string, body: string) => {
    addReviewComment({
      projectId,
      source: 'file',
      filePath: `Issue ${identifier}`,
      rangeLabel: title.slice(0, 28),
      startLine: 1,
      endLine: 1,
      excerpt: `${title}\n${url}\n\n${body.slice(0, 1200)}`.trim(),
      fenceLanguage: 'markdown',
      comment: `请分析并实现 Issue ${identifier}：${title}`,
    });
    setNotice(`已将 ${identifier} 附加到聊天输入框，切回对话即可直接发送。`);
    window.setTimeout(() => setNotice(null), 3500);
  };

  const launchWorktreeForIssue = async (identifier: string, title: string, url: string, body: string) => {
    setLaunchingIssue(identifier);
    setError(null);
    try {
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 28) || 'task';
      const branch = `issue/${identifier.replace(/[^a-zA-Z0-9_-]/g, '')}-${slug}`;
      const res = await api.worktrees.create(projectId, { branch, baseBranch: null });
      const json = (await res.json()) as {
        data?: { project?: Project };
        error?: { message?: string } | string;
      };
      if (!res.ok) {
        setError(typeof json.error === 'string' ? json.error : json.error?.message || '创建 Worktree 失败');
        return;
      }
      const createdProject = json.data?.project;
      const targetProjectId = createdProject?.projectId || projectId;
      addReviewComment({
        projectId: targetProjectId,
        source: 'file',
        filePath: `Issue ${identifier}`,
        rangeLabel: branch,
        startLine: 1,
        endLine: 1,
        excerpt: `${title}\n${url}\n\n${body.slice(0, 1500)}`.trim(),
        fenceLanguage: 'markdown',
        comment: `请在独立 Worktree (${branch}) 中解决 Issue ${identifier}：${title}`,
      });
      onProjectsRefresh?.();
      if (createdProject && onProjectSelect) {
        onProjectSelect(createdProject);
      }
      setNotice(`已创建 Worktree (${branch}) 并带入 Issue 上下文！`);
      window.setTimeout(() => setNotice(null), 4000);
    } finally {
      setLaunchingIssue(null);
    }
  };

  const handlePostComment = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedDetail || !commentText.trim() || postingComment) return;
    setPostingComment(true);
    try {
      const res = await api.github.commentOnIssue(selectedDetail.number, {
        projectPath,
        body: commentText.trim(),
      });
      if (res.ok) {
        setCommentText('');
        await handleOpenDetail(selectedDetail.number);
      }
    } finally {
      setPostingComment(false);
    }
  };

  const saveExternalConfig = async (event: React.FormEvent) => {
    event.preventDefault();
    const res = await api.github.updateExternalTrackerConfig({
      ...(linearKeyInput.trim() ? { linearApiKey: linearKeyInput.trim() } : {}),
      jiraBaseUrl: jiraUrlInput.trim(),
      jiraEmail: jiraEmailInput.trim(),
      ...(jiraTokenInput.trim() ? { jiraToken: jiraTokenInput.trim() } : {}),
      jiraProjectKey: jiraProjectInput.trim(),
    });
    if (res.ok) {
      const json = (await res.json()) as { data?: { config?: ExternalTrackerConfig } };
      if (json.data?.config) setTrackerConfig(json.data.config);
      setLinearKeyInput('');
      setJiraTokenInput('');
      setShowTrackerConfig(false);
      if (source !== 'github') void loadIssues();
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden text-xs">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 bg-muted/20 px-3 py-2">
        <div className="inline-flex rounded-lg border border-border bg-background p-0.5">
          {(['github', 'linear', 'jira'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => {
                setSource(tab);
                setSelectedDetail(null);
              }}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium capitalize ${
                source === tab ? 'bg-primary/15 text-primary' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {tab === 'github' ? 'GitHub' : tab === 'linear' ? 'Linear' : 'Jira'}
            </button>
          ))}
        </div>

        {source === 'github' && (
          <select
            value={stateFilter}
            onChange={(e) => setStateFilter(e.target.value as 'open' | 'closed' | 'all')}
            className="rounded-md border border-border bg-background px-2 py-1 text-[11px]"
          >
            <option value="open">Open</option>
            <option value="closed">Closed</option>
            <option value="all">全部</option>
          </select>
        )}

        <div className="relative min-w-[8rem] flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void loadIssues();
            }}
            placeholder="过滤 Issue…"
            className="w-full rounded-md border border-border bg-background py-1 pl-6 pr-2 text-[11px] focus:border-primary focus:outline-none"
          />
        </div>

        <button
          type="button"
          onClick={() => {
            setShowTrackerConfig((prev) => {
              const next = !prev;
              if (next) void loadTrackerConfig();
              return next;
            });
          }}
          title="配置 Linear / Jira 凭据"
          className="rounded-md border border-border p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Settings2 className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => void loadIssues()}
          disabled={loading}
          title="刷新 Issues"
          className="rounded-md border border-border p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {notice && (
        <div className="border-b border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}

      {showTrackerConfig && (
        <form onSubmit={(e) => void saveExternalConfig(e)} className="space-y-2 border-b border-border bg-muted/30 p-3">
          <div className="font-semibold text-foreground">Linear / Jira 可选适配器配置</div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <input
              type="password"
              value={linearKeyInput}
              onChange={(e) => setLinearKeyInput(e.target.value)}
              placeholder={trackerConfig?.linearApiKeyConfigured ? 'Linear API Key（已配置，留空保持不变）' : 'Linear API Key (lin_api_...)'}
              className="rounded-md border border-border bg-background px-2 py-1 text-[11px]"
            />
            <input
              type="text"
              value={jiraUrlInput}
              onChange={(e) => setJiraUrlInput(e.target.value)}
              placeholder="Jira Base URL (https://xxx.atlassian.net)"
              className="rounded-md border border-border bg-background px-2 py-1 text-[11px]"
            />
            <input
              type="email"
              value={jiraEmailInput}
              onChange={(e) => setJiraEmailInput(e.target.value)}
              placeholder="Jira 邮箱"
              className="rounded-md border border-border bg-background px-2 py-1 text-[11px]"
            />
            <input
              type="password"
              value={jiraTokenInput}
              onChange={(e) => setJiraTokenInput(e.target.value)}
              placeholder={trackerConfig?.jiraTokenConfigured ? 'Jira Token（已配置，留空保持不变）' : 'Jira API Token'}
              className="rounded-md border border-border bg-background px-2 py-1 text-[11px]"
            />
            <input
              type="text"
              value={jiraProjectInput}
              onChange={(e) => setJiraProjectInput(e.target.value)}
              placeholder="Jira Project Key (可选，如 ENG)"
              className="rounded-md border border-border bg-background px-2 py-1 text-[11px]"
            />
          </div>
          <div className="flex justify-end gap-1.5">
            <button type="button" onClick={() => setShowTrackerConfig(false)} className="rounded-md px-2 py-1 text-muted-foreground hover:bg-muted">
              取消
            </button>
            <button type="submit" className="rounded-md bg-primary px-2.5 py-1 font-medium text-primary-foreground">
              保存配置
            </button>
          </div>
        </form>
      )}

      {error && (
        <div className="border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {loading ? (
          <div className="flex h-32 items-center justify-center text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
        ) : selectedDetail ? (
          <div className="space-y-3 p-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <button
                  type="button"
                  onClick={() => setSelectedDetail(null)}
                  className="mb-1 text-[11px] text-primary hover:underline"
                >
                  ← 返回列表
                </button>
                <h4 className="text-sm font-semibold text-foreground">
                  #{selectedDetail.number} {selectedDetail.title}
                </h4>
                <p className="text-[11px] text-muted-foreground">
                  {selectedDetail.author} · {selectedDetail.state}
                </p>
              </div>
              <a
                href={selectedDetail.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] hover:bg-muted"
              >
                <ExternalLink className="h-3 w-3" />
                GitHub
              </a>
            </div>

            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                disabled={launchingIssue === `#${selectedDetail.number}`}
                onClick={() =>
                  void launchWorktreeForIssue(
                    `#${selectedDetail.number}`,
                    selectedDetail.title,
                    selectedDetail.url,
                    selectedDetail.body,
                  )
                }
                className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {launchingIssue === `#${selectedDetail.number}` ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <GitFork className="h-3 w-3" />
                )}
                在独立 Worktree 解决
              </button>
              <button
                type="button"
                onClick={() =>
                  attachIssueToComposer(
                    `#${selectedDetail.number}`,
                    selectedDetail.title,
                    selectedDetail.url,
                    selectedDetail.body,
                  )
                }
                className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-[11px] font-medium hover:bg-muted"
              >
                <MessageSquare className="h-3 w-3" />
                带入当前对话
              </button>
            </div>

            <div className="whitespace-pre-wrap rounded-lg border border-border bg-muted/20 p-3 text-xs leading-relaxed text-foreground">
              {selectedDetail.body || '(无正文描述)'}
            </div>

            {selectedDetail.comments.length > 0 && (
              <div className="space-y-2">
                <div className="font-semibold text-muted-foreground">
                  评论 ({selectedDetail.comments.length})
                </div>
                {selectedDetail.comments.map((c) => (
                  <div key={c.id} className="rounded-lg border border-border/70 bg-card p-2.5">
                    <div className="mb-1 flex items-center justify-between text-[10px] text-muted-foreground">
                      <span className="font-medium text-foreground">{c.author}</span>
                      <span>{new Date(c.createdAt).toLocaleString()}</span>
                    </div>
                    <div className="whitespace-pre-wrap text-xs text-foreground/90">{c.body}</div>
                  </div>
                ))}
              </div>
            )}

            <form onSubmit={(e) => void handlePostComment(e)} className="flex gap-1.5 pt-1">
              <input
                type="text"
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                placeholder="直接回写 Issue 评论…"
                className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs focus:border-primary focus:outline-none"
              />
              <button
                type="submit"
                disabled={postingComment || !commentText.trim()}
                className="inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
              >
                {postingComment ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                回复
              </button>
            </form>
          </div>
        ) : source === 'github' ? (
          issues.length === 0 ? (
            <div className="flex h-36 flex-col items-center justify-center gap-1.5 text-muted-foreground">
              <CircleDot className="h-7 w-7 opacity-40" />
              <p>暂无匹配的 GitHub Issues</p>
            </div>
          ) : (
            <div className="divide-y divide-border/70">
              {issues.map((issue) => (
                <div key={issue.number} className="flex flex-col gap-1.5 p-3 hover:bg-accent/30">
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => void handleOpenDetail(issue.number)}
                      className="min-w-0 flex-1 text-left font-medium text-foreground hover:text-primary"
                    >
                      <span className="mr-1.5 font-mono text-muted-foreground">#{issue.number}</span>
                      {issue.title}
                    </button>
                    {detailLoading && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span>{issue.author}</span>
                    {issue.labels.slice(0, 4).map((l) => (
                      <span key={l.name} className="rounded-full bg-muted px-1.5 py-0.5 text-[10px]">
                        {l.name}
                      </span>
                    ))}
                    <span className="ml-auto flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => attachIssueToComposer(`#${issue.number}`, issue.title, issue.url, issue.bodyPreview)}
                        className="rounded border border-border px-1.5 py-0.5 text-[10px] text-foreground hover:bg-muted"
                      >
                        带入对话
                      </button>
                      <button
                        type="button"
                        disabled={launchingIssue === `#${issue.number}`}
                        onClick={() => void launchWorktreeForIssue(`#${issue.number}`, issue.title, issue.url, issue.bodyPreview)}
                        className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary hover:bg-primary/20"
                      >
                        <GitFork className="h-2.5 w-2.5" />
                        Worktree 解决
                      </button>
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : externalIssues.length === 0 ? (
          <div className="flex h-36 flex-col items-center justify-center gap-1.5 text-muted-foreground">
            <CircleDot className="h-7 w-7 opacity-40" />
            <p>暂无 {source} 任务（点右上角齿轮配置 API Key / Token）</p>
          </div>
        ) : (
          <div className="divide-y divide-border/70">
            {externalIssues.map((item) => (
              <div key={item.id} className="flex flex-col gap-1.5 p-3 hover:bg-accent/30">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">
                    <span className="mr-1.5 font-mono text-primary">{item.identifier}</span>
                    {item.title}
                  </span>
                  <a href={item.url} target="_blank" rel="noreferrer" className="text-muted-foreground hover:text-foreground">
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </div>
                <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  <span>{item.state}</span>
                  <span className="ml-auto flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => attachIssueToComposer(item.identifier, item.title, item.url, item.description)}
                      className="rounded border border-border px-1.5 py-0.5 text-[10px] text-foreground hover:bg-muted"
                    >
                      带入对话
                    </button>
                    <button
                      type="button"
                      onClick={() => void launchWorktreeForIssue(item.identifier, item.title, item.url, item.description)}
                      className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary hover:bg-primary/20"
                    >
                      <GitFork className="h-2.5 w-2.5" />
                      Worktree 解决
                    </button>
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
