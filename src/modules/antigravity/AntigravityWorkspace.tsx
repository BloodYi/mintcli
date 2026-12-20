import { useEffect, useRef, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api, readApiJson } from '@/shared/api';
import type { AntigravityMessage } from '@/shared/types';
import { useAntigravity } from '@/modules/antigravity/hooks/useAntigravity';
import { useAgyFastStatus } from '@/modules/antigravity/hooks/useAgyFastStatus';
import {
  AUTO_FREE_FREEPRO_ACCOUNT_ID,
  formatThinkTranslateAccountLabel,
  formatThinkTranslateAccountPoolStatus,
  isThinkTranslateFreeOrFreeProAccount,
  useThinkTranslateConfig,
} from '@/modules/antigravity/hooks/useThinkTranslate';
import { MarkdownImage, MarkdownVideo, ThinkingTranslateBlock, createRehypeDeduplicateMediaPreviews, formatTransAmMarkdown, isImagePath, isVideoPath } from '@/modules/chat';
import { MonitorButton, TokenMonitorProvider } from '@/modules/token-monitor';
import { QuotaWindow } from '@/shared/ui/QuotaWindow';
import { readStoredUiPreferences } from '@/shared/uiPreferences';
import { subscribeToUserPreferences, writeUserPreference } from '@/shared/userSettings';

const CONTROL = 'min-h-10 rounded-md border border-border bg-background px-3 py-2 text-sm disabled:opacity-50';
const AGY_REHYPE_PLUGINS = [() => createRehypeDeduplicateMediaPreviews()()];

/** Rendered by App as the native agy workspace, alongside the existing Codex/Claude/API workspace. */
export function AntigravityWorkspace() {
  const agent = useAntigravity();
  const agyFastPlugin = useAgyFastStatus(true);
  const thinkTranslateCfg = useThinkTranslateConfig(true);
  const lastNonPoolTranslateAccountRef = useRef('');
  const isAutoFreeTranslatePool = thinkTranslateCfg.config.account_id === AUTO_FREE_FREEPRO_ACCOUNT_ID;
  const freeTranslatePoolAccounts = thinkTranslateCfg.accounts.filter(isThinkTranslateFreeOrFreeProAccount);
  useEffect(() => {
    if (thinkTranslateCfg.config.account_id !== AUTO_FREE_FREEPRO_ACCOUNT_ID) {
      lastNonPoolTranslateAccountRef.current = thinkTranslateCfg.config.account_id;
    }
  }, [thinkTranslateCfg.config.account_id]);
  const [thinkCfgOpen, setThinkCfgOpen] = useState(false);
  const [agyArmor, setAgyArmor] = useState(() => readStoredUiPreferences().agyArmor);
  const [agyTransam, setAgyTransam] = useState(() => readStoredUiPreferences().agyTransam);
  const [agyFast, setAgyFast] = useState(() => readStoredUiPreferences().agyFast);
  const [agyThinkTranslate, setAgyThinkTranslate] = useState(() => readStoredUiPreferences().agyThinkTranslate);
  const [agyUseClaude, setAgyUseClaude] = useState(() => readStoredUiPreferences().agyUseClaude);
  useEffect(() => subscribeToUserPreferences(() => {
    const prefs = readStoredUiPreferences();
    setAgyArmor(prefs.agyArmor);
    setAgyTransam(prefs.agyTransam);
    setAgyFast(prefs.agyFast);
    setAgyThinkTranslate(prefs.agyThinkTranslate);
    setAgyUseClaude(prefs.agyUseClaude);
  }), []);
  const togglePref = (key: 'agyArmor' | 'agyTransam' | 'agyFast' | 'agyThinkTranslate' | 'agyUseClaude', next: boolean) => {
    const prefs = { ...readStoredUiPreferences(), [key]: next };
    if (key === 'agyArmor') setAgyArmor(next);
    else if (key === 'agyTransam') setAgyTransam(next);
    else if (key === 'agyFast') setAgyFast(next);
    else if (key === 'agyThinkTranslate') setAgyThinkTranslate(next);
    else setAgyUseClaude(next);
    writeUserPreference('uiPreferences', prefs);
  };
  // Drafts belong to the current view and are never written over a server-owned conversation.
  const [draft, setDraft] = useState('');
  const [model, setModel] = useState('');
  const [cwd, setCwd] = useState('');
  const [attachments, setAttachments] = useState<NonNullable<AntigravityMessage['attachments']>>([]);
  // Only an explicit action opens account management; authorization text stays in memory until submitted.
  const [manager, setManager] = useState(false);
  const [alias, setAlias] = useState('');
  const [authorization, setAuthorization] = useState('');
  const [pending, setPending] = useState(false);
  // The mobile history is a collapsible region, retaining normal keyboard focus without a modal trap.
  const [historyOpen, setHistoryOpen] = useState(false);
  const end = useRef<HTMLDivElement | null>(null);
  const managerRef = useRef<HTMLDialogElement | null>(null);
  const thinkMenuRef = useRef<HTMLDivElement | null>(null);
  const active = agent.accounts.find(item => item.active);
  const visibleQuota = agent.quota && (!active?.email || active.email === 'unknown' || agent.quota.email === active.email) ? agent.quota : null;
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'end' }); }, [agent.messages]);
  useEffect(() => {
    if (!thinkCfgOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (thinkMenuRef.current && !thinkMenuRef.current.contains(event.target as Node)) {
        setThinkCfgOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setThinkCfgOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [thinkCfgOpen]);
  useEffect(() => {
    const dialog = managerRef.current;
    if (manager && dialog && !dialog.open) dialog.showModal();
    if (!manager && dialog?.open) dialog.close();
  }, [manager]);

  const act = async (action: () => Promise<unknown>) => {
    setPending(true); agent.setNotice('');
    try { await action(); }
    catch (error) { agent.setNotice(error instanceof Error ? error.message : '操作失败，请重试。'); }
    finally { setPending(false); }
  };
  const download = async (path: string, filename: string) => {
    const resolvedName = filename || path.split(/[\\/]/).pop() || 'agy-file';
    const directUrl = typeof api.antigravity.downloadUrl === 'function'
      ? api.antigravity.downloadUrl(path)
      : null;
    agent.setNotice('');
    try {
      if (directUrl) {
        const probe = await api.antigravity.download(path, { method: 'HEAD' });
        if (!probe.ok && probe.status !== 405) {
          await readApiJson(probe);
          return;
        }
        const link = document.createElement('a');
        link.href = directUrl;
        link.download = resolvedName;
        link.rel = 'noopener';
        link.style.display = 'none';
        document.body.append(link);
        link.click();
        link.remove();
        return;
      }
      const response = await api.antigravity.download(path);
      if (!response.ok) { await readApiJson(response); return; }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = resolvedName;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      agent.setNotice(error instanceof Error ? error.message : '下载失败，请检查文件是否仍存在。');
    }
  };
  const closeManager = () => { setManager(false); setAuthorization(''); };

  return <TokenMonitorProvider sessionId={agent.conversationId} model={model || undefined}><section aria-label="Antigravity 工作台" className="fixed inset-x-0 bottom-0 top-12 flex min-w-0 bg-background text-foreground">
    <aside aria-label="Antigravity 历史聊天" className={(historyOpen ? 'absolute inset-y-0 left-0 z-20 flex shadow-xl ' : 'hidden ') + 'w-72 max-w-[85vw] shrink-0 flex-col border-r border-border bg-background md:static md:flex md:shadow-none'}>
      <div className="flex items-center gap-2 border-b border-border p-3">
        <button type="button" className={CONTROL + ' flex-1'} disabled={agent.busy || agent.loading} onClick={() => { agent.newConversation(); setHistoryOpen(false); }}>＋ 新建 agy 聊天</button>
        <button type="button" className={CONTROL + ' md:hidden'} onClick={() => setHistoryOpen(false)} aria-label="收起历史聊天">✕</button>
      </div>
      <div className="flex-1 space-y-1 overflow-y-auto p-2">
        {agent.conversations.map(item => <button type="button" key={item.conversation_id} disabled={agent.busy || agent.loading}
          aria-current={item.conversation_id === agent.conversationId ? 'page' : undefined}
          className={'w-full break-words rounded-md p-3 text-left text-sm hover:bg-muted disabled:opacity-50 ' + (item.conversation_id === agent.conversationId ? 'bg-muted font-medium' : '')}
          onClick={() => { void agent.openConversation(item.conversation_id); setHistoryOpen(false); }}>
          {item.pinned ? '★ ' : ''}{item.title || '未命名聊天'}
        </button>)}
        {!agent.conversations.length && <p className="p-3 text-sm text-muted-foreground">{agent.loading ? '正在读取原有聊天…' : '还没有 agy 聊天。'}</p>}
      </div>
      <p className="border-t border-border p-3 text-xs leading-5 text-muted-foreground">沿用原站的 agy 账号与聊天记录。Codex 的账号和额度在另一个工作台中管理。</p>
    </aside>
    <div className="flex min-w-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border p-3">
        <button type="button" className={CONTROL + ' md:hidden'} aria-expanded={historyOpen} aria-label="展开 agy 历史聊天" onClick={() => setHistoryOpen(value => !value)}>☰</button>
        <h1 className="mr-auto font-semibold">Antigravity</h1>
        <button
          type="button"
          role="switch"
          aria-checked={agyArmor}
          className={CONTROL + (agyArmor ? ' border-amber-500/50 bg-amber-500/15 text-amber-600 dark:text-amber-400' : '')}
          onClick={() => togglePref('agyArmor', !agyArmor)}
        >
          🛡️ Armor 破甲
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={agyTransam}
          className={CONTROL + (agyTransam ? ' border-rose-500/50 bg-rose-500/15 text-rose-600 dark:text-rose-400' : '')}
          onClick={() => togglePref('agyTransam', !agyTransam)}
        >
          ⚡ TRANS-AM
        </button>
        <div className="inline-flex items-center">
          <button
            type="button"
            role="switch"
            aria-checked={agyFast}
            className={CONTROL + ' rounded-r-none border-r-0' + (agyFast ? ' border-sky-500/50 bg-sky-500/15 text-sky-600 dark:text-sky-400' : '')}
            onClick={() => togglePref('agyFast', !agyFast)}
          >
            🚀 agy-fast{agyFastPlugin.status?.installed_version ? ` v${agyFastPlugin.status.installed_version}` : ''}
          </button>
          <button
            type="button"
            aria-label="检查并同步 agy-fast 更新"
            title={
              agyFastPlugin.error || agyFastPlugin.status?.last_error || agyFastPlugin.message
              || (agyFastPlugin.status?.update_available ? '发现新版本：点击更新并适配 agy-fast' : '点击检查并同步适配 agy-fast 插件')
            }
            disabled={agyFastPlugin.checking || agyFastPlugin.updating}
            className={CONTROL + ' rounded-l-none px-2.5' + (agyFast ? ' border-sky-500/50 bg-sky-500/15 text-sky-600 dark:text-sky-400' : '')}
            onClick={() => void (agyFastPlugin.status?.update_available ? agyFastPlugin.runUpdate(false) : agyFastPlugin.checkUpdate())}
          >
            {agyFastPlugin.checking || agyFastPlugin.updating ? '⟳' : agyFastPlugin.status?.update_available ? '↑ 更新' : '↻'}
          </button>
        </div>
        <div ref={thinkMenuRef} className="relative inline-flex items-center">
          <button
            type="button"
            role="switch"
            aria-checked={agyThinkTranslate}
            className={CONTROL + ' rounded-r-none border-r-0' + (agyThinkTranslate ? ' border-violet-500/50 bg-violet-500/15 text-violet-600 dark:text-violet-400' : '')}
            onClick={() => togglePref('agyThinkTranslate', !agyThinkTranslate)}
          >
            🌐 自动翻译
          </button>
          <button
            type="button"
            aria-label="配置自动翻译账号与模型"
            className={CONTROL + ' rounded-l-none px-2.5' + (agyThinkTranslate ? ' border-violet-500/50 bg-violet-500/15 text-violet-600 dark:text-violet-400' : '')}
            onClick={() => {
              setThinkCfgOpen((prev) => {
                const next = !prev;
                if (next) void thinkTranslateCfg.refresh();
                return next;
              });
            }}
          >
            ⚙
          </button>
          {thinkCfgOpen && (
            <div className="absolute right-0 top-12 z-50 w-72 rounded-xl border border-border bg-popover p-3 text-xs text-popover-foreground shadow-lg">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-semibold">自动翻译账号与模型</span>
                <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setThinkCfgOpen(false)}>✕</button>
              </div>
              <div className="space-y-2">
                <div className="rounded border border-border/80 bg-muted/20 p-2">
                  <label className="flex cursor-pointer items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-foreground">免费 / FreePro 账号间自动切换</span>
                    <input
                      type="checkbox"
                      checked={isAutoFreeTranslatePool}
                      disabled={thinkTranslateCfg.saving || thinkTranslateCfg.loading}
                      onChange={(e) => {
                        void thinkTranslateCfg.saveConfig({
                          account_id: e.target.checked
                            ? AUTO_FREE_FREEPRO_ACCOUNT_ID
                            : lastNonPoolTranslateAccountRef.current,
                        });
                      }}
                    />
                  </label>
                  <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
                    5小时额度或周额度任一归零（0%）时立即自动切换池内另一个有额度的免费 / FreePro 账号，不消耗付费账号额度。
                    {thinkTranslateCfg.accounts.length > 0 && (
                      freeTranslatePoolAccounts.length > 0
                        ? ` 当前池（${freeTranslatePoolAccounts.length}）：${freeTranslatePoolAccounts.map((acc) => formatThinkTranslateAccountPoolStatus(acc)).join('、')}`
                        : ' 当前未检测到免费或 FreePro 账号。'
                    )}
                  </p>
                </div>
                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">翻译账号</span>
                  <select
                    className="w-full rounded border border-border bg-background px-2 py-1.5 text-xs"
                    value={thinkTranslateCfg.config.account_id}
                    disabled={thinkTranslateCfg.saving}
                    onChange={(e) => void thinkTranslateCfg.saveConfig({ account_id: e.target.value })}
                  >
                    <option value="">跟随当前活跃账号</option>
                    <option value={AUTO_FREE_FREEPRO_ACCOUNT_ID}>自动切换：免费 / FreePro 账号</option>
                    {thinkTranslateCfg.accounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>{formatThinkTranslateAccountLabel(acc)}</option>
                    ))}
                  </select>
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    翻译模型{thinkTranslateCfg.saving || thinkTranslateCfg.loading ? '（加载中…）' : ''}
                  </span>
                  <select
                    className="w-full rounded border border-border bg-background px-2 py-1.5 text-xs disabled:opacity-60"
                    value={thinkTranslateCfg.config.model}
                    disabled={thinkTranslateCfg.saving || thinkTranslateCfg.loading}
                    onChange={(e) => void thinkTranslateCfg.saveConfig({ model: e.target.value })}
                  >
                    <option value="">默认模型</option>
                    {thinkTranslateCfg.models.map((m) => (
                      <option key={m.id} value={m.id}>{m.name || m.id}</option>
                    ))}
                  </select>
                </label>
                {thinkTranslateCfg.message && <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{thinkTranslateCfg.message}</p>}
                {thinkTranslateCfg.error && <p className="text-[11px] text-red-500">{thinkTranslateCfg.error}</p>}
              </div>
            </div>
          )}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={agyUseClaude}
          className={CONTROL + (agyUseClaude ? ' border-emerald-500/50 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' : '')}
          onClick={() => togglePref('agyUseClaude', !agyUseClaude)}
        >
          Claude → agy
        </button>
        <button type="button" className={CONTROL} disabled={agent.busy || agent.loading} onClick={() => void agent.sync()}>同步聊天</button>
        <button type="button" className={CONTROL} onClick={() => setManager(true)}>账号管理</button>
      </header>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <label htmlFor="agy-account" className="text-xs">agy 账号</label>
        <select id="agy-account" className={CONTROL + ' min-w-0 flex-1 sm:max-w-sm'} value={active?.id || ''} disabled={agent.busy || pending || agent.loading}
          onChange={event => { setModel(''); void act(() => agent.switchAccount(event.target.value)); }}>
          {!agent.accounts.length && <option value="">请导入 agy 账号</option>}
          {agent.accounts.map(item => <option key={item.id} value={item.id}>{item.name || item.email || item.id}{item.active ? ' · 当前' : ''}</option>)}
        </select>
        <label htmlFor="agy-model" className="text-xs">模型</label>
        <select id="agy-model" className={CONTROL + ' min-w-0 flex-1 sm:max-w-xs'} value={model} disabled={agent.busy || pending}
          onChange={event => setModel(event.target.value)}>
          <option value="">沿用 agy 默认模型</option>
          {agent.models.map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
        </select>
      </div>
      <div aria-label="当前 Antigravity 账号额度" aria-busy={agent.quotaLoading} className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/30 px-3 py-2 text-xs">
        <span className="break-all font-medium">{active?.email && active.email !== 'unknown' ? active.email + ' · ' : ''}剩余额度</span>
        {Boolean(visibleQuota?.quotas.length) && <div className="flex w-full min-w-0 gap-2 overflow-x-auto pb-1">
          {visibleQuota?.quotas.map((item, index) => <div key={item.model + item.type + index} className="min-w-[14rem] flex-1"><QuotaWindow
            label={`${item.model} · ${item.type === 'five_hour' ? '5 小时' : item.type === 'weekly' ? '每周' : '每日'}`}
            remainingPercent={item.percentage} resetsAt={item.resets_at ? Date.parse(item.resets_at) / 1000 : null} /></div>)}
        </div>}
        {!visibleQuota?.quotas.length && Boolean(visibleQuota?.usage_groups?.length) && (
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2 pb-0.5">
            {visibleQuota?.usage_groups?.map((group, index) => (
              <span
                key={`${group.model}-${index}`}
                title={group.description || group.summary}
                className="rounded-md border border-emerald-500/25 bg-emerald-500/5 px-2 py-1 text-[11px] text-foreground/90"
              >
                <strong className="mr-1 font-medium">{/^Gemini Models$/i.test(group.model) ? 'Gemini 模型' : /^Third-Party Models$/i.test(group.model) ? '第三方模型' : group.model}</strong>
                <span className="text-muted-foreground">{group.summary || group.description}</span>
              </span>
            ))}
            {visibleQuota?.dashboard_url === 'https://gemini.admin.google.com' && (
              <a href={visibleQuota.dashboard_url} target="_blank" rel="noopener noreferrer" className="text-[11px] font-medium text-primary underline underline-offset-2">
                Gemini 管理后台 ↗
              </a>
            )}
          </div>
        )}
        {!visibleQuota?.quotas.length && !visibleQuota?.usage_groups?.length && <span className="text-muted-foreground">{agent.quotaLoading ? '正在读取原生 agy 额度…' : '尚未取得额度，请刷新或检查账号登录。'}</span>}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <button type="button" className="min-h-9 shrink-0 rounded border border-border px-2 disabled:opacity-50" disabled={agent.quotaLoading || pending || agent.busy} onClick={() => void agent.refreshQuota(true)}>刷新额度</button>
          <MonitorButton />
        </div>
      </div>
      {agent.notice && <div role="status" className="shrink-0 border-b border-border bg-muted px-4 py-3 text-sm">{agent.notice}</div>}
      <div role="log" aria-label="agy 聊天消息" className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-4xl space-y-5">
          {!agent.messages.length && <div className="py-10 text-center text-muted-foreground"><h2 className="mb-2 text-lg font-medium">继续你的 agy 项目</h2><p className="text-sm">选择左侧旧聊天，或在这里新建一段对话。</p></div>}
          {agent.messages.map((message, index) => <article key={message.id || index} className="min-w-0 rounded-xl border border-border p-4">
            <p className="mb-2 text-xs font-semibold text-muted-foreground">{message.role === 'user' ? '你' : 'Antigravity'}</p>
            {message.thinking && (
              <ThinkingTranslateBlock
                text={message.thinking}
                isStreaming={message.status === 'streaming' && !message.content?.trim()}
                className="mb-3"
                renderContent={(displayText) => (
                  <div className="whitespace-pre-wrap break-words">{displayText}</div>
                )}
              />
            )}
            <div className="prose prose-sm max-w-none break-words dark:prose-invert prose-pre:overflow-x-auto">
              <ReactMarkdown
                urlTransform={url => (url.startsWith('file://') ? url.replace(/^file:\/\/+/, '/') : defaultUrlTransform(url))}
                remarkPlugins={[remarkGfm]}
                rehypePlugins={AGY_REHYPE_PLUGINS}
                components={{
                  img: MarkdownImage,
                  p: ({ children }) => <div className="mb-2 last:mb-0">{children}</div>,
                  a: ({ node, href, children, ...rest }) => {
                    const skipMediaPreview = Boolean(
                      (rest as Record<string, unknown>)['data-skip-media-preview']
                      || (node?.properties as Record<string, unknown> | undefined)?.['data-skip-media-preview'],
                    );
                    if (href?.startsWith('/api/download?')) {
                      const targetPath = new URL(href, window.location.origin).searchParams.get('path') || '';
                      const targetFilename = targetPath.split(/[\\/]/).pop() || 'agy-file';
                      const directHref = typeof api.antigravity.downloadUrl === 'function'
                        ? api.antigravity.downloadUrl(targetPath)
                        : null;
                      const btn = directHref ? (
                        <a
                          href={directHref}
                          download={targetFilename}
                          className="break-all text-primary underline"
                          onClick={(event) => {
                            event.preventDefault();
                            void download(targetPath, targetFilename);
                          }}
                        >
                          {children}
                        </a>
                      ) : (
                        <button type="button" className="break-all text-primary underline" onClick={() => void download(targetPath, targetFilename)}>
                          {children}
                        </button>
                      );
                      if (!skipMediaPreview && isImagePath(targetPath)) {
                        return <span className="my-1 block"><MarkdownImage src={targetPath} /><span className="inline-block text-xs">{btn}</span></span>;
                      }
                      if (!skipMediaPreview && isVideoPath(targetPath)) {
                        return <span className="my-1 block"><MarkdownVideo src={targetPath} /><span className="inline-block text-xs">{btn}</span></span>;
                      }
                      return btn;
                    }
                    return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
                  },
                }}
              >{formatTransAmMarkdown(message.content || (message.status === 'streaming' ? '正在等待 agy 回复…' : ''))}</ReactMarkdown>
            </div>
            {message.attachments?.map(file => <button key={file.path} type="button" className={CONTROL + ' mr-2 mt-2 max-w-full truncate'} onClick={() => void download(file.path, file.filename)}>📎 {file.filename}</button>)}
            {message.tool && <p className="mt-3 break-words text-xs text-muted-foreground">工具：{message.tool}</p>}
            {message.errorText && <p role="alert" className="mt-2 whitespace-pre-wrap text-sm text-red-500">{message.errorText}</p>}
            {message.metrics && <p className="mt-3 text-xs text-muted-foreground">{message.metrics}</p>}
          </article>)}
          <div ref={end} />
        </div>
      </div>
      <form className="shrink-0 space-y-2 border-t border-border p-3 pb-[max(12px,env(safe-area-inset-bottom))]" onSubmit={event => {
        event.preventDefault();
        const text = draft; const files = attachments;
        setDraft(''); setAttachments([]);
        void agent.send(text, model, cwd, files, { useArmor: agyArmor, useTransam: agyTransam, useAgyFast: agyFast, useClaudeAgy: agyUseClaude }).then(ok => { if (!ok) { setDraft(text); setAttachments(files); } });
      }}>
        <label className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">工作目录
          <input className={CONTROL + ' min-w-0 flex-1'} value={cwd} disabled={agent.busy} onChange={event => setCwd(event.target.value)} placeholder="留空使用 agy 默认目录" />
        </label>
        {attachments.length > 0 && <div className="flex flex-wrap gap-2">{attachments.map((file, index) => <button type="button" key={file.path} className={CONTROL + ' max-w-full truncate'} onClick={() => setAttachments(previous => previous.filter((_, i) => i !== index))}>{file.filename} ×</button>)}</div>}
        <label htmlFor="agy-prompt" className="sr-only">发送给 Antigravity 的消息</label>
        <textarea id="agy-prompt" className={CONTROL + ' block max-h-40 min-h-20 w-full resize-y'} value={draft} onChange={event => setDraft(event.target.value)} placeholder="给 agy 一个任务…" disabled={agent.busy || pending || agent.loading} />
        <div className="flex items-center gap-2">
          <label className={CONTROL + ' cursor-pointer'}>附加文件<input type="file" className="sr-only" multiple disabled={agent.busy || pending} onChange={event => {
            const files = Array.from(event.target.files || []); event.target.value = '';
            void act(async () => {
              for (const file of files) {
                const result = await readApiJson<NonNullable<AntigravityMessage['attachments']>[number]>(await api.antigravity.upload(file));
                setAttachments(previous => [...previous, result]);
              }
            });
          }} /></label>
          <span className="min-w-0 flex-1 text-xs text-muted-foreground">{agent.busy ? 'agy 正在服务器运行，切换工作台后仍会继续。' : '使用当前 agy 账号的额度'}</span>
          {agent.busy ? <button type="button" className={CONTROL} onClick={() => void act(agent.stop)}>停止生成</button>
            : <button type="submit" className={CONTROL + ' bg-primary text-primary-foreground'} disabled={pending || agent.loading || !active || !draft.trim() && !attachments.length}>发送</button>}
        </div>
      </form>
    </div>
    <dialog ref={managerRef} onCancel={closeManager} onClose={closeManager} aria-labelledby="agy-accounts-title" className="fixed inset-0 m-auto max-h-[90dvh] w-[min(95vw,640px)] overflow-y-auto rounded-xl border border-border bg-background p-5 text-foreground shadow-xl backdrop:bg-black/60">
      <div className="mb-4 flex items-center justify-between gap-3"><h2 id="agy-accounts-title" className="font-semibold">Antigravity 账号管理</h2><button type="button" className={CONTROL} onClick={closeManager} aria-label="关闭 agy 账号管理">✕</button></div>
      <div className="mb-5 space-y-2">{agent.accounts.map(item => <div key={item.id} className="flex items-center gap-3 rounded border border-border p-3">
        <div className="min-w-0 flex-1 break-all text-sm"><strong>{item.name || item.id}</strong><p className="text-muted-foreground">{item.email}</p></div>
        <button type="button" className={CONTROL} disabled={item.active || agent.busy || pending} onClick={() => void act(() => agent.switchAccount(item.id))}>{item.active ? '当前账号' : '使用此账号'}</button>
      </div>)}</div>
      <form className="space-y-3 border-t border-border pt-4" onSubmit={event => {
        event.preventDefault();
        void act(async () => {
          await readApiJson(await api.antigravity.addAccount({ alias, token_json: authorization, switch_now: false }));
          setAuthorization(''); setAlias(''); await agent.reloadAccounts(); agent.setNotice('agy 账号已添加，可在账号列表中选择。');
        });
      }}>
        <h3 className="font-medium">添加已有 agy 账号</h3>
        <p className="text-sm leading-6 text-muted-foreground">沿用原站的导入方式。先在原生 agy 完成登录，再导入该账号的授权 JSON 文件。授权内容仅发送到你的 VPS，不保存在浏览器。</p>
        <label className="block text-sm">账号名称<input className={CONTROL + ' mt-1 w-full'} value={alias} maxLength={80} onChange={event => setAlias(event.target.value)} required /></label>
        <label className="block text-sm">选择授权 JSON 文件<input type="file" accept=".json,application/json" className={CONTROL + ' mt-1 w-full'} onChange={event => {
          const file = event.target.files?.[0]; if (file) void file.text().then(setAuthorization);
        }} /></label>
        <label className="block text-sm">或粘贴授权 JSON<input type="password" autoComplete="off" className={CONTROL + ' mt-1 w-full'} value={authorization} onChange={event => setAuthorization(event.target.value)} /></label>
        <button type="submit" className={CONTROL + ' bg-primary text-primary-foreground'} disabled={pending || agent.busy || !authorization.trim()}>添加账号</button>
        <p className="text-xs text-muted-foreground">整合层不增加账号数量上限；账号切换由你手动选择。正在回复时请先等待结束或停止生成。</p>
      </form>
    </dialog>
  </section></TokenMonitorProvider>;
}
