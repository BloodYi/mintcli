import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { X, RefreshCw } from 'lucide-react';

import { useAuth } from '@/modules/auth';
import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type {
  AgentConnectionsCatalog,
  MonitorSessionsPayload,
  Project,
  ProjectSession,
  ScheduledMessage,
} from '@/shared/types';
import { summarizeMonitorCost, summarizeMonitorSessionCost } from '@/shared/utils';
import TaskReply, { DraftRecovery } from '@/modules/project-workspace/TaskReply';
import ReviewCycle from '@/modules/project-workspace/ReviewCycle';
import SessionDesk from '@/modules/project-workspace/SessionDesk';
import { Comparison } from '@/modules/project-workspace/Comparison';

type Run = {
  sessionId: string;
  provider: string;
  startedAt: number;
  statusText?: string;
  canInterrupt?: boolean;
  background?: boolean;
};
type Queue = { scope: string; queuedMessage?: { content?: string } };
type Checkpoint = { id: string; time: string; hash: string };
type WindowInfo = { bucket: string; model?: string; type?: string; note?: string; remainingPercent: number | null; resetsAt?: number };
const TABS = ['任务', '分屏', '账号', '用量', '双账号协作', '并排对比', '模板', '检查点', '诊断'] as const;
const LABELS = { pending: '定时', processing: '执行中', failed: '失败', sent: '已完成', cancelled: '已取消' };
const BUTTON =
  'rounded-lg border border-border bg-background px-3 py-2 text-xs hover:bg-accent disabled:opacity-50';
const CARD = 'space-y-2 rounded-xl border border-border bg-background p-3 break-words';
const FIELD = 'min-w-0 rounded-lg border border-border bg-background p-2 text-sm';
const DEFAULT_TEMPLATES = [
  '检查本项目最近的修改，列出潜在回归和验证步骤。',
  '先复现问题，再做最小修复，运行相关测试并总结改动。',
  '整理当前会话的结论、未解决问题和下一步。',
];

async function json<T>(response: Promise<Response>) {
  return readApiJson<T>(await response);
}

function preference(key: string, fallback = '') {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

/** WorkspaceHeader opens this cross-project task list and project-specific tools on demand. */
export default function WorkspaceCenter({
  project,
  session,
  onClose: close,
  chat,
  notifications,
}: {
  project: Project;
  session: ProjectSession | null;
  onClose: () => void;
  chat: () => void;
  notifications?: () => void;
}) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const scope = ['workspace-center', user?.id ?? user?.username, project.projectId].join('/');
  const { connectionStatus, sendMessage, subscribe } = useWebSocket();
  const dialog = useRef<HTMLDialogElement>(null);
  const sequence = useRef(0);
  // Only the visible pane fetches server data.
  const [tab, setTab] = useState<(typeof TABS)[number]>('任务');
  // Errors preserve the previous usable snapshot.
  const [error, setError] = useState('');
  // Prevent repeating writes while an action is pending.
  const [busy, setBusy] = useState(false);
  // Tracks the active query separately from user actions.
  const [loading, setLoading] = useState(false);
  // Each server record has its own lifecycle, including background runs.
  const [tasks, setTasks] = useState<ScheduledMessage[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [queued, setQueued] = useState<Queue[]>([]);
  // Filter runs, waiting messages and historical tasks together.
  const [search, setSearch] = useState('');
  // Presentation choices stay local to the current user and project.
  const [board, setBoard] = useState(() => preference(scope + '/board') === 'yes');
  const [provider, setProvider] = useState('');
  const [sortQuota, setSortQuota] = useState(false);
  const [accountQuery, setAccountQuery] = useState('');
  // Quota reads may fail independently of catalog discovery.
  const [catalog, setCatalog] = useState<AgentConnectionsCatalog>();
  const [quotas, setQuotas] = useState<Record<string, WindowInfo[]>>({});
  // A preferred connection is a suggestion, never a silent paid-account switch.
  const [preferred, setPreferred] = useState(() => preference(scope + '/account'));
  // Pricing is optional and unknown models are not counted as free.
  const [usage, setUsage] = useState<MonitorSessionsPayload>();
  // Aggregate only observed timestamped turns, excluding sessions without dated evidence.
  const [group, setGroup] = useState('day');
  const [dailyLimit, setDailyLimit] = useState(() => preference(scope + '/daily'));
  const [checked, setChecked] = useState(() => Date.now());
  const [budget, setBudget] = useState(() => preference(scope + '/budget'));
  // Templates are local to this user and project.
  const [templates, setTemplates] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(preference(scope + '/templates', 'null'));
      if (Array.isArray(saved) && saved.every((item) => typeof item === 'string')) return saved;
    } catch {
      /* Start with examples if the local store is damaged. */
    }
    return DEFAULT_TEMPLATES;
  });
  const [text, setText] = useState('');
  // A checkpoint preview never modifies files.
  const [entries, setEntries] = useState<Checkpoint[]>([]);
  const [diff, setDiff] = useState('');
  // Diagnostics contain only labels and boolean outcomes.
  const [checks, setChecks] = useState<{ name: string; ok: boolean }[]>([]);

  const refresh = useCallback(async () => {
    const current = ++sequence.current;
    setLoading(true);
    setError('');
    try {
      if (tab === '任务') {
        const [history, active, drafts] = await Promise.all([
          json<{ data: ScheduledMessage[] }>(api.scheduledMessages.history()),
          json<{ data: { sessions: Run[] } }>(api.runningSessions()),
          json<{ drafts: Queue[] }>(api.user.drafts()),
        ]);
        if (sequence.current !== current) return;
        setChecked(Date.now());
        setTasks(history.data);
        setRuns(active.data.sessions);
        setQueued(drafts.drafts.filter((item) => item.queuedMessage));
      } else if (tab === '账号') {
        const accounts = await json<AgentConnectionsCatalog>(api.agentConnections.list());
        if (sequence.current !== current) return;
        setCatalog(accounts);
        setQuotas({});
        const pending = accounts.connections.filter((item) => item.authorized);
        const load = async () => {
          while (pending.length && sequence.current === current) {
            const item = pending.shift();
            if (!item) break;
            const result = await json<{ connectionId: string; windows: WindowInfo[] }>(
              api.agentConnections.quota(item.id),
            ).catch(() => null);
            if (sequence.current === current && result?.connectionId === item.id) {
              setQuotas((old) => ({ ...old, [item.id]: result.windows || [] }));
            }
          }
        };
        await Promise.all([load(), load()]);
      } else if (tab === '用量') {
        const data = await json<MonitorSessionsPayload>(api.tokenMonitor.project(project.fullPath));
        if (current === sequence.current) {
          setChecked(Date.now());
          setUsage(data);
        }
      } else if (tab === '检查点') {
        const data = await json<{ entries: Checkpoint[] }>(api.checkpoint(project.projectId, 'list'));
        if (current === sequence.current) setEntries(data.entries);
      } else if (tab === '诊断') {
        const data = await json<{ checks: typeof checks }>(api.diagnostics());
        if (current === sequence.current) setChecks(data.checks);
      }
    } catch (reason) {
      if (current === sequence.current) setError(String(reason));
    } finally {
      if (current === sequence.current) setLoading(false);
    }
  }, [tab, project.projectId, project.fullPath]);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    const query = sequence;
    void Promise.resolve().then(() => {
      if (!cancelled) void refresh();
    });
    let cancelled = false;
    const update = () => {
      if (!document.hidden) void refresh();
    };
    const timer = tab === '任务' ? setInterval(update, 15000) : undefined;
    const off =
      tab === '任务'
        ? subscribe((event) => {
            if (event.kind === 'scheduled_messages_changed' || event.kind === 'websocket_reconnected') update();
          })
        : undefined;
    return () => {
      cancelled = true;
      query.current++;
      clearInterval(timer);
      off?.();
    };
  }, [refresh, subscribe, tab]);

  async function act(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
      await refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  function open(id: string) {
    chat();
    navigate('/session/' + encodeURIComponent(id));
    close();
  }
  function save(key: string, value: string) {
    try {
      localStorage.setItem(scope + '/' + key, value);
    } catch {
      setError('浏览器无法保存此偏好');
    }
  }
  function saveTemplates(items: string[]) {
    setTemplates(items);
    save('templates', JSON.stringify(items));
  }
  const matches = (value: string) => value.toLowerCase().includes(search.trim().toLowerCase());
  const filtered = tasks.filter((task) => matches([task.sessionId, task.content, LABELS[task.status]].join(' ')));
  const rows =
    usage?.sessions.filter(
      (row) => row.projectPath === project.fullPath || (project.path && row.projectPath === project.path),
    ) ?? [];
  const costOf = (row: (typeof rows)[number]) => summarizeMonitorSessionCost(row, usage?.pricing);
  const total = rows.reduce((sum, row) => sum + (costOf(row)?.cost.total ?? 0), 0);
  const evidence = rows.flatMap((row) => row.daily ?? []);
  const buckets = new Map<string, typeof evidence>();
  for (const turn of evidence) {
    const monday = new Date(turn.day + 'T00:00:00Z');
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const key =
      group === 'account'
        ? turn.account
        : group === 'model'
          ? turn.model
          : group === 'month'
            ? turn.day.slice(0, 7)
            : group === 'week'
              ? monday.toISOString().slice(0, 10)
              : turn.day;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(turn);
  }
  const distribution = [...buckets]
    .map(([key, turns]) => ({
      key,
      tokens: turns.reduce((n, t) => n + t.tokens.total, 0),
      cost: summarizeMonitorCost(turns, usage?.pricing),
    }))
    .sort((a, b) => (['account', 'model'].includes(group) ? b.tokens - a.tokens : b.key.localeCompare(a.key)));
  const peak = distribution.reduce((n, item) => Math.max(n, item.tokens), 1);
  const today = new Date(checked).toISOString().slice(0, 10);
  const dailyCost = summarizeMonitorCost(
    evidence.filter((turn) => turn.day === today),
    usage?.pricing,
  );
  const score = (id: string) =>
    Math.min(...(quotas[id] ?? []).flatMap((w) => (w.remainingPercent === null ? [] : [w.remainingPercent])));
  const recommended = catalog?.connections
    .filter(
      (item) =>
        item.authorized && !item.verification?.blocked && Number.isFinite(score(item.id)) && score(item.id) > 0,
    )
    .sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred) || score(b.id) - score(a.id))[0];

  const titles = new Map((project.sessions ?? []).map(item => [item.id, item.summary || item.name || item.title]));
  const activeRows = runs.filter(r => matches([r.provider, r.sessionId, r.statusText, titles.get(r.sessionId), '运行'].join(' ')));
  const waitingRows = queued.filter(q => matches(q.scope + q.queuedMessage?.content + '排队'));
  const scheduled = filtered.filter(task => task.status === 'pending' || task.status === 'processing');
  const past = filtered.filter(task => task.status !== 'pending' && task.status !== 'processing');
  const accounts = catalog?.connections.filter(item => (!provider || provider === item.provider)
    && [item.name, item.model, item.provider].join(' ').toLowerCase().includes(accountQuery.toLowerCase().trim()));
  const availableQuota = (id: string) => Number.isFinite(score(id)) ? score(id) : -1;
  if (sortQuota) accounts?.sort((a, b) => availableQuota(b.id) - availableQuota(a.id));

  return createPortal(
    <dialog
      ref={dialog}
      onCancel={close}
      aria-label="任务中心"
      className="m-auto w-[min(94vw,54rem)] overflow-hidden rounded-2xl border border-border bg-background p-0 text-foreground shadow-xl backdrop:bg-black/50"
    >
      <div className="flex h-[min(82dvh,44rem)] flex-col text-sm">
        <header className="flex items-center gap-3 p-4">
          <h2 className="font-semibold">任务中心</h2>
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{project.displayName}</span>
          <button aria-label="刷新" disabled={loading} onClick={() => void refresh()}>
            <RefreshCw size={17} className={loading ? 'animate-spin' : ''} />
          </button>
          <button aria-label="关闭" onClick={close}>
            <X size={20} />
          </button>
        </header>
        <nav className="flex shrink-0 gap-1 overflow-x-auto border-b px-3 pb-2">
          {TABS.map((name) => (
            <button
              className={
                'shrink-0 rounded-lg px-3 py-2 ' +
                (name === tab ? 'bg-primary text-primary-foreground' : 'hover:bg-accent')
              }
              key={name}
              disabled={busy}
              aria-pressed={name === tab}
              onClick={() => setTab(name)}
            >
              {name}
            </button>
          ))}
        </nav>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto bg-muted/25 p-4">
          {error && (
            <p role="alert" className="break-words text-destructive">
              {error}
            </p>
          )}
          {tab === '任务' && (
            <>
              <div className="flex gap-2">
                <input
                  className={FIELD + ' flex-1'}
                  aria-label="查找任务"
                  placeholder="查找全部项目的任务、会话或状态"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <button
                  className={BUTTON}
                  onClick={() => {
                    close();
                    notifications?.();
                  }}
                >
                  通知设置
                </button>
              </div>
              <DraftRecovery />
              <button type="button" className={BUTTON} aria-pressed={board}
                onClick={() => { save('board', board ? 'no' : 'yes'); setBoard(!board); }}>
                {board ? '列表视图' : '任务看板'}
              </button>
              <p className="text-xs text-muted-foreground">
                运行 {runs.length} · 排队 {queued.length} · 定时{' '}
                {tasks.filter((t) => t.status === 'pending').length} · 失败{' '}
                {tasks.filter((t) => t.status === 'failed').length}
              </p>
              <div className={board ? 'grid items-start gap-3 md:grid-cols-3' : 'space-y-3'}>
              <section className="min-w-0 space-y-2">
              {board && <h3>运行中 · {activeRows.length}</h3>}
              {activeRows.map((run) => (
                  <div key={run.sessionId + ':' + run.startedAt} className={CARD}>
                    <strong>
                      {run.provider} · {run.background ? '后台运行' : '运行中'}
                    </strong>{' '}
                    {Math.max(0, Math.floor((checked - run.startedAt) / 60000))} 分钟
                    <p className="break-all">{titles.get(run.sessionId) || run.sessionId}</p>
                    {run.statusText && <p className="text-xs text-muted-foreground">{run.statusText}</p>}
                    <TaskReply run={run} />
                    <button className={BUTTON} onClick={() => open(run.sessionId)}>
                      查看输出
                    </button>
                    {run.canInterrupt !== false && !run.background && (
                      <button
                        className={BUTTON}
                        disabled={connectionStatus !== 'connected'}
                        onClick={() => {
                          if (confirm('停止本次执行？'))
                            sendMessage({ type: 'chat.abort', sessionId: run.sessionId });
                        }}
                      >
                        停止
                      </button>
                    )}
                  </div>
                ))}
              </section>
              <section className="min-w-0 space-y-2">
              {board && <h3>等待中 · {waitingRows.length + scheduled.length}</h3>}
              {waitingRows.map((q) => (
                  <div className={CARD} key={q.scope}>
                    <p>排队 · {q.queuedMessage?.content || '附件'}</p>
                    <button className={BUTTON} onClick={() => open(q.scope)}>
                      打开会话
                    </button>
                    <button
                      className={BUTTON}
                      disabled={busy}
                      onClick={() =>
                        confirm('取消排队？') && void act(() => json(api.user.clearQueuedMessage(q.scope)))
                      }
                    >
                      取消
                    </button>
                  </div>
                ))}
              {board && scheduled.map(task => (
                <div key={task.id} className={CARD}>
                  <span className="text-xs">{LABELS[task.status]} · {new Date(task.scheduledFor).toLocaleString()}</span>
                  <p className="line-clamp-3">{task.content || '附件'}</p>
                  <button className={BUTTON} onClick={() => open(task.sessionId)}>打开会话</button>
                  {task.status === 'pending' && <button className={BUTTON} disabled={busy}
                    onClick={() => void act(() => json(api.scheduledMessages.cancel(task.id)))}>取消</button>}
                </div>
              ))}
              </section>
              <section className="min-w-0 space-y-2">
              {board && <h3>历史与失败 · {past.length}</h3>}
              {(board ? past : filtered).map((task) => (
                <div key={task.id} className={CARD}>
                  <div className="text-xs text-muted-foreground">
                    {LABELS[task.status]} · {new Date(task.scheduledFor).toLocaleString()}
                  </div>
                  <p className="line-clamp-3">{task.content || '附件'}</p>
                  {task.failureReason && <p className="text-destructive">{task.failureReason}</p>}
                  <div className="flex gap-2">
                    <button className={BUTTON} onClick={() => open(task.sessionId)}>
                      打开会话
                    </button>
                    {task.status === 'failed' && (
                      <button
                        disabled={busy}
                        className={BUTTON}
                        onClick={() => {
                          const content = prompt('确认原任务没有成功后再重试，可编辑消息', task.content);
                          if (content !== null)
                            void act(() => json(api.scheduledMessages.retry(task.id, content || undefined)));
                        }}
                      >
                        编辑并重试
                      </button>
                    )}
                    {['pending', 'failed'].includes(task.status) && (
                      <button
                        className={BUTTON}
                        disabled={busy}
                        onClick={() => void act(() => json(api.scheduledMessages.cancel(task.id)))}
                      >
                        取消
                      </button>
                    )}
                  </div>
                </div>
              ))}
              </section>
              </div>
              {!loading && !activeRows.length && !waitingRows.length && !filtered.length && <p>没有匹配的任务</p>}
            </>
          )}
          {tab === '分屏' && <SessionDesk initial={session?.id} open={open} />}
          {tab === '账号' && (
            <>
              <p>建议使用 {recommended?.name ?? '暂无可比较的额度'} · 优先项目偏好，其次比较最低剩余额度</p>
              <div className="flex flex-wrap gap-2">
                <input className={FIELD + ' flex-1'} aria-label="搜索账号" placeholder="查找账号、引擎或模型"
                  value={accountQuery} onChange={(event) => setAccountQuery(event.target.value)} />
                <select className={FIELD} aria-label="账号引擎" value={provider} onChange={event => setProvider(event.target.value)}>
                  <option value="">全部引擎</option>
                  {[...new Set(catalog?.connections.map(item => item.provider))].map(name => <option key={name}>{name}</option>)}
                </select>
                <button className={BUTTON} aria-pressed={sortQuota} onClick={() => setSortQuota(!sortQuota)}>
                  {sortQuota ? '恢复原顺序' : '剩余额度优先'}
                </button>
              </div>
              {accounts?.length === 0 && <p>没有匹配账号</p>}
              {accounts?.map((item) => (
                <section key={item.id} className={CARD}>
                  <strong>{item.name}</strong> · {item.provider} {item.model}{' '}
                  {item.id === catalog?.activeId && ' · 当前'} {item.id === preferred && ' · 项目首选'}
                  <p>{!item.authorized ? '未授权' : !quotas[item.id]?.length ? '暂无额度数据' : ''}</p>
                  {quotas[item.id]?.map((w, index) => (
                    <div
                      key={index}
                      className={w.remainingPercent !== null && w.remainingPercent <= 15 ? 'text-amber-600' : ''}
                    >
                      {w.type === 'managed'
                        ? `${w.model || w.bucket} · ${w.note || w.bucket}`
                        : `${w.bucket} · ${w.remainingPercent === null ? '未知' : w.remainingPercent + '%'}${w.resetsAt ? ' · ' + new Date(w.resetsAt * 1000).toLocaleString() + ' 恢复' : ''}`}
                    </div>
                  ))}
                  <button
                    className={BUTTON}
                    onClick={() => {
                      const id = preferred === item.id ? '' : item.id;
                      save('account', id);
                      setPreferred(id);
                    }}
                  >
                    {preferred === item.id ? '取消首选' : '设为项目首选'}
                  </button>
                  <button
                    className={BUTTON}
                    disabled={busy || !item.authorized || item.verification?.blocked}
                    onClick={() => {
                      if (confirm('将当前账号切换为 ' + item.name + '，可能产生计费并更改会话引擎。继续？'))
                        void act(async () => {
                          await json(api.agentConnections.select(item.id, session?.id));
                          window.dispatchEvent(new CustomEvent('mintcli-center-selected', { detail: item.id }));
                          window.dispatchEvent(new Event('codex-account-updated'));
                        });
                    }}
                  >
                    切换账号
                  </button>
                </section>
              ))}
            </>
          )}
          {tab === '用量' && (
            <>
              <strong>
                本项目 · {rows.length} 个会话 ·{' '}
                {rows.reduce((n, r) => n + (r.totals?.total ?? 0), 0).toLocaleString()} tokens
              </strong>
              <p>已计价部分约 ${total.toFixed(3)}，按 API 标价估算，非实际账单。未定价部分不计入。</p>
              <label>
                项目预算（美元）{' '}
                <input
                  className={FIELD}
                  type="number"
                  min="0"
                  value={budget}
                  onChange={(e) => {
                    setBudget(e.target.value);
                    save('budget', e.target.value);
                  }}
                />
              </label>
              {Number(budget) > 0 && total >= Number(budget) && (
                <p role="alert" className="text-amber-600">
                  已达到项目预算
                </p>
              )}
              <section className={CARD}>
                <label>
                  每日预算（美元，UTC）{' '}
                  <input
                    className={FIELD}
                    type="number"
                    min="0"
                    value={dailyLimit}
                    onChange={(e) => {
                      setDailyLimit(e.target.value);
                      save('daily', e.target.value);
                    }}
                  />
                </label>
                <p
                  className={
                    Number(dailyLimit) > 0 && dailyCost.cost.total >= Number(dailyLimit) ? 'text-amber-600' : ''
                  }
                >
                  今日已计价约 ${dailyCost.cost.total.toFixed(3)}{' '}
                  {Number(dailyLimit) > 0 && dailyCost.cost.total >= Number(dailyLimit) ? ' · 已达到日预算' : ''}
                </p>
                <div className="flex flex-wrap gap-2">
                  {Object.entries({ day: '日', week: '周', month: '月', model: '模型', account: '请求账号' }).map(
                    ([key, label]) => (
                      <button key={key} className={BUTTON} disabled={group === key} onClick={() => setGroup(key)}>
                        {label}
                      </button>
                    ),
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  仅统计有时间记录的轮次，周一开始。历史账号不明时显示未归属。
                </p>
                {distribution.slice(0, 30).map((item) => (
                  <div key={item.key}>
                    <div className="flex justify-between gap-2 text-xs">
                      <span className="truncate">{item.key}</span>
                      <span>
                        {item.tokens.toLocaleString()} ·{' '}
                        {item.cost.pricedTokens ? '$' + item.cost.cost.total.toFixed(3) : '未定价'}
                      </span>
                    </div>
                    <div className="mt-1 h-1.5 rounded bg-muted">
                      <div
                        className="h-full rounded bg-primary"
                        style={{ width: (100 * item.tokens) / peak + '%' }}
                      />
                    </div>
                  </div>
                ))}
              </section>
              {rows.map((row) => (
                <button
                  key={row.sessionId}
                  className={CARD + ' block w-full text-left'}
                  onClick={() => open(row.sessionId)}
                >
                  <strong>{row.title}</strong>
                  <p>
                    {row.provider} · {row.returnedModel || row.configuredModel} ·{' '}
                    {row.totals?.total.toLocaleString() ?? '未知'} tokens ·{' '}
                    {costOf(row)?.pricedTokens ? '$' + costOf(row)!.cost.total.toFixed(4) : '未定价'}
                  </p>
                </button>
              ))}
            </>
          )}
          {tab === '双账号协作' && <ReviewCycle project={project} open={open} />}
          {tab === '并排对比' && <Comparison project={project} open={open} />}
          {tab === '模板' && (
            <>
              <textarea
                className={FIELD + ' w-full'}
                rows={4}
                placeholder="保存常用提示词或多步工作流"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              <button
                className={BUTTON}
                disabled={!text.trim()}
                onClick={() => {
                  saveTemplates([text.trim(), ...templates]);
                  setText('');
                }}
              >
                保存到本机
              </button>
              {templates.map((item, index) => (
                <div key={index} className={CARD}>
                  <p className="whitespace-pre-wrap">{item}</p>
                  <button
                    className={BUTTON}
                    onClick={() => {
                      chat();
                      window.dispatchEvent(new CustomEvent('mintcli-insert-template', { detail: item }));
                      close();
                    }}
                  >
                    插入输入框
                  </button>
                  <button
                    className={BUTTON}
                    onClick={() => saveTemplates(templates.filter((_, i) => i !== index))}
                  >
                    删除
                  </button>
                </div>
              ))}
            </>
          )}
          {tab === '检查点' && (
            <>
              <p>保存 Git 已跟踪文件的修改，包含暂存区。未跟踪文件需单独备份。恢复要求原提交和干净工作区。</p>
              <button
                className={BUTTON}
                disabled={busy}
                onClick={() => void act(() => json(api.checkpoint(project.projectId, 'save')))}
              >
                创建检查点
              </button>
              {session && (
                <button
                  className={BUTTON}
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const result = await json<{ data: { sessionId: string } }>(api.forkSession(session.id));
                      open(result.data.sessionId);
                    })
                  }
                >
                  创建会话分支
                </button>
              )}
              {diff && <pre className="overflow-auto text-xs">{diff}</pre>}
              {entries.map((entry) => (
                <div key={entry.id} className={CARD}>
                  <p>
                    {new Date(entry.time).toLocaleString()} · {entry.hash}
                  </p>
                  <button
                    className={BUTTON}
                    disabled={busy}
                    onClick={() =>
                      void act(async () =>
                        setDiff(
                          (await json<{ diff: string }>(api.checkpoint(project.projectId, 'diff', entry.id))).diff,
                        ),
                      )
                    }
                  >
                    变更统计
                  </button>
                  <button
                    className={BUTTON}
                    disabled={busy}
                    onClick={() =>
                      confirm('应用已保存的修改和暂存状态？') &&
                      void act(() => json(api.checkpoint(project.projectId, 'restore', entry.id)))
                    }
                  >
                    恢复
                  </button>
                </div>
              ))}
            </>
          )}
          {tab === '诊断' && (
            <>
              {[...checks, { name: 'WebSocket', ok: connectionStatus === 'connected' }].map((c) => (
                <div key={c.name} className={CARD}>
                  {c.ok ? '✓' : '⚠'} {c.name}
                </div>
              ))}
              <a
                className={BUTTON + ' inline-block'}
                download="mintcli-doctor.json"
                href={
                  'data:application/json;charset=utf-8,' +
                  encodeURIComponent(JSON.stringify({ checks, connectionStatus }, null, 2))
                }
              >
                下载脱敏报告
              </a>
            </>
          )}
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
