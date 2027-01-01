import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  FileCode2,
  FolderKanban,
  Languages,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
} from 'lucide-react';

import { api } from '@/shared/api';
import type { LLMProvider, ProviderSkill, SkillsProvider, SkillsScope } from '@/shared/types';
import { Badge, Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';
import ProviderSkills from '@/modules/skills/ProviderSkills';
import { useSkillTranslations } from '@/modules/skills/hooks/useSkillTranslations';

type WorkspaceSkillsPanelProps = {
  selectedProject: { projectId: string; displayName?: string; path?: string; fullPath?: string } | null;
  activeProvider: LLMProvider;
  onFileOpen?: (filePath: string) => void;
  onOpenChat?: () => void;
};

type AgentFilter = 'all' | SkillsProvider;
type ScopeFilter = 'all' | 'user' | 'project' | 'system';

type AggregatedSkill = {
  key: string;
  name: string;
  description: string;
  command: string;
  scope: SkillsScope;
  sourcePath: string;
  providers: SkillsProvider[];
  commandsByProvider: Partial<Record<SkillsProvider, string>>;
  isRea: boolean;
};

const ALL_PROVIDERS: SkillsProvider[] = ['claude', 'codex', 'antigravity', 'cursor', 'opencode'];

const PROVIDER_LABELS: Record<SkillsProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  opencode: 'OpenCode',
};

const PROVIDER_BADGE_STYLES: Record<SkillsProvider, string> = {
  claude: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  codex: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  antigravity: 'border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300',
  cursor: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  opencode: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
};

const SCOPE_LABELS: Record<SkillsScope, string> = {
  user: '用户安装',
  plugin: '插件',
  repo: '仓库',
  project: '项目',
  admin: '管理员',
  system: '系统内置',
};

const SCOPE_PRIORITY: Record<SkillsScope, number> = {
  user: 0,
  plugin: 1,
  repo: 2,
  project: 3,
  admin: 4,
  system: 5,
};

const SCOPE_BADGE_STYLES: Record<SkillsScope, string> = {
  user: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  plugin: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  repo: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  project: 'border-orange-500/30 bg-orange-500/10 text-orange-700 dark:text-orange-300',
  admin: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
  system: 'border-slate-500/30 bg-slate-500/10 text-slate-600 dark:text-slate-300',
};

const isReaSkillName = (name: string): boolean => {
  const normalized = name.trim().toLowerCase();
  return normalized === 'reverse-engineer-anything' || normalized.includes('binary compatibility') || normalized === 'rea';
};

const normalizeScopeGroup = (scope: SkillsScope): Exclude<ScopeFilter, 'all'> => {
  if (scope === 'user' || scope === 'plugin' || scope === 'admin') return 'user';
  if (scope === 'project' || scope === 'repo') return 'project';
  return 'system';
};

async function fetchSkillsForProvider(provider: SkillsProvider, workspacePath?: string): Promise<ProviderSkill[]> {
  try {
    const response = await api.providers.skills(provider, workspacePath ? { workspacePath } : {});
    if (!response.ok) return [];
    const payload = (await response.json()) as {
      success?: boolean;
      data?: { skills?: Array<Partial<ProviderSkill>> };
    };
    const rawSkills = payload?.data?.skills ?? [];
    return rawSkills
      .filter((item): item is Partial<ProviderSkill> & { name: string } => typeof item.name === 'string' && item.name.trim().length > 0)
      .map((item) => ({
        provider,
        name: item.name.trim(),
        description: typeof item.description === 'string' ? item.description.trim() : '',
        command: typeof item.command === 'string' && item.command.trim()
          ? item.command.trim()
          : `${provider === 'codex' ? '$' : '/'}${item.name.trim()}`,
        scope: (item.scope ?? 'user') as SkillsScope,
        sourcePath: typeof item.sourcePath === 'string' ? item.sourcePath : '',
        pluginName: item.pluginName,
        pluginId: item.pluginId,
      }));
  } catch {
    return [];
  }
}

export default function WorkspaceSkillsPanel({
  selectedProject,
  activeProvider,
  onFileOpen,
  onOpenChat,
}: WorkspaceSkillsPanelProps) {
  const [skillsByProvider, setSkillsByProvider] = useState<Record<SkillsProvider, ProviderSkill[]>>({
    claude: [],
    codex: [],
    antigravity: [],
    cursor: [],
    opencode: [],
  });
  const [isLoading, setIsLoading] = useState(true);
  const [agentFilter, setAgentFilter] = useState<AgentFilter>('all');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [manageDialogOpen, setManageDialogOpen] = useState(false);
  const [manageProvider, setManageProvider] = useState<SkillsProvider>(activeProvider);

  const workspacePath = selectedProject?.fullPath || selectedProject?.path || undefined;

  const loadAllSkills = useCallback(async () => {
    setIsLoading(true);
    try {
      const results = await Promise.all(
        ALL_PROVIDERS.map(async (provider) => [provider, await fetchSkillsForProvider(provider, workspacePath)] as const),
      );
      const next: Record<SkillsProvider, ProviderSkill[]> = {
        claude: [],
        codex: [],
        antigravity: [],
        cursor: [],
        opencode: [],
      };
      for (const [provider, list] of results) {
        next[provider] = list;
      }
      setSkillsByProvider(next);
    } finally {
      setIsLoading(false);
    }
  }, [workspacePath]);

  useEffect(() => {
    void loadAllSkills();
  }, [loadAllSkills]);

  useEffect(() => {
    setManageProvider(agentFilter === 'all' ? activeProvider : agentFilter);
  }, [activeProvider, agentFilter]);

  const providerCounts = useMemo(() => {
    const counts: Record<AgentFilter, number> = {
      all: 0,
      claude: 0,
      codex: 0,
      antigravity: 0,
      cursor: 0,
      opencode: 0,
    };
    const uniqueNames = new Set<string>();
    for (const provider of ALL_PROVIDERS) {
      const seenForProvider = new Set<string>();
      for (const skill of skillsByProvider[provider]) {
        const norm = skill.name.toLowerCase();
        seenForProvider.add(`${norm}:${skill.scope}`);
        uniqueNames.add(`${norm}:${normalizeScopeGroup(skill.scope)}`);
      }
      counts[provider] = seenForProvider.size;
    }
    counts.all = uniqueNames.size;
    return counts;
  }, [skillsByProvider]);

  const allUnfilteredSkills = useMemo(() => {
    const targetProviders = agentFilter === 'all' ? ALL_PROVIDERS : [agentFilter];
    const map = new Map<string, AggregatedSkill>();

    for (const provider of targetProviders) {
      for (const skill of skillsByProvider[provider]) {
        const normalizedName = skill.name.toLowerCase();
        const scopeGroup = normalizeScopeGroup(skill.scope);
        const key = agentFilter === 'all' ? `${normalizedName}:${scopeGroup}` : `${provider}:${normalizedName}:${skill.scope}`;
        const existing = map.get(key);
        if (!existing) {
          map.set(key, {
            key,
            name: skill.name,
            description: skill.description,
            command: skill.command,
            scope: skill.scope,
            sourcePath: skill.sourcePath,
            providers: [provider],
            commandsByProvider: { [provider]: skill.command },
            isRea: isReaSkillName(skill.name),
          });
        } else {
          if (!existing.providers.includes(provider)) {
            existing.providers.push(provider);
          }
          existing.commandsByProvider[provider] = skill.command;
          if (!existing.description && skill.description) {
            existing.description = skill.description;
          }
          if (SCOPE_PRIORITY[skill.scope] < SCOPE_PRIORITY[existing.scope]) {
            existing.scope = skill.scope;
            existing.sourcePath = skill.sourcePath;
          }
        }
      }
    }

    return Array.from(map.values());
  }, [agentFilter, skillsByProvider]);

  const translatableItems = useMemo(
    () =>
      allUnfilteredSkills.map((item) => ({
        key: item.key,
        name: item.name,
        description: item.description,
      })),
    [allUnfilteredSkills],
  );

  const {
    langMode,
    setLangMode,
    translatingCount,
    getTranslation,
    isShowingOriginal,
    toggleItemOriginal,
  } = useSkillTranslations(translatableItems);

  const aggregatedSkills = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return allUnfilteredSkills
      .filter((item) => {
        if (scopeFilter !== 'all' && normalizeScopeGroup(item.scope) !== scopeFilter) {
          return false;
        }
        if (!query) return true;
        const tr = getTranslation(item.name, item.description);
        return [
          item.name,
          item.description,
          tr?.titleZh ?? '',
          tr?.descriptionZh ?? '',
          item.command,
          item.sourcePath,
          ...item.providers.map((p) => PROVIDER_LABELS[p]),
        ].some((value) => value.toLowerCase().includes(query));
      })
      .sort((a, b) => {
        if (a.isRea !== b.isRea) return a.isRea ? -1 : 1;
        const scopeDiff = SCOPE_PRIORITY[a.scope] - SCOPE_PRIORITY[b.scope];
        if (scopeDiff !== 0) return scopeDiff;
        if (a.providers.length !== b.providers.length) return b.providers.length - a.providers.length;
        return a.name.localeCompare(b.name);
      });
  }, [allUnfilteredSkills, getTranslation, scopeFilter, searchQuery]);

  const reaSkill = useMemo(
    () => aggregatedSkills.find((item) => item.isRea) ?? null,
    [aggregatedSkills],
  );

  const handleCopyCommand = useCallback((skill: AggregatedSkill) => {
    const preferredProvider = agentFilter === 'all' ? activeProvider : agentFilter;
    const command = skill.commandsByProvider[preferredProvider] || skill.command;
    void navigator.clipboard?.writeText(command);
    setCopiedKey(skill.key);
    window.setTimeout(() => {
      setCopiedKey((current) => (current === skill.key ? null : current));
    }, 1500);
  }, [activeProvider, agentFilter]);

  const handleUseInChat = useCallback((skill: AggregatedSkill) => {
    const preferredProvider = agentFilter === 'all' ? activeProvider : agentFilter;
    const command = skill.commandsByProvider[preferredProvider] || skill.command;
    void navigator.clipboard?.writeText(command);
    onOpenChat?.();
  }, [activeProvider, agentFilter, onOpenChat]);

  const currentProjects = useMemo(
    () => (selectedProject
      ? [{
          projectId: selectedProject.projectId,
          displayName: selectedProject.displayName || selectedProject.projectId,
          path: selectedProject.path,
          fullPath: selectedProject.fullPath,
        }]
      : []),
    [selectedProject],
  );

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <div className="shrink-0 border-b border-border/60 bg-background/95 px-4 py-3 backdrop-blur">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-foreground">工作区技能库</h2>
                <Badge variant="outline" className="text-[11px] font-normal">
                  {providerCounts.all} 个技能
                </Badge>
                {reaSkill && (
                  <Badge className="border border-emerald-500/30 bg-emerald-500/15 text-[11px] text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300">
                    REA 已就绪 · {reaSkill.providers.length}/5 Agent
                  </Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                统一查看、检索与调用所有 Agent 已安装的技能（含 REA、项目技能与系统内置技能）
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {translatingCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin" />
                自动翻译 {translatingCount} 项…
              </span>
            )}
            <div
              role="group"
              aria-label="技能说明语言切换"
              className="inline-flex items-center rounded-lg border border-border/60 bg-muted/40 p-0.5"
            >
              <button
                type="button"
                onClick={() => setLangMode('zh')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors',
                  langMode === 'zh'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <Languages className="h-3 w-3" />
                中文
              </button>
              <button
                type="button"
                onClick={() => setLangMode('original')}
                className={cn(
                  'rounded-md px-2 py-1 text-xs font-medium transition-colors',
                  langMode === 'original'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                原文
              </button>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              onClick={() => void loadAllSkills()}
              disabled={isLoading}
            >
              <RefreshCw className={cn('h-3.5 w-3.5', isLoading && 'animate-spin')} />
              刷新
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              onClick={() => setManageDialogOpen(true)}
            >
              <Plus className="h-3.5 w-3.5" />
              上传 / 管理
            </Button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1 max-w-sm">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="搜索技能名称、命令、描述或路径…"
              className="h-8 pl-8 text-xs"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border/60 bg-muted/40 p-0.5">
            {(['all', ...ALL_PROVIDERS] as AgentFilter[]).map((item) => {
              const active = agentFilter === item;
              return (
                <button
                  key={item}
                  type="button"
                  onClick={() => setAgentFilter(item)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                    active
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {item === 'all' ? '全部 Agent' : PROVIDER_LABELS[item]}
                  <span className="ml-1 text-[10px] opacity-70">{providerCounts[item]}</span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1 rounded-lg border border-border/60 bg-muted/40 p-0.5">
            {([
              { id: 'all', label: '全部来源' },
              { id: 'user', label: '用户安装' },
              { id: 'project', label: '项目' },
              { id: 'system', label: '系统内置' },
            ] as const).map((item) => {
              const active = scopeFilter === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setScopeFilter(item.id)}
                  className={cn(
                    'rounded-md px-2 py-1 text-xs font-medium transition-colors',
                    active
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {isLoading ? (
          <div className="flex h-48 items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在扫描各 Agent 技能目录…
          </div>
        ) : aggregatedSkills.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 bg-muted/20 p-6 text-center">
            <FolderKanban className="h-6 w-6 text-muted-foreground" />
            <p className="text-sm font-medium text-foreground">未找到匹配的技能</p>
            <p className="text-xs text-muted-foreground">
              尝试清空搜索关键词或切换 Agent / 来源筛选，或点击右上角“上传 / 管理”添加新技能。
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {aggregatedSkills.map((skill) => {
              const preferredProvider = agentFilter === 'all' ? activeProvider : agentFilter;
              const displayCommand = skill.commandsByProvider[preferredProvider] || skill.command;
              const isCopied = copiedKey === skill.key;
              const translation = getTranslation(skill.name, skill.description);
              const showOriginal = isShowingOriginal(skill.key) || !translation;
              const displayTitle = !showOriginal && translation?.titleZh ? translation.titleZh : skill.name;
              const displayDescription = !showOriginal && translation?.descriptionZh
                ? translation.descriptionZh
                : (skill.description || '无描述信息，点击下方“查看 SKILL.md”阅读完整说明。');

              return (
                <div
                  key={skill.key}
                  className={cn(
                    'group flex flex-col justify-between rounded-xl border p-3.5 transition-all',
                    skill.isRea
                      ? 'border-emerald-500/40 bg-emerald-500/[0.04] shadow-sm hover:border-emerald-500/60'
                      : 'border-border/70 bg-card hover:border-border hover:shadow-sm',
                  )}
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <h3 className="truncate text-sm font-semibold text-foreground" title={skill.name}>
                            {displayTitle}
                          </h3>
                          {skill.isRea && (
                            <Badge className="border border-emerald-500/30 bg-emerald-500/15 px-1.5 py-0 text-[10px] text-emerald-700 dark:text-emerald-300">
                              REA
                            </Badge>
                          )}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <code className="inline-block rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                            {displayCommand}
                          </code>
                          {!showOriginal && translation?.titleZh && (
                            <span className="truncate font-mono text-[10px] text-muted-foreground/80">
                              {skill.name}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {translation && (
                          <button
                            type="button"
                            onClick={() => toggleItemOriginal(skill.key)}
                            className="rounded border border-border/60 px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                            title={showOriginal ? '切换为中文译文' : '查看原版英文'}
                          >
                            {showOriginal ? '译文' : '原文'}
                          </button>
                        )}
                        <Badge
                          variant="outline"
                          className={cn('shrink-0 text-[10px] font-medium', SCOPE_BADGE_STYLES[skill.scope])}
                        >
                          {SCOPE_LABELS[skill.scope]}
                        </Badge>
                      </div>
                    </div>

                    <p className="mt-2 line-clamp-3 text-xs leading-relaxed text-muted-foreground">
                      {displayDescription}
                    </p>
                  </div>

                  <div className="mt-3 space-y-2.5 border-t border-border/50 pt-2.5">
                    <div className="flex flex-wrap items-center gap-1">
                      {skill.providers.map((provider) => (
                        <span
                          key={provider}
                          className={cn(
                            'inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium',
                            PROVIDER_BADGE_STYLES[provider],
                          )}
                        >
                          {PROVIDER_LABELS[provider]}
                        </span>
                      ))}
                    </div>

                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 gap-1 px-2 text-[11px]"
                          onClick={() => handleCopyCommand(skill)}
                        >
                          {isCopied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                          {isCopied ? '已复制' : '复制命令'}
                        </Button>
                        {skill.sourcePath && onFileOpen && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 gap-1 px-2 text-[11px]"
                            onClick={() => onFileOpen(skill.sourcePath)}
                          >
                            <FileCode2 className="h-3 w-3" />
                            SKILL.md
                          </Button>
                        )}
                      </div>

                      {onOpenChat && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 gap-1 px-2 text-[11px]"
                          onClick={() => handleUseInChat(skill)}
                        >
                          <MessageSquare className="h-3 w-3" />
                          去使用
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Dialog
        open={manageDialogOpen}
        onOpenChange={(open) => {
          setManageDialogOpen(open);
          if (!open) {
            void loadAllSkills();
          }
        }}
      >
        <DialogContent className="flex max-h-[85vh] max-w-3xl flex-col overflow-hidden p-0">
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <DialogTitle className="text-base font-semibold">上传与管理 Agent 技能</DialogTitle>
            <div className="flex items-center gap-1 rounded-lg border border-border/60 bg-muted/40 p-0.5 mr-6">
              {ALL_PROVIDERS.filter((provider) => provider !== 'opencode').map((provider) => (
                <button
                  key={provider}
                  type="button"
                  onClick={() => setManageProvider(provider)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                    manageProvider === provider
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {PROVIDER_LABELS[provider]}
                </button>
              ))}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            <ProviderSkills
              selectedProvider={manageProvider === 'opencode' ? 'claude' : manageProvider}
              currentProjects={currentProjects}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
