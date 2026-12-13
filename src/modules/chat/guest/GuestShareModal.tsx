import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Link2, Loader2, Share2, Trash2, X } from 'lucide-react';

import { api } from '@/shared/api';

type GuestLinkItem = {
  token: string;
  sessionId: string;
  allowProposals: boolean;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
};

type GuestShareModalProps = {
  isOpen: boolean;
  sessionId: string;
  onClose: () => void;
};

export default function GuestShareModal({ isOpen, sessionId, onClose }: GuestShareModalProps) {
  const [links, setLinks] = useState<GuestLinkItem[]>([]);
  const [allowProposals, setAllowProposals] = useState(true);
  const [ttlHours, setTtlHours] = useState(24);
  const [creating, setCreating] = useState(false);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!isOpen || !sessionId) return;
    const res = await api.guestLinks.listForSession(sessionId).catch(() => null);
    if (res?.ok) {
      const json = (await res.json()) as { data?: { links?: GuestLinkItem[] } };
      setLinks(Array.isArray(json.data?.links) ? json.data.links : []);
    }
  }, [isOpen, sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!isOpen) return null;

  const buildShareUrl = (token: string) => `${window.location.origin}/guest/${token}`;

  const handleCreate = async () => {
    setCreating(true);
    try {
      const res = await api.guestLinks.create({ sessionId, ttlHours, allowProposals });
      if (res.ok) {
        await load();
      }
    } finally {
      setCreating(false);
    }
  };

  const handleCopy = (token: string) => {
    void navigator.clipboard?.writeText(buildShareUrl(token)).then(() => {
      setCopiedToken(token);
      window.setTimeout(() => setCopiedToken(null), 1800);
    });
  };

  const handleRevoke = async (token: string) => {
    await api.guestLinks.revoke(token);
    await load();
  };

  const modal = (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
      <div className="w-full max-w-md space-y-4 rounded-2xl border border-border bg-background p-4 text-xs shadow-2xl">
        <div className="flex items-center justify-between border-b border-border pb-2.5">
          <div className="flex items-center gap-2">
            <Share2 className="h-4 w-4 text-primary" />
            <div>
              <h3 className="text-sm font-semibold text-foreground">访客临时围观链接（Guest Links）</h3>
              <p className="text-[11px] text-muted-foreground">
                免登录只读实时围观此会话，访客提议的消息必须经你确认才会发给 Agent。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭分享弹窗"
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-2 rounded-xl border border-border bg-muted/30 p-3">
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={allowProposals}
                onChange={(e) => setAllowProposals(e.target.checked)}
                className="h-3.5 w-3.5 accent-primary"
              />
              允许访客提议消息（需主人审批）
            </label>
            <select
              value={ttlHours}
              onChange={(e) => setTtlHours(Number(e.target.value))}
              className="rounded border border-border bg-background px-2 py-1 text-[11px]"
            >
              <option value={6}>6 小时</option>
              <option value={24}>24 小时</option>
              <option value={72}>3 天</option>
            </select>
          </div>
          <button
            type="button"
            disabled={creating}
            onClick={() => void handleCreate()}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />}
            生成临时链接
          </button>
        </div>

        <div className="max-h-56 space-y-1.5 overflow-y-auto">
          {links.length === 0 ? (
            <p className="text-center text-[11px] text-muted-foreground">暂无访客链接。</p>
          ) : (
            links.map((link) => {
              const expired = Date.parse(link.expiresAt) <= Date.now();
              const inactive = Boolean(link.revokedAt) || expired;
              return (
                <div
                  key={link.token}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border px-2.5 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-[11px] text-foreground">
                      /guest/{link.token.slice(0, 14)}…
                    </div>
                    <div className="text-[10px] text-muted-foreground">
                      {link.revokedAt ? '已撤销' : expired ? '已过期' : `有效期至 ${new Date(link.expiresAt).toLocaleString()}`}
                      {link.allowProposals ? ' · 允许提议' : ' · 纯只读'}
                    </div>
                  </div>
                  {!inactive && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleCopy(link.token)}
                        className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[10px] hover:bg-accent"
                      >
                        {copiedToken === link.token ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                        {copiedToken === link.token ? '已复制' : '复制'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRevoke(link.token)}
                        className="rounded border border-destructive/30 p-1 text-destructive hover:bg-destructive/10"
                        title="撤销链接"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
