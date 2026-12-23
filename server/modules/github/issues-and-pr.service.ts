import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { Octokit } from '@octokit/rest';

import { appConfigDb, githubTokensDb } from '@/modules/database/index.js';
import { textGenerationService } from '@/modules/text-generation/index.js';
import { AppError } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

export type PrDraftResult = {
  title: string;
  body: string;
  headBranch: string;
  baseBranch: string;
  source: 'light_text_gen' | 'heuristic';
};

export type CreatedPullRequest = {
  number: number;
  title: string;
  url: string;
  headBranch: string;
  baseBranch: string;
  draft: boolean;
};

export type GitHubIssueItem = {
  number: number;
  title: string;
  state: string;
  url: string;
  author: string;
  labels: Array<{ name: string; color?: string }>;
  commentsCount: number;
  updatedAt: string;
  createdAt: string;
  bodyPreview: string;
};

export type GitHubIssueDetail = GitHubIssueItem & {
  body: string;
  assignees: string[];
  comments: Array<{
    id: string;
    author: string;
    body: string;
    createdAt: string;
  }>;
};

export type ExternalTrackerConfig = {
  linearApiKeyConfigured: boolean;
  linearTeamKey: string;
  jiraBaseUrl: string;
  jiraEmail: string;
  jiraTokenConfigured: boolean;
  jiraProjectKey: string;
};

type StoredExternalTrackerConfig = {
  linearApiKey?: string;
  linearTeamKey?: string;
  jiraBaseUrl?: string;
  jiraEmail?: string;
  jiraToken?: string;
  jiraProjectKey?: string;
};

export type ExternalIssueItem = {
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

const EXTERNAL_TRACKER_KEY = 'issue_tracker_external_config';
let memoryTrackerConfig: StoredExternalTrackerConfig = {};

function shouldUseMemoryOnly(): boolean {
  const isNodeTest =
    process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isNodeTest && !process.env.DATABASE_PATH;
}

function readStoredTrackerConfig(): StoredExternalTrackerConfig {
  if (shouldUseMemoryOnly()) return { ...memoryTrackerConfig };
  try {
    const raw = appConfigDb.get(EXTERNAL_TRACKER_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredExternalTrackerConfig;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredTrackerConfig(next: StoredExternalTrackerConfig): void {
  if (shouldUseMemoryOnly()) {
    memoryTrackerConfig = { ...next };
    return;
  }
  appConfigDb.set(EXTERNAL_TRACKER_KEY, JSON.stringify(next));
}

export function parseGitHubOwnerRepo(remoteUrl: string): { owner: string; repo: string } | null {
  const trimmed = remoteUrl.trim();
  const ssh = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(trimmed);
  if (ssh) return { owner: ssh[1], repo: ssh[2] };
  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname !== 'github.com') return null;
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(parsed.pathname);
    if (match) return { owner: match[1], repo: match[2] };
  } catch {
    return null;
  }
  return null;
}

async function resolveOriginOwnerRepo(projectPath: string): Promise<{ owner: string; repo: string } | null> {
  try {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
      cwd: projectPath,
      timeout: 5_000,
    });
    return parseGitHubOwnerRepo(stdout);
  } catch {
    return null;
  }
}

async function resolveDefaultBaseBranch(projectPath: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD'], {
      cwd: projectPath,
      timeout: 4_000,
    });
    const ref = stdout.trim();
    const match = /^refs\/remotes\/origin\/(.+)$/.exec(ref);
    if (match?.[1]) return match[1];
  } catch {
    // Fall through to common branch detection.
  }
  for (const candidate of ['main', 'master']) {
    try {
      await execFileAsync('git', ['rev-parse', '--verify', candidate], { cwd: projectPath, timeout: 3_000 });
      return candidate;
    } catch {
      // Try next.
    }
  }
  return 'main';
}

function resolveUserGitHubToken(userId?: number): string | null {
  if (typeof userId === 'number' && Number.isFinite(userId)) {
    try {
      const token = githubTokensDb.getActiveGithubToken(userId);
      if (token) return token;
    } catch {
      // Ignore DB lookup failure.
    }
  }
  return process.env.GH_TOKEN || process.env.GITHUB_TOKEN || null;
}

function validateBranchRef(value: string, label = 'branch'): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('..') || /[\s~^:?*[\]\\@{}\x00-\x1f\x7f]/.test(trimmed)) {
    throw new AppError(`Invalid ${label}: "${value}"`, {
      code: 'INVALID_BRANCH_REF',
      statusCode: 400,
    });
  }
  return trimmed;
}

function validateJiraBaseUrl(raw: string): string {
  const cleaned = raw.trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new AppError('Jira Base URL 格式无效。', { code: 'INVALID_JIRA_URL', statusCode: 400 });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AppError('Jira Base URL 仅支持 http/https 协议。', { code: 'INVALID_JIRA_URL', statusCode: 400 });
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost'
    || host === '127.0.0.1'
    || host === '::1'
    || host === '0.0.0.0'
    || host.startsWith('127.')
    || host.startsWith('169.254.')
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    throw new AppError('Jira Base URL 不允许指向本机或内网元数据地址。', { code: 'INVALID_JIRA_URL', statusCode: 400 });
  }
  return cleaned;
}

function escapeJqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildGhEnv(token: string | null): NodeJS.ProcessEnv {
  return token ? { ...process.env, GH_TOKEN: token } : process.env;
}

/** Runs the GitHub CLI in a project. When it refuses ("no git remotes found", not signed in), its reason is what the user gets to read. */
async function runGh(args: string[], projectPath: string, token: string | null, timeout = 20_000): Promise<string> {
  try {
    const { stdout } = await execFileAsync('gh', args, { cwd: projectPath, env: buildGhEnv(token), timeout });
    return stdout;
  } catch (error) {
    const { code, message, stderr } = error as { code?: unknown; message: string; stderr?: string };
    const reason = code === 'ENOENT' ? '服务器上没有安装 gh。' : (stderr?.trim().split('\n')[0] || message);
    throw new AppError(`GitHub CLI：${reason}`, { code: 'GH_FAILED', statusCode: 400 });
  }
}

export const githubIssuesAndPrService = {
  async generatePrDraft(projectPath: string, requestedBaseBranch?: string): Promise<PrDraftResult> {
    if (!projectPath) {
      throw new AppError('projectPath is required.', { code: 'PROJECT_PATH_REQUIRED', statusCode: 400 });
    }
    const headBranch = (
      await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectPath, timeout: 5_000 })
    ).stdout.trim();
    const baseBranch = requestedBaseBranch?.trim()
      ? validateBranchRef(requestedBaseBranch, 'baseBranch')
      : (await resolveDefaultBaseBranch(projectPath));
    const range = headBranch && baseBranch && headBranch !== baseBranch
      ? `${baseBranch}...HEAD`
      : 'HEAD~5..HEAD';

    const logOut = await execFileAsync('git', ['log', '--pretty=format:%s', '-n', '20', range], {
      cwd: projectPath,
      timeout: 8_000,
    }).then((r) => r.stdout.trim()).catch(async () =>
      execFileAsync('git', ['log', '--pretty=format:%s', '-n', '10'], { cwd: projectPath, timeout: 5_000 })
        .then((r) => r.stdout.trim())
        .catch(() => ''),
    );

    const diffStat = await execFileAsync('git', ['diff', '--stat', range], {
      cwd: projectPath,
      timeout: 8_000,
    }).then((r) => r.stdout.trim()).catch(() => '');

    const commits = logOut.split('\n').map((s) => s.trim()).filter(Boolean);
    const heuristicTitle = commits[0] || `Changes from ${headBranch}`;
    const heuristicBody = [
      '## Summary',
      ...(commits.length > 0 ? commits.slice(0, 12).map((c) => `- ${c}`) : [`- Updates on branch \`${headBranch}\``]),
      ...(diffStat ? ['', '## Diff Stat', '```text', diffStat.slice(0, 2000), '```'] : []),
      '',
      '## Test Plan',
      '- [ ] Verified typecheck / lint / tests',
    ].join('\n');

    if (textGenerationService.getConfig().enabled && (logOut || diffStat)) {
      const generated = await textGenerationService.generate({
        task: 'commitMessage',
        systemPrompt: 'Generate a clean GitHub Pull Request title and Markdown description from commit history and diff stat. Respond with JSON strictly in the shape {"title":"...","body":"..."}. Keep title <= 72 chars and body concise with Summary & Test Plan.',
        messages: [{
          role: 'user',
          content: `Head branch: ${headBranch}\nBase branch: ${baseBranch}\n\nCommits:\n${logOut || '(none)'}\n\nDiff stat:\n${diffStat.slice(0, 3500) || '(none)'}`,
        }],
        maxTokens: 700,
        temperature: 0.25,
        timeoutMs: 18_000,
      }).catch(() => null);

      if (generated?.text) {
        try {
          const jsonMatch = /\{[\s\S]*\}/.exec(generated.text);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]) as { title?: unknown; body?: unknown };
            if (typeof parsed.title === 'string' && parsed.title.trim()) {
              return {
                title: parsed.title.trim().slice(0, 120),
                body: typeof parsed.body === 'string' && parsed.body.trim() ? parsed.body.trim() : heuristicBody,
                headBranch,
                baseBranch,
                source: 'light_text_gen',
              };
            }
          }
        } catch {
          // Fall back to heuristic draft.
        }
      }
    }

    return {
      title: heuristicTitle.slice(0, 120),
      body: heuristicBody,
      headBranch,
      baseBranch,
      source: 'heuristic',
    };
  },

  async createPullRequest(input: {
    userId: number;
    projectPath: string;
    title: string;
    body?: string;
    baseBranch?: string;
    draft?: boolean;
    autoPush?: boolean;
  }): Promise<CreatedPullRequest> {
    if (!input.projectPath || !input.title.trim()) {
      throw new AppError('projectPath and title are required.', { code: 'PR_FIELDS_REQUIRED', statusCode: 400 });
    }
    const headBranch = (
      await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: input.projectPath, timeout: 5_000 })
    ).stdout.trim();
    if (!headBranch || headBranch === 'HEAD') {
      throw new AppError('当前处于 detached HEAD，请先切换到分支后再创建 PR。', {
        code: 'DETACHED_HEAD',
        statusCode: 400,
      });
    }
    const baseBranch = input.baseBranch?.trim()
      ? validateBranchRef(input.baseBranch, 'baseBranch')
      : (await resolveDefaultBaseBranch(input.projectPath));
    if (headBranch === baseBranch) {
      throw new AppError(`当前分支 (${headBranch}) 与目标分支 (${baseBranch}) 相同，请先创建特性分支。`, {
        code: 'SAME_BASE_BRANCH',
        statusCode: 400,
      });
    }

    const token = resolveUserGitHubToken(input.userId);
    if (input.autoPush !== false) {
      const env: NodeJS.ProcessEnv = token
        ? {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          MINTCLI_GITHUB_TOKEN: token,
          GIT_CONFIG_COUNT: '2',
          GIT_CONFIG_KEY_0: 'credential.helper',
          GIT_CONFIG_VALUE_0: '',
          GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
          GIT_CONFIG_VALUE_1: '!f() { if [ "$1" = get ]; then printf "username=x-access-token\\npassword=%s\\n" "$MINTCLI_GITHUB_TOKEN"; fi; }; f',
        }
        : { ...process.env, GIT_TERMINAL_PROMPT: '0' };
      await execFileAsync('git', ['push', '-u', 'origin', headBranch], {
        cwd: input.projectPath,
        env,
        timeout: 45_000,
      });
    }

    const ownerRepo = await resolveOriginOwnerRepo(input.projectPath);
    if (token && ownerRepo) {
      const octokit = new Octokit({ auth: token });
      const created = await octokit.pulls.create({
        owner: ownerRepo.owner,
        repo: ownerRepo.repo,
        title: input.title.trim(),
        body: input.body?.trim() || '',
        head: headBranch,
        base: baseBranch,
        draft: Boolean(input.draft),
      });
      return {
        number: created.data.number,
        title: created.data.title,
        url: created.data.html_url,
        headBranch,
        baseBranch,
        draft: Boolean(created.data.draft),
      };
    }

    // Fallback to `gh pr create`
    const args = ['pr', 'create', '--title', input.title.trim(), '--body', input.body?.trim() || '', '--base', baseBranch, '--head', headBranch];
    if (input.draft) args.push('--draft');
    const stdout = await runGh(args, input.projectPath, token, 30_000);
    const url = stdout.trim().split('\n').find((line) => /^https?:\/\//.test(line.trim()))?.trim() || stdout.trim();
    const numMatch = /\/pull\/(\d+)/.exec(url);
    return {
      number: numMatch ? Number.parseInt(numMatch[1], 10) : 0,
      title: input.title.trim(),
      url,
      headBranch,
      baseBranch,
      draft: Boolean(input.draft),
    };
  },

  async listIssues(input: {
    userId?: number;
    projectPath: string;
    state?: 'open' | 'closed' | 'all';
    label?: string;
    q?: string;
    limit?: number;
  }): Promise<GitHubIssueItem[]> {
    const state = input.state || 'open';
    const limit = Math.min(50, Math.max(1, input.limit || 25));
    const token = resolveUserGitHubToken(input.userId);
    const ownerRepo = await resolveOriginOwnerRepo(input.projectPath);

    if (token && ownerRepo) {
      const octokit = new Octokit({ auth: token });
      const response = await octokit.issues.listForRepo({
        owner: ownerRepo.owner,
        repo: ownerRepo.repo,
        state,
        labels: input.label?.trim() || undefined,
        per_page: limit,
        sort: 'updated',
        direction: 'desc',
      });
      const query = input.q?.trim().toLowerCase() || '';
      return response.data
        .filter((item) => !item.pull_request)
        .filter((item) => !query || item.title.toLowerCase().includes(query) || String(item.number).includes(query) || (item.body || '').toLowerCase().includes(query))
        .map((item) => ({
          number: item.number,
          title: item.title,
          state: item.state,
          url: item.html_url,
          author: item.user?.login || 'unknown',
          labels: (item.labels || []).map((l) => (typeof l === 'string' ? { name: l } : { name: l.name || '', color: l.color || undefined })).filter((l) => l.name),
          commentsCount: item.comments,
          updatedAt: item.updated_at,
          createdAt: item.created_at,
          bodyPreview: (item.body || '').trim().slice(0, 240),
        }));
    }

    // Fallback to `gh issue list`
    const args = [
      'issue',
      'list',
      '--state',
      state,
      '--limit',
      String(limit),
      '--json',
      'number,title,state,url,author,labels,comments,updatedAt,createdAt,body',
    ];
    if (input.label?.trim()) {
      args.push('--label', input.label.trim());
    }
    if (input.q?.trim()) {
      args.push('--search', input.q.trim());
    }
    const stdout = await runGh(args, input.projectPath, token);
    const raw = JSON.parse(stdout || '[]') as Array<Record<string, unknown>>;
    return raw.map((item) => ({
      number: Number(item.number) || 0,
      title: String(item.title || ''),
      state: String(item.state || 'OPEN').toLowerCase(),
      url: String(item.url || ''),
      author: typeof item.author === 'object' && item.author ? String((item.author as Record<string, unknown>).login || '') : '',
      labels: Array.isArray(item.labels)
        ? (item.labels as Array<Record<string, unknown>>).map((l) => ({
          name: String(l.name || ''),
          color: typeof l.color === 'string' ? l.color : undefined,
        })).filter((l) => l.name)
        : [],
      commentsCount: Array.isArray(item.comments) ? item.comments.length : Number(item.comments) || 0,
      updatedAt: String(item.updatedAt || ''),
      createdAt: String(item.createdAt || ''),
      bodyPreview: String(item.body || '').trim().slice(0, 240),
    }));
  },

  async getIssueDetail(input: { userId?: number; projectPath: string; issueNumber: number }): Promise<GitHubIssueDetail> {
    const token = resolveUserGitHubToken(input.userId);
    const ownerRepo = await resolveOriginOwnerRepo(input.projectPath);
    if (token && ownerRepo) {
      const octokit = new Octokit({ auth: token });
      const [issueRes, commentsRes] = await Promise.all([
        octokit.issues.get({ owner: ownerRepo.owner, repo: ownerRepo.repo, issue_number: input.issueNumber }),
        octokit.issues.listComments({ owner: ownerRepo.owner, repo: ownerRepo.repo, issue_number: input.issueNumber, per_page: 30 }),
      ]);
      const item = issueRes.data;
      return {
        number: item.number,
        title: item.title,
        state: item.state,
        url: item.html_url,
        author: item.user?.login || 'unknown',
        labels: (item.labels || []).map((l) => (typeof l === 'string' ? { name: l } : { name: l.name || '', color: l.color || undefined })).filter((l) => l.name),
        commentsCount: item.comments,
        updatedAt: item.updated_at,
        createdAt: item.created_at,
        bodyPreview: (item.body || '').trim().slice(0, 240),
        body: item.body || '',
        assignees: (item.assignees || []).map((a) => a.login),
        comments: commentsRes.data.map((c) => ({
          id: String(c.id),
          author: c.user?.login || 'unknown',
          body: c.body || '',
          createdAt: c.created_at,
        })),
      };
    }

    const stdout = await runGh(
      ['issue', 'view', String(input.issueNumber), '--json', 'number,title,state,url,author,labels,assignees,body,comments,updatedAt,createdAt'],
      input.projectPath,
      token,
    );
    const item = JSON.parse(stdout || '{}') as Record<string, unknown>;
    const comments = Array.isArray(item.comments) ? (item.comments as Array<Record<string, unknown>>) : [];
    return {
      number: Number(item.number) || input.issueNumber,
      title: String(item.title || ''),
      state: String(item.state || 'open').toLowerCase(),
      url: String(item.url || ''),
      author: typeof item.author === 'object' && item.author ? String((item.author as Record<string, unknown>).login || '') : '',
      labels: Array.isArray(item.labels)
        ? (item.labels as Array<Record<string, unknown>>).map((l) => ({ name: String(l.name || ''), color: typeof l.color === 'string' ? l.color : undefined })).filter((l) => l.name)
        : [],
      commentsCount: comments.length,
      updatedAt: String(item.updatedAt || ''),
      createdAt: String(item.createdAt || ''),
      bodyPreview: String(item.body || '').trim().slice(0, 240),
      body: String(item.body || ''),
      assignees: Array.isArray(item.assignees)
        ? (item.assignees as Array<Record<string, unknown>>).map((a) => String(a.login || '')).filter(Boolean)
        : [],
      comments: comments.map((c, idx) => ({
        id: String(c.id || idx),
        author: typeof c.author === 'object' && c.author ? String((c.author as Record<string, unknown>).login || '') : '',
        body: String(c.body || ''),
        createdAt: String(c.createdAt || ''),
      })),
    };
  },

  async commentOnIssue(input: { userId?: number; projectPath: string; issueNumber: number; body: string }): Promise<{ ok: true }> {
    const body = input.body.trim();
    if (!body) {
      throw new AppError('Comment body is required.', { code: 'ISSUE_COMMENT_REQUIRED', statusCode: 400 });
    }
    const token = resolveUserGitHubToken(input.userId);
    const ownerRepo = await resolveOriginOwnerRepo(input.projectPath);
    if (token && ownerRepo) {
      const octokit = new Octokit({ auth: token });
      await octokit.issues.createComment({
        owner: ownerRepo.owner,
        repo: ownerRepo.repo,
        issue_number: input.issueNumber,
        body,
      });
      return { ok: true };
    }
    await runGh(['issue', 'comment', String(input.issueNumber), '--body', body], input.projectPath, token);
    return { ok: true };
  },

  getExternalTrackerConfig(): ExternalTrackerConfig {
    const stored = readStoredTrackerConfig();
    return {
      linearApiKeyConfigured: Boolean(stored.linearApiKey),
      linearTeamKey: stored.linearTeamKey || '',
      jiraBaseUrl: stored.jiraBaseUrl || '',
      jiraEmail: stored.jiraEmail || '',
      jiraTokenConfigured: Boolean(stored.jiraToken),
      jiraProjectKey: stored.jiraProjectKey || '',
    };
  },

  updateExternalTrackerConfig(patch: Record<string, unknown>): ExternalTrackerConfig {
    const current = readStoredTrackerConfig();
    const next: StoredExternalTrackerConfig = { ...current };
    if (typeof patch.linearApiKey === 'string') {
      next.linearApiKey = patch.linearApiKey.trim() || undefined;
    }
    if (typeof patch.linearTeamKey === 'string') {
      next.linearTeamKey = patch.linearTeamKey.trim();
    }
    if (typeof patch.jiraBaseUrl === 'string') {
      next.jiraBaseUrl = validateJiraBaseUrl(patch.jiraBaseUrl);
    }
    if (typeof patch.jiraEmail === 'string') {
      next.jiraEmail = patch.jiraEmail.trim();
    }
    if (typeof patch.jiraToken === 'string') {
      next.jiraToken = patch.jiraToken.trim() || undefined;
    }
    if (typeof patch.jiraProjectKey === 'string') {
      next.jiraProjectKey = patch.jiraProjectKey.trim();
    }
    writeStoredTrackerConfig(next);
    return this.getExternalTrackerConfig();
  },

  async listExternalIssues(provider: 'linear' | 'jira', query?: string): Promise<ExternalIssueItem[]> {
    const stored = readStoredTrackerConfig();
    if (provider === 'linear') {
      if (!stored.linearApiKey) {
        throw new AppError('请先配置 Linear API Key。', { code: 'LINEAR_NOT_CONFIGURED', statusCode: 400 });
      }
      const gql = `query Issues($first: Int!) {
        issues(first: $first, orderBy: updatedAt) {
          nodes { id identifier title url description updatedAt state { name } labels { nodes { name } } }
        }
      }`;
      const res = await fetch('https://api.linear.app/graphql', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: stored.linearApiKey,
        },
        body: JSON.stringify({ query: gql, variables: { first: 25 } }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        throw new AppError(`Linear API 请求失败 (${res.status})`, { code: 'LINEAR_API_ERROR', statusCode: 502 });
      }
      const json = (await res.json()) as { data?: { issues?: { nodes?: Array<Record<string, unknown>> } } };
      const nodes = json.data?.issues?.nodes ?? [];
      const q = (query || '').trim().toLowerCase();
      return nodes
        .map((node) => ({
          provider: 'linear' as const,
          id: String(node.id || ''),
          identifier: String(node.identifier || ''),
          title: String(node.title || ''),
          state: String((node.state as { name?: string } | undefined)?.name || ''),
          url: String(node.url || ''),
          labels: (((node.labels as { nodes?: Array<{ name?: string }> } | undefined)?.nodes) || []).map((l) => String(l.name || '')).filter(Boolean),
          description: String(node.description || '').slice(0, 600),
          updatedAt: String(node.updatedAt || ''),
        }))
        .filter((item) => !q || item.title.toLowerCase().includes(q) || item.identifier.toLowerCase().includes(q));
    }

    if (!stored.jiraBaseUrl || !stored.jiraEmail || !stored.jiraToken) {
      throw new AppError('请先配置 Jira URL、邮箱与 API Token。', { code: 'JIRA_NOT_CONFIGURED', statusCode: 400 });
    }
    const safeJiraBaseUrl = validateJiraBaseUrl(stored.jiraBaseUrl);
    const jqlParts: string[] = [];
    if (stored.jiraProjectKey) jqlParts.push(`project = "${escapeJqlString(stored.jiraProjectKey)}"`);
    if (query?.trim()) jqlParts.push(`text ~ "${escapeJqlString(query.trim())}"`);
    const jql = `${jqlParts.length ? jqlParts.join(' AND ') + ' ' : ''}ORDER BY updated DESC`;
    const auth = Buffer.from(`${stored.jiraEmail}:${stored.jiraToken}`).toString('base64');
    const res = await fetch(`${safeJiraBaseUrl}/rest/api/3/search/jql`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${auth}`,
      },
      body: JSON.stringify({ jql, maxResults: 25, fields: ['summary', 'status', 'labels', 'updated'] }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new AppError(`Jira API 请求失败 (${res.status})`, { code: 'JIRA_API_ERROR', statusCode: 502 });
    }
    const json = (await res.json()) as { issues?: Array<{ id: string; key: string; fields?: Record<string, unknown> }> };
    return (json.issues ?? []).map((issue) => ({
      provider: 'jira' as const,
      id: issue.id,
      identifier: issue.key,
      title: String(issue.fields?.summary || ''),
      state: String((issue.fields?.status as { name?: string } | undefined)?.name || ''),
      url: `${stored.jiraBaseUrl}/browse/${issue.key}`,
      labels: Array.isArray(issue.fields?.labels) ? issue.fields.labels.map(String) : [],
      description: '',
      updatedAt: String(issue.fields?.updated || ''),
    }));
  },

  resetForTests(): void {
    memoryTrackerConfig = {};
  },
};
