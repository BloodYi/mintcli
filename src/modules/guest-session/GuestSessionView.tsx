import { useState } from 'react';
import type { FormEvent } from 'react';
import { useParams } from 'react-router-dom';
import { Loader2, Send, ShieldCheck } from 'lucide-react';

import { useGuestView } from '@/modules/guest-session/hooks/useGuestView';
import { api } from '@/shared/api';

/** Mounted by App for public links. A new token starts with a clean view and proposal draft. */
export default function GuestSessionView() {
  const { token = '' } = useParams();
  return <GuestSession key={token} token={token} />;
}

function GuestSession({ token }: { token: string }) {
  const { data, error, refresh } = useGuestView(token);
  // Visitors choose a display name for the proposal.
  const [guestName, setGuestName] = useState('Guest');
  // Keep the draft until the server confirms the submission.
  const [proposalDraft, setProposalDraft] = useState('');
  // Prevent a second submission while the first is in progress.
  const [sending, setSending] = useState(false);
  // Feedback belongs to this form and must not hide the read-only conversation.
  const [sentNotice, setSentNotice] = useState<string | null>(null);

  const handlePropose = async (e: FormEvent) => {
    e.preventDefault();
    if (!proposalDraft.trim() || sending) return;
    setSending(true);
    setSentNotice(null);
    try {
      const res = await api.guest.propose(token, { guestName: guestName.trim() || 'Guest', message: proposalDraft.trim() });
      if (res.ok) {
        setProposalDraft('');
        setSentNotice('已提交消息提议，等待会话主人批准。');
        refresh();
      } else {
        setSentNotice(`提交失败 (HTTP ${res.status})，已保留草稿。`);
        if (res.status === 404 || res.status === 410) refresh();
      }
    } catch {
      setSentNotice('网络异常，未能确认提交结果，已保留草稿。');
    } finally {
      setSending(false);
    }
  };

  if (error) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-6 text-center">
        <div className="max-w-md space-y-2 rounded-2xl border border-border bg-card p-6">
          <h1 className="text-base font-semibold text-foreground">访客链接不可用</h1>
          <p className="text-xs text-muted-foreground">{error}</p>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/80 px-4 py-3 backdrop-blur-sm">
        <div>
          <div className="flex items-center gap-2">
            <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-primary">
              Guest Live View · {data.provider}
            </span>
            <h1 className="text-sm font-semibold">{data.title}</h1>
            {data.isProcessing && <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />}
          </div>
          <p className="mt-0.5 flex items-center gap-1 text-[11px] text-muted-foreground">
            <ShieldCheck className="h-3 w-3 text-emerald-500" />
            只读围观链接 · 有效期至 {new Date(data.expiresAt).toLocaleString()}
          </p>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-3 p-4">
        {data.messages.map((msg) => (
          <div
            key={msg.id}
            className={`rounded-xl border p-3 text-sm ${
              msg.role === 'user'
                ? 'ml-auto max-w-[85%] border-primary/30 bg-primary/10'
                : msg.kind === 'tool_use'
                  ? 'border-border/60 bg-muted/40 font-mono text-xs text-muted-foreground'
                  : 'border-border bg-card'
            }`}
          >
            {msg.kind === 'tool_use' ? (
              <div>🔧 Tool: {msg.toolName} ({msg.status || 'completed'})</div>
            ) : (
              <div className="whitespace-pre-wrap break-words">{msg.content}</div>
            )}
          </div>
        ))}
      </main>

      {data.allowProposals && (
        <footer className="sticky bottom-0 border-t border-border bg-background/95 p-3 backdrop-blur-sm">
          <div className="mx-auto max-w-4xl space-y-2">
            {sentNotice && <div role="status" className="text-xs text-muted-foreground">{sentNotice}</div>}
            <form onSubmit={(e) => void handlePropose(e)} className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={guestName}
                onChange={(e) => setGuestName(e.target.value)}
                placeholder="你的昵称"
                className="w-28 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
              />
              <input
                type="text"
                value={proposalDraft}
                disabled={sending}
                onChange={(e) => setProposalDraft(e.target.value)}
                placeholder="向会话主人提议一条消息（批准后发送给 Agent）…"
                className="min-w-[200px] flex-1 rounded-lg border border-border bg-background px-3 py-1.5 text-xs"
              />
              <button
                type="submit"
                disabled={!proposalDraft.trim() || sending}
                className="inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                提交提议
              </button>
            </form>
          </div>
        </footer>
      )}
    </div>
  );
}
