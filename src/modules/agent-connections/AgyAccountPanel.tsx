import { useEffect, useState } from 'react';
import { Copy, ExternalLink, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { api, readApiJson } from '@/shared/api';
import { LLMProviderLogo } from '@/shared/ui';
import type { AgentConnectionChoice } from '@/shared/types';

function targetGoogleVerificationUrl(rawUrl: string, email?: string | null): string {
  const trimmed = rawUrl.trim();
  const cleanEmail = (email || '').trim();
  if (!trimmed.startsWith('https://') || !cleanEmail || !cleanEmail.includes('@') || cleanEmail.toLowerCase() === 'unknown') {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (!(host === 'google.com' || host.endsWith('.google.com'))) return trimmed;
    if (host === 'accounts.google.com') {
      if (parsed.pathname.replace(/\/$/, '') === '/AccountChooser' && !parsed.searchParams.has('Email')) {
        parsed.searchParams.set('Email', cleanEmail);
        return parsed.toString();
      }
      return trimmed;
    }
    const chooser = new URL('https://accounts.google.com/AccountChooser');
    chooser.searchParams.set('Email', cleanEmail);
    chooser.searchParams.set('continue', trimmed);
    return chooser.toString();
  } catch {
    return trimmed;
  }
}

type VerificationResult = {
  subscription_tier?: string | null;
  verification_required: boolean;
  verification_blocked: boolean;
  verification_url?: string | null;
  verification_message?: string | null;
  learn_more_url?: string | null;
};

const button = 'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-2 text-sm disabled:opacity-50';

/**
 * Used by AgentConnections' account manager for one saved agy account: plan, Google account verification,
 * switching and deletion. Verification links expire quickly, so a fresh one is fetched on every click.
 */
export function AgyAccountPanel({ item, isActive, disabled, onUse, onChanged, onDeleted }: {
  item: AgentConnectionChoice;
  isActive: boolean;
  disabled: boolean;
  onUse: () => Promise<void>;
  onChanged: () => Promise<void>;
  onDeleted: () => void;
}) {
  const [busy, setBusy] = useState<'' | 'verify' | 'copy' | 'check' | 'delete' | 'use'>('');
  const [message, setMessage] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [opened, setOpened] = useState(false);
  useEffect(() => { setMessage(''); setConfirmDelete(false); setOpened(false); }, [item.id]);
  const verification = item.verification;
  const locked = disabled || Boolean(busy);

  const act = async (kind: typeof busy, action: () => Promise<void>) => {
    setBusy(kind); setMessage('');
    try { await action(); } catch (error) { setMessage(error instanceof Error ? error.message : '操作失败'); } finally { setBusy(''); }
  };
  const check = async () => readApiJson<VerificationResult>(await api.antigravity.verification(item.accountId));

  const openVerification = () => {
    // Open synchronously inside the click so the browser does not block the popup, then navigate it.
    const popup = window.open('', '_blank');
    void act('verify', async () => {
      try {
        const result = await check();
        if (!result.verification_required) { popup?.close(); setMessage('这个账号已经不需要验证了'); await onChanged(); return; }
        if (!result.verification_url) { popup?.close(); throw new Error('Google 没有返回验证链接，请稍后点“重新检查”'); }
        const targetedUrl = targetGoogleVerificationUrl(result.verification_url, item.email);
        if (popup) { popup.opener = null; popup.location.href = targetedUrl; } else window.open(targetedUrl, '_blank', 'noopener');
        setOpened(true);
        setMessage('已打开 Google 验证页（已自动指定当前账号邮箱）。若浏览器仍落回主账号，可点“复制验证链接”后在无痕窗口打开。');
      } catch (error) { popup?.close(); throw error; }
    });
  };
  const copyVerificationLink = () => void act('copy', async () => {
    const result = await check();
    if (!result.verification_required) { setMessage('这个账号已经不需要验证了'); await onChanged(); return; }
    if (!result.verification_url) throw new Error('Google 没有返回验证链接，请稍后点“重新检查”');
    const targetedUrl = targetGoogleVerificationUrl(result.verification_url, item.email);
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(targetedUrl);
      setMessage('已复制验证链接，请粘贴到无痕窗口或目标账号的浏览器中打开完成验证。');
    } else {
      setMessage(`请复制以下验证链接到无痕窗口打开：${targetedUrl}`);
    }
  });
  const recheck = () => void act('check', async () => {
    const result = await check();
    await onChanged();
    if (result.verification_required) setMessage(result.verification_blocked ? '仍需验证：Google 还没有放行这个账号。验证完成后可能要等一两分钟。' : '账号可用，但 Google 仍提示需要验证。');
    else { setOpened(false); setMessage(`验证已通过${result.subscription_tier ? '，当前权益：' + result.subscription_tier : ''}`); }
  });

  return <section className="space-y-3 rounded-lg border border-border p-3" aria-label="agy 账号详情">
    <div className="flex min-w-0 items-start gap-2.5">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted/70"><LLMProviderLogo provider="antigravity" className="h-4 w-4" /></span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate font-semibold">{item.name}</span>
          {item.subscriptionTier && !verification?.blocked && <span className="rounded-full bg-primary/10 px-1.5 py-px text-[11px] font-semibold text-primary">{item.subscriptionTier}</span>}
          {verification?.required && <span className="rounded-full bg-amber-500/15 px-1.5 py-px text-[11px] font-semibold text-amber-700 dark:text-amber-400">需验证</span>}
          {isActive && <span className="rounded-full bg-muted px-1.5 py-px text-[11px] text-muted-foreground">当前使用</span>}
        </div>
        {item.email && item.email !== item.name && <p className="truncate text-xs text-muted-foreground">{item.email}</p>}
      </div>
    </div>

    {verification?.required && <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm" role="alert">
      <p className="flex items-start gap-1.5 font-medium text-amber-800 dark:text-amber-300"><ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        {verification.blocked ? 'Google 要求验证这个账号，验证前无法读取权益，也不能用它回复。' : 'Google 提示这个账号需要验证，部分权益可能读取不到。'}</p>
      <p className="text-xs text-muted-foreground">验证页需要在登录了 <strong>{item.email || item.name}</strong> 的浏览器里打开；如果浏览器登录的是别的 Google 账号，请先切换。{verification.message ? `（Google：${verification.message}）` : ''}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button + ' border-amber-600/40 bg-amber-600 text-white hover:bg-amber-700'} disabled={locked} onClick={openVerification}>
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />{busy === 'verify' ? '正在获取验证链接…' : '打开 Google 验证'}</button>
        <button type="button" className={button} disabled={locked} onClick={copyVerificationLink}>
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />{busy === 'copy' ? '获取中…' : '复制验证链接'}</button>
        <button type="button" className={button + (opened ? ' bg-primary text-primary-foreground' : '')} disabled={locked} onClick={recheck}>
          <RefreshCw className={'h-3.5 w-3.5' + (busy === 'check' ? ' animate-spin' : '')} aria-hidden="true" />{busy === 'check' ? '检查中…' : '我已完成验证，重新检查'}</button>
      </div>
    </div>}

    <div className="flex flex-wrap items-center gap-2">
      {!isActive && <button type="button" className={button + ' bg-primary text-primary-foreground'} disabled={locked || Boolean(verification?.blocked)} title={verification?.blocked ? '请先完成 Google 验证' : undefined}
        onClick={() => void act('use', async () => { await onUse(); setMessage('已切换到这个账号'); })}>使用此账号</button>}
      {!verification?.required && <button type="button" className={button} disabled={locked} onClick={recheck}>
        <RefreshCw className={'h-3.5 w-3.5' + (busy === 'check' ? ' animate-spin' : '')} aria-hidden="true" />{busy === 'check' ? '检查中…' : '重新检查权益'}</button>}
      <span className="flex-1" />
      {confirmDelete
        ? <>
          <span className="text-xs text-muted-foreground">删除后需重新登录才能再用，聊天记录保留。</span>
          <button type="button" className={button + ' border-destructive/50 bg-destructive text-destructive-foreground'} disabled={locked}
            onClick={() => void act('delete', async () => { await readApiJson(await api.antigravity.removeAccount(item.accountId)); onDeleted(); })}>
            {busy === 'delete' ? '删除中…' : '确认删除'}</button>
          <button type="button" className={button} disabled={locked} onClick={() => setConfirmDelete(false)}>取消</button>
        </>
        : <button type="button" className={button + ' text-destructive'} disabled={locked || isActive} title={isActive ? '正在使用的账号不能删除，请先切换到其他账号' : undefined} onClick={() => setConfirmDelete(true)}>
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />删除账号</button>}
    </div>
    {isActive && <p className="text-xs text-muted-foreground">正在使用的账号不能删除；要删除请先切换到其他账号。</p>}
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>;
}
