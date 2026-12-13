import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { summarizeMonitorSessionCost } from '@/shared/utils';
import type {
  MonitorHistorySession,
  MonitorPricing,
  NormalizedMessage,
  Project,
  ProviderModelOption,
} from '@/shared/types';

type Lane = {
  provider: string;
  model: string;
  role: string;
  id?: string;
  branch?: string;
  answer?: string;
  status?: string;
  started?: number;
  first?: number;
  elapsed?: number;
  totals?: string;
};
const CONTROL = 'min-w-0 w-full rounded-lg border bg-background p-2';
const PROVIDERS = ['codex', 'claude', 'opencode', 'cursor', 'antigravity'];

/** WorkspaceCenter runs two independent sessions in dedicated Git worktrees. */
export function Comparison({ project, open }: { project: Project; open: (id: string) => void }) {
  const { connectionStatus, sendMessage, subscribe } = useWebSocket();
  // Each lane tracks its own session, status and response.
  const [lanes, setLanes] = useState<Lane[]>(
    ['codex', 'claude'].map((provider) => ({ provider, model: '', role: '' })),
  );
  // A common prompt keeps the two runs comparable.
  const [prompt, setPrompt] = useState('');
  // Model catalogs are fetched only for the engines visible here.
  const [models, setModels] = useState<Record<string, ProviderModelOption[]>>({});
  const providers = [...new Set(lanes.map((lane) => lane.provider))].join(',');
  const locked = lanes.some((lane) => lane.status === '准备中' || lane.status === '运行中');
  const ids = lanes
    .map((lane) => lane.id)
    .filter(Boolean)
    .join(',');
  const change = (index: number, patch: Partial<Lane>) =>
    setLanes((old) => old.map((lane, i) => (i === index ? { ...lane, ...patch } : lane)));

  useEffect(() => {
    let cancelled = false;
    for (const provider of providers.split(',')) {
      void api.providers
        .models(provider)
        .then((response) => response.json())
        .then((result) => {
          if (!cancelled) setModels((old) => ({ ...old, [provider]: result.data?.models?.OPTIONS ?? [] }));
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [providers]);

  useEffect(() => {
    if (!ids) return;
    let cancelled = false;
    const history = async (id: string) => {
      try {
        const response = await api.providers.sessionMessages(id, { limit: 30 });
        const data = await response.json();
        const messages: NormalizedMessage[] = (data.data ?? data).messages ?? [];
        const answer = messages
          .filter((message) => message.role === 'assistant' && message.content)
          .map((message) => message.content)
          .join('\n');
        if (answer && !cancelled)
          setLanes((old) => old.map((lane) => (lane.id === id ? { ...lane, answer } : lane)));
      } catch {
        /* The full transcript remains available in the session. */
      }
    };
    const remaining = new Set(ids.split(','));
    const off = subscribe((event) => {
      if (event.kind === 'websocket_reconnected' && remaining.size) {
        sendMessage({type:'chat.subscribe', sessions:[...remaining].map(sessionId => ({sessionId,lastSeq:0}))});
        return;
      }
      const id = event.sessionId;
      if (!id || !ids.split(',').includes(id)) return;
      const done = event.kind === 'complete' || event.kind === 'error'
        || (event.kind === 'chat_subscribed' && event.isProcessing === false);
      const answer = event.role === 'assistant' && typeof event.content === 'string' ? event.content : '';
      if (answer || done)
        setLanes((old) =>
          old.map((lane) => {
            if (lane.id !== id) return lane;
            const elapsed = Date.now() - (lane.started ?? Date.now());
            return {
              ...lane,
              ...(answer ? { answer, first: lane.first ?? elapsed } : {}),
              ...(done
                ? {
                    status:
                      event.kind === 'error' || event.exitCode ? '失败' : event.aborted ? '已停止' : '已结束',
                    elapsed,
                  }
                : {}),
            };
          }),
        );
      if (done) {
        remaining.delete(id);
        void history(id);
        void api.tokenMonitor
          .snapshot(id)
          .then((response) => readApiJson<MonitorHistorySession & { pricing?: MonitorPricing }>(response))
          .then((row) => {
            if (cancelled || !row.totals) return;
            const cost = summarizeMonitorSessionCost(row, row.pricing);
            const totals =
              row.totals.total.toLocaleString() +
              ' tokens' +
              (cost?.pricedTokens ? ' · 估算 $' + cost.cost.total.toFixed(4) : '');
            setLanes((old) => old.map((lane) => (lane.id === id ? { ...lane, totals } : lane)));
          })
          .catch(() => undefined);
      }
    });
    const timer = setInterval(() => {
      if (!document.hidden) for (const id of remaining) void history(id);
    }, 10000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      off();
    };
  }, [ids, subscribe, sendMessage]);

  async function start() {
    if (
      !prompt.trim() ||
      locked ||
      !confirm(
        '将从当前提交创建两个独立 Git 工作树并启动两个真实任务，可能计费。未提交的修改不会带入，工作树将保留。继续？',
      )
    )
      return;
    const stamp = Date.now();
    const planned = lanes.map(({ provider, model, role }, i) => ({
      provider,
      model,
      role,
      branch: 'mintcli-compare-' + stamp + '-' + i,
      status: '准备中',
    }));
    setLanes(planned);
    await Promise.all(
      planned.map(async (lane, i) => {
        try {
          const tree = await readApiJson<{ data: { worktreePath: string } }>(
            await api.worktrees.create(project.projectId, { branch: lane.branch, baseBranch: null }),
          );
          if (!tree.data.worktreePath) throw new Error('工作树创建失败');
          const content = [lane.role, prompt].filter(Boolean).join('\n');
          const result = await readApiJson<{ data: { sessionId: string } }>(
            await api.providers.createSession({
              provider: lane.provider,
              projectPath: tree.data.worktreePath,
              initialMessage: content,
            }),
          );
          const id = result.data.sessionId;
          if (!id) throw new Error('没有会话编号');
          change(i, { id, started: Date.now(), status: '运行中' });
          const accepted: unknown = sendMessage({
            type: 'chat.send',
            sessionId: id,
            content,
            options: lane.model ? { model: lane.model } : {},
          });
          if (accepted === false) change(i, { status: '未发送' });
        } catch (reason) {
          change(i, { status: String(reason) });
        }
      }),
    );
  }
  return (
    <section className="space-y-3">
      <p className="text-xs text-muted-foreground">
        两位代理使用各自的工作树与当前引擎账号。关闭面板后任务继续运行，可从任务列表进入会话。
      </p>
      <textarea
        rows={3}
        className={CONTROL}
        placeholder="输入共同任务"
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        {lanes.map((lane, i) => (
          <article key={i} className="min-w-0 space-y-2 rounded-xl border bg-background p-3">
            <select
              aria-label={'引擎 ' + (i + 1)}
              disabled={locked}
              className={CONTROL}
              value={lane.provider}
              onChange={(event) => change(i, { provider: event.target.value, model: '' })}
            >
              {PROVIDERS.map((provider) => (
                <option key={provider}>{provider}</option>
              ))}
            </select>
            <select
              aria-label={'模型 ' + (i + 1)}
              disabled={locked}
              className={CONTROL}
              value={lane.model}
              onChange={(event) => change(i, { model: event.target.value })}
            >
              <option value="">默认模型</option>
              {models[lane.provider]?.map((model) => (
                <option key={model.value} value={model.value}>
                  {model.label}
                </option>
              ))}
            </select>
            <input
              className={CONTROL}
              placeholder="可选角色，例如代码审查员"
              value={lane.role}
              disabled={locked}
              onChange={(event) => change(i, { role: event.target.value })}
            />
            <p className="break-all text-xs">
              {lane.status} {lane.first != null && '首次回复 ' + lane.first / 1000 + 's'}{' '}
              {lane.elapsed != null && '耗时 ' + lane.elapsed / 1000 + 's'}
            </p>
            {lane.totals && <p>{lane.totals}</p>}
            <p className="break-all text-xs text-muted-foreground">{lane.branch}</p>
            {lane.id && (
              <button className={CONTROL} onClick={() => open(lane.id!)}>
                进入会话继续
              </button>
            )}
            <p className="whitespace-pre-wrap break-words">{lane.answer}</p>
          </article>
        ))}
      </div>
      <button
        className="rounded-lg bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50"
        onClick={() => void start()}
        disabled={locked || !prompt.trim() || connectionStatus !== 'connected'}
      >
        启动两个任务
      </button>
    </section>
  );
}
