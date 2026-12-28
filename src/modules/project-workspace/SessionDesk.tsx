import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { NormalizedMessage, RecentConversationListItem } from '@/shared/types';
import TaskReply from '@/modules/project-workspace/TaskReply';

type Run = { sessionId: string; startedAt: number; provider: string; background?: boolean; canInterrupt?: boolean };
type Snapshot = { id: string; answer: string; paths: string[] };

/** WorkspaceCenter compares two existing sessions on demand without opening more chat streams. */
export default function SessionDesk({ open, initial }: { open: (id: string) => void; initial?: string }) {
  // Requests only run while the comparison is visible.
  const [list, setList] = useState<RecentConversationListItem[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [selection, setSelection] = useState([initial ?? '', '']);
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    let closed = false;
    setError('');
    void Promise.all([api.recentConversations({limit: 100}), api.runningSessions()])
      .then(async ([recent, active]) => {
        const { data } = await readApiJson<{data: {conversations: RecentConversationListItem[]}}>(recent);
        const running = await readApiJson<{data: {sessions: Run[]}}>(active);
        if (closed) return;
        setList(data.conversations);
        setRuns(running.data.sessions);
      }).catch(() => { if (!closed) setError('加载会话失败，请刷新。'); });
    return () => { closed = true; };
  }, [revision]);

  useEffect(() => {
    const controller = new AbortController();
    setSnapshots([]);
    void Promise.all(selection.map(async (id) => {
      const session = list.find((entry) => entry.sessionId === id);
      if (!session) return { id: '', answer: '', paths: [] };
      const messages = await api.providers.sessionMessages(id, { limit: 30 }, { signal: controller.signal });
      const { data } = await readApiJson<{data: {messages: NormalizedMessage[]}}>(messages);
      const answer = data.messages.filter(m => m.kind === 'text' && m.role === 'assistant' && m.content).at(-1)?.content || '';
      const paths: string[] = [];
      if (session.projectId) {
        try {
          const turns = await readApiJson<{ turns: Array<{files: Array<{path: string}>}> }>(
            await api.git.turnDiffs(session.projectId, id, { signal: controller.signal }));
          paths.push(...(turns.turns[0]?.files.map(file => file.path) ?? []));
        } catch { /* History is optional outside a Git project. */ }
      }
      return {id, answer, paths};
    })).then((rows) => { if (!controller.signal.aborted) setSnapshots(rows); })
      .catch(() => { if (!controller.signal.aborted) setError('读取消息失败，请重试。'); });
    return () => controller.abort();
  }, [selection, list]);

  const overlap = snapshots[0]?.paths.filter(path => snapshots[1]?.paths.includes(path)) ?? [];
  const sameProject = list.find(item => item.sessionId === selection[0])?.projectId;
  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2 text-xs">
        最近 100 个会话 · 显示最近 30 条记录中的最后回复
        <button className="shrink-0 rounded-lg border p-2" onClick={() => setRevision(n => n + 1)}>更新快照</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {sameProject && list.some(item => item.sessionId === selection[1] && item.projectId === sameProject) && overlap.length > 0 &&
        <p className="break-all text-amber-600">最近记录的两轮涉及相同文件，请核对改动：{overlap.join('、')}</p>}
      <div className="grid gap-3 md:grid-cols-2">
        {selection.map((id, i) => {
          const run = runs.find(r => r.sessionId === id);
          const other = snapshots[1-i];
          const quote = other?.id === selection[1-i] && other.answer
            ? '引用 ' + other.id + ' 的回复：\n> ' + other.answer.slice(0, 4000).replace(/\n/g, '\n> ') + '\n' : '';
          return <div key={i} className="min-w-0 space-y-3 rounded-xl border bg-background p-3">
            <select aria-label={'会话 ' + (i + 1)} className="w-full rounded-lg border bg-background p-2" value={id}
              onChange={event => setSelection(selection.map((old, index) => i === index ? event.target.value : old))}>
              <option value="">选择会话</option>
              {list.map(item => <option key={item.sessionId} disabled={item.sessionId === selection[1-i]} value={item.sessionId}>
                {item.projectDisplayName} · {item.sessionTitle || item.sessionId} · {item.sessionId.slice(-6)}
              </option>)}
            </select>
            {id && <>
              <div className="max-h-[36dvh] overflow-auto whitespace-pre-wrap break-words text-sm">
                {snapshots[i]?.id === id ? snapshots[i].answer || '暂无回复' : '等待快照'}
              </div>
              <button className="rounded-lg border p-2 text-xs" onClick={() => open(id)}>打开会话</button>
              {run && <TaskReply key={id + ':' + run.startedAt} run={run} quote={quote} />}
            </>}
          </div>;
        })}
      </div>
    </section>
  );
}
