import { useSyncExternalStore, useContext, useLayoutEffect, useRef, useState } from 'react';

import { ReplyDrafts } from '@/modules/project-workspace/replyDraftStore';
import { copyTextToClipboard } from '@/shared/utils';
import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';

type Target = { sessionId: string; startedAt: number; provider: string; background?: boolean; canInterrupt?: boolean };

/** WorkspaceCenter exposes orphaned drafts after a run ends; they are never automatically retargeted. */
export function DraftRecovery() {
  const store = useContext(ReplyDrafts);
  useSyncExternalStore(store?.subscribe ?? (() => () => {}), store?.revision ?? (() => 0));
  const drafts = store?.values;
  if (!drafts?.size) return null;
  return <details className="rounded-lg border bg-background p-2 text-xs">
    <summary className="cursor-pointer">未发送的补充草稿 · {drafts.size}</summary>
    {Array.from(drafts, ([key, value]) => <div key={key} className="my-2 break-all">
      <span>{key}</span>
      <textarea className="block w-full border bg-background p-2 text-base" readOnly value={value} aria-label="待复制草稿" />
      <button onClick={() => { void copyTextToClipboard(value); }}>复制</button>
    </div>)}
  </details>;
}

/** WorkspaceCenter and SessionDesk send to a specific active session without changing the open chat. */
export default function TaskReply({ run, quote = '' }: { run: Target; quote?: string }) {
  const { connectionStatus, sendMessage } = useWebSocket();
  // Each run owns its own editor so another row can never inherit a pending reply.
  const drafts = useContext(ReplyDrafts);
  const key = run.provider + ' · ' + run.sessionId + ' · ' + run.startedAt;
  // Do not write drafts to disk or broadcast them to other browser tabs.
  const [draft, changeDraft] = useState<string | null>(() => drafts?.values.get(key) ?? null);
  const setDraft = (value: string | null) => {
    drafts?.update(key, value);
    changeDraft(value);
  };
  const [notice, setNotice] = useState('');
  // Prevent a late preflight from sending after dismissal, switching or duplicate clicks.
  const request = useRef(0);
  const [checking, setChecking] = useState(false);
  useLayoutEffect(() => {
    setChecking(false);
    const generation = request;
    return () => { generation.current++; };
  }, [run.sessionId, run.startedAt, connectionStatus]);

  async function submit() {
    const content = draft?.trim();
    if (!content || checking || connectionStatus !== 'connected') return;
    const token = ++request.current;
    setChecking(true);
    setNotice('');
    try {
      const result = await readApiJson<{ data: { sessions: Target[] } }>(await api.runningSessions());
      if (token !== request.current) return;
      if (!result.data.sessions.some(item => item.sessionId === run.sessionId && item.startedAt === run.startedAt
        && item.provider === run.provider && !item.background && item.canInterrupt !== false)) {
        setNotice('任务状态已变化，未发送。请复制内容并打开会话核对。');
        return;
      }
      const accepted: unknown = sendMessage({ type: 'chat.send', sessionId: run.sessionId, content, options: {} });
      if (accepted === false) throw new Error();
      setDraft(null);
      setNotice('已提交，请在会话查看回复');
    } catch {
      if (token === request.current) setNotice('未能提交，内容已保留');
    } finally {
      if (token === request.current) setChecking(false);
    }
  }

  if (run.background || run.canInterrupt === false) return null;
  const button = 'rounded-lg border bg-background px-3 py-2 text-xs hover:bg-accent disabled:opacity-50';
  return (
    <>
      {draft === null ? (
        <button className={button} type="button" onClick={() => { setNotice(''); setDraft(''); }}>补充指令</button>
      ) : (
        <div className="my-2 space-y-2 rounded-xl bg-muted/50 p-2">
          <div className="break-all text-xs text-muted-foreground">发往 {run.provider} · {run.sessionId}，若送达时已结束可能开启下一轮。</div>
          <textarea rows={3} className="w-full rounded-lg border bg-background p-2 text-base" aria-label="补充指令"
            disabled={checking} value={draft} onChange={(event) => setDraft(event.target.value)} />
          {quote && <button className={button} disabled={checking} onClick={() => setDraft(draft + '\n' + quote)}>引用另一侧回复</button>}
          <button type="button" className={button} disabled={checking || !draft.trim() || connectionStatus !== 'connected'}
            onClick={() => void submit()}>{checking ? '核对任务中…' : '发送补充'}</button>
          <button className={button} onClick={() => { request.current++; setChecking(false); setDraft(null); setNotice(''); }}>取消</button>
        </div>
      )}
      {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
    </>
  );
}
