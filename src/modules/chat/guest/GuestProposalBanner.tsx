import { useCallback, useEffect, useState } from 'react';
import { Check, UserRoundCheck, X } from 'lucide-react';

import { api } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';

type GuestProposal = {
  id: string;
  sessionId: string;
  guestName: string;
  message: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
};

/**
 * Displays pending guest message proposals above ChatComposer so the owner can
 * approve & send or reject before anything reaches the Agent.
 */
export default function GuestProposalBanner({ sessionId }: { sessionId: string | null }) {
  const { subscribe } = useWebSocket();
  const [proposals, setProposals] = useState<GuestProposal[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!sessionId) {
      setProposals([]);
      return;
    }
    try {
      const res = await api.guestLinks.listForSession(sessionId);
      if (res.ok) {
        const json = (await res.json()) as { data?: { proposals?: GuestProposal[] } };
        setProposals((json.data?.proposals ?? []).filter((p) => p.status === 'pending'));
      }
    } catch {
      // ignore in tests
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!sessionId) return undefined;
    return subscribe((raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const frame = raw as { kind?: string; sessionId?: string; proposal?: GuestProposal };
      if (frame.kind === 'guest_proposal_updated' && frame.sessionId === sessionId && frame.proposal) {
        const p = frame.proposal;
        setProposals((prev) => {
          const rest = prev.filter((item) => item.id !== p.id);
          return p.status === 'pending' ? [p, ...rest] : rest;
        });
      }
    });
  }, [sessionId, subscribe]);

  if (proposals.length === 0) return null;

  const act = async (id: string, approve: boolean) => {
    setBusyId(id);
    try {
      if (approve) await api.guestLinks.approveProposal(id);
      else await api.guestLinks.rejectProposal(id);
      setProposals((prev) => prev.filter((p) => p.id !== id));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="mx-auto mb-2 max-w-[var(--mint-chat-max-width,54.25rem)] space-y-1.5">
      {proposals.map((p) => (
        <div
          key={p.id}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sky-500/35 bg-sky-500/[0.06] px-3 py-2 text-xs"
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <UserRoundCheck className="h-3.5 w-3.5 text-sky-500" />
              <span>访客 {p.guestName} 提议发送消息：</span>
            </div>
            <p className="mt-0.5 truncate text-muted-foreground" title={p.message}>
              {p.message}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={busyId === p.id}
              onClick={() => void act(p.id, false)}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] hover:bg-accent"
            >
              <X className="h-3 w-3" />
              拒绝
            </button>
            <button
              type="button"
              disabled={busyId === p.id}
              onClick={() => void act(p.id, true)}
              className="inline-flex items-center gap-1 rounded-md bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-700"
            >
              <Check className="h-3 w-3" />
              批准并发送
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
