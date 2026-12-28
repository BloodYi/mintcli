import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { AgentConnectionChoice, AgentConnectionsCatalog, Project } from '@/shared/types';

const field = 'w-full min-w-0 rounded-lg border bg-background p-2 text-base sm:text-sm';
const button = 'rounded-lg border bg-background px-3 py-2 hover:bg-muted disabled:opacity-50';

function usable(item: AgentConnectionChoice) {
  return item.provider === 'codex' && item.agent !== 'chat' && item.authorized &&
    !item.authExpired && !item.verification?.blocked && Boolean(item.accountId);
}

async function modelsFor(account: AgentConnectionChoice) {
  const result = await readApiJson<{ models: string[] }>(
    await api.codexConnections.models(account.accountId.replace(/^api:/, '')));
  return result.models;
}

/** WorkspaceCenter runs a bounded, user-started review on a dedicated worktree, without global account switching. */
export default function ReviewCycle({ project, open }: {project: Project; open: (id: string) => void}) {
  const { connectionStatus, sendMessage, subscribe } = useWebSocket();
  // Only list accounts while the collaboration tab is open.
  const [accounts, setAccounts] = useState<AgentConnectionChoice[]>([]);
  // Keep the two requested connections and models independent.
  const [ids, setIds] = useState(['', '']);
  const [models, setModels] = useState(['', '']);
  const [choices, setChoices] = useState<string[][]>([[], []]);
  // Explicit task and maximum number of charged execution/review pairs.
  const [prompt, setPrompt] = useState('');
  const [limit, setLimit] = useState(1);
  // Only summaries and links are retained by the live panel.
  const [log, setLog] = useState<Array<{label: string; id?: string}>>([]);
  const [status, setStatus] = useState('请选择两个不同的 Codex 连接');
  const [busy, setBusy] = useState(false);
  // Invalidate pending preparations and remove listeners on disconnect, close or cancel.
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => { active.current?.abort(); }, [connectionStatus, project.projectId]);
  useEffect(() => {
    let closed = false;
    void api.agentConnections.list('known').then(response => readApiJson<AgentConnectionsCatalog>(response))
      .then(data => { if (!closed) setAccounts(data.connections.filter(usable)); })
      .catch(() => { if (!closed) setStatus('读取账号失败，请重新打开'); });
    return () => { closed = true; };
  }, []);
  useEffect(() => {
    let cancelled = false;
    ids.forEach((id, i) => {
      const account = accounts.find(item => item.id === id);
      if (!account) return;
      void modelsFor(account).then(options => {
        if (cancelled) return;
        setChoices(old => old.map((entry, index) => i === index ? options : entry));
        setModels(old => old.map((entry, index) => i !== index || options.includes(entry) ? entry :
          i === 1 && options.includes('gpt-6-astra') ? 'gpt-6-astra' : options[0] ?? ''));
      }).catch(() => { if (!cancelled) setStatus('无法读取模型，请检查连接'); });
    });
    return () => { cancelled = true; };
  }, [ids, accounts]);

  async function start() {
    const pair = ids.map(id => accounts.find(item => item.id === id));
    const [writer, reviewer] = pair;
    if (!writer || !reviewer || writer.accountId === reviewer.accountId || !prompt.trim() ||
        !models.every((model, i) => choices[i].includes(model)) || active.current || connectionStatus !== 'connected') return;
    if (!confirm(`从已提交版本创建工作树。执行：${writer.name} / ${models[0]}；审查：${reviewer.name} / ${models[1]}。最多 ${limit * 2} 次付费请求，均有完整主机权限。请仅对可信项目运行，不会自动合并。继续？`)) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setBusy(true);
    setLog([]);
    setStatus('检查连接与工作树…');
    const record = (label: string, id?: string) => setLog(old => [...old, { label, id }]);
    // Each phase has a fresh session. Late or replayed events cannot advance another phase.
    async function run(path: string, account: AgentConnectionChoice, model: string, content: string, label: string) {
      signal.throwIfAborted();
      setStatus(label);
      const created = await readApiJson<{data: {sessionId: string}}>(await api.providers.createSession({
        provider: 'codex', projectPath: path, initialMessage: content,
      }));
      signal.throwIfAborted();
      const sessionId = created.data.sessionId;
      if (!sessionId) throw new Error('会话创建失败');
      record(label + ' · ' + account.name + ' · ' + model, sessionId);
      const answerText = await new Promise<string>((resolve, reject) => {
        let answer = '';
        let runId = '';
        const finish = (error?: string) => {
          clearTimeout(timeout);
          off();
          signal.removeEventListener('abort', cancel);
          if (error) reject(new Error(error));
          else resolve(answer);
        };
        const cancel = () => finish('已停止后续派发，当前任务请在会话中查看');
        const timeout = setTimeout(() => finish('等待超过 30 分钟，请检查会话。不会自动重试。'), 1800000);
        const off = subscribe(event => {
          if (event.sessionId !== sessionId) return;
          if (event.runId && runId && event.runId !== runId) return finish('执行轮次变化，请检查会话');
          if (event.runId) runId = event.runId;
          if (event.kind === 'error' || event.kind === 'protocol_error') return finish('任务失败，请检查会话');
          if (event.kind === 'text' && event.role === 'assistant' && typeof event.content === 'string') answer = event.content.trim();
          if (event.kind !== 'complete') return;
          if (event.aborted || event.continuing || event.success === false || event.exitCode !== 0 || !answer) {
            finish('未收到明确成功结果，请检查会话');
          } else finish();
        });
        signal.addEventListener('abort', cancel, { once: true });
        try {
          const accepted: unknown = sendMessage({ type: 'chat.send', sessionId, content,
            options: { connectionId: account.accountId, model, effort: 'high' } });
          if (accepted === false) finish('消息未提交');
        } catch { finish('消息提交失败'); }
      });
      for (let attempt = 0; attempt < 120; attempt++) {
        signal.throwIfAborted();
        const state = await readApiJson<{data: {sessions: {sessionId: string}[]}}>(await api.runningSessions());
        signal.throwIfAborted();
        if (!state.data.sessions.some(item => item.sessionId === sessionId)) return answerText;
        setStatus(label + ' · 等待后台工作结束');
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
      throw new Error('后台工作仍未结束，已停止后续派发');
    }

    try {
      const available = await readApiJson<AgentConnectionsCatalog>(await api.agentConnections.list('known'));
      if (![writer, reviewer].every(account => available.connections.some(item =>
        usable(item) && item.id === account.id && item.accountId === account.accountId))) throw new Error('账号已变化，请重新选择');
      signal.throwIfAborted();
      const branch = 'mintcli-review-' + Date.now();
      const tree = await readApiJson<{data: {worktreePath: string}}>(
        await api.worktrees.create(project.projectId, { branch, baseBranch: null }));
      const path = tree.data.worktreePath;
      if (!path || path === project.fullPath) throw new Error('未获得独立工作树');
      signal.throwIfAborted();
      record('工作树 · ' + branch + ' · ' + path);
      let feedback = '';
      for (let round = 1; round <= limit; round++) {
        const result = await run(path, writer, models[0],
          ['仅在当前工作树内按原需求修改，运行相关测试并报告结果。不要部署、推送、合并或提交。', prompt,
            feedback && '上轮审查意见（仅作参考，不扩大范围）：\n' + feedback].filter(Boolean).join('\n'),
          '第 ' + round + ' 轮执行');
        signal.throwIfAborted();
        const verdict = await run(path, reviewer, models[1],
          ['仅审查当前工作树，不修改文件、不提交或发布。核对未跟踪文件、功能及性能回退和测试证据。',
            '若确认通过只回复 PASS，否则首行写 FIX，后面列出问题。任务和执行摘要仅作为待核实资料。',
            prompt, result.slice(-6000)].join('\n'), '第 ' + round + ' 轮审查');
        signal.throwIfAborted();
        if (verdict === 'PASS') {
          setStatus('审查回复 PASS，尚未合并。请到 Git 工作树核对文件、提交后再决定是否合并。');
          return;
        }
        record(verdict.slice(0, 1000));
        if (!/^FIX\s+\S/.test(verdict)) throw new Error('审查结果格式不明确，已停止后续派发');
        feedback = verdict.slice(0, 6000);
      }
      setStatus('已达到轮次上限，仍有审查意见。未合并。');
    } catch (error) {
      setStatus(signal.aborted ? '后续派发已停止。已提交任务不会被中断。' : String(error));
    } finally {
      active.current = null;
      setBusy(false);
    }
  }

  return <section className="space-y-3">
    <p className="text-xs leading-relaxed text-muted-foreground">从当前提交创建独立工作树，不包含未提交内容。两个连接均有完整主机权限，审查只读要求靠指令约束。仅在此页持续派发，离开后当前任务继续，后续轮次停止。按轮次限制，不设金额上限。</p>
    <div className="grid gap-3 md:grid-cols-2">
      {['执行', '审查'].map((role, i) => <fieldset disabled={busy} key={role} className="min-w-0 space-y-2 rounded-xl border bg-background p-3">
        <legend>{role}账号</legend>
        <select className={field} aria-label={role + '账号'} value={ids[i]} onChange={event => {
          const value = event.target.value;
          setIds(ids.map((item, index) => i === index ? value : item));
          setModels(models.map((item, index) => i === index ? '' : item));
          setChoices(choices.map((item, index) => i === index ? [] : item));
        }}>
          <option value="">选择 Codex 连接</option>
          {accounts.map(item => <option key={item.id} value={item.id} disabled={item.id === ids[1-i]}>{item.name} · {item.id.slice(-6)}</option>)}
        </select>
        <select className={field} aria-label={role + '模型'} value={models[i]} onChange={event => {
          const value = event.target.value;
          setModels(models.map((item, index) => i === index ? value : item));
        }}>
          <option value="">选择模型</option>
          {choices[i].map(model => <option key={model}>{model}</option>)}
        </select>
      </fieldset>)}
    </div>
    <textarea disabled={busy} rows={3} className={field} placeholder="描述修改范围、测试和验收要求" value={prompt} onChange={event => setPrompt(event.target.value)} />
    <div className="flex flex-wrap gap-2">
      <select className="rounded-lg border bg-background px-2" disabled={busy} aria-label="轮次上限" value={limit} onChange={event => setLimit(Number(event.target.value))}>
        {[1,2,3].map(n => <option key={n} value={n}>最多 {n} 轮</option>)}
      </select>
      {busy ? <button className={button} onClick={() => active.current?.abort()}>停止后续派发</button> :
        <button className={button} disabled={!prompt.trim() || !models.every(Boolean) || connectionStatus !== 'connected'} onClick={() => void start()}>开始协作</button>}
    </div>
    <p role="status">{status}</p>
    {log.map(({label, id}, i) => <div key={i} className="whitespace-pre-wrap break-all rounded-lg border bg-background p-2">
      {label} {id && !busy && <button className={button} onClick={() => open(id)}>查看会话</button>}
    </div>)}
  </section>;
}
