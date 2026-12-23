import { ChevronRight } from 'lucide-react';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, readApiJson } from '@/shared/api';
import type { ReplyModelEvidence, ReplyModelIndex } from '@/shared/types';
import { formatMonitorDuration, formatTokenSpeed } from '@/shared/utils';

type Lookup = { index: ReplyModelIndex | null; ids: Map<string, ReplyModelEvidence | null>; times: Map<string, ReplyModelEvidence | null> };
const ReplyModelsContext = createContext<Lookup>({ index: null, ids: new Map(), times: new Map() });
function buildLookup(index: ReplyModelIndex | null): Lookup {
  const ids = new Map<string, ReplyModelEvidence | null>();
  const times = new Map<string, ReplyModelEvidence | null>();
  const add = (map: typeof ids, key: string, record: ReplyModelEvidence) => {
    if (!key) return;
    const previous = map.get(key);
    map.set(key, previous === undefined || previous && previous.requestedModel === record.requestedModel && previous.reportedModel === record.reportedModel ? record : null);
  };
  if (index) for (const record of index.models) {
    for (const id of record.messageIds) add(ids, id, record);
    add(times, timestampKey(record.timestamp), record);
  }
  return { index, ids, times };
}

/** Adds an answer to the index it continues, which is returned as it is when nothing in it changed. */
function applyAnswer(previous: ReplyModelIndex | null, answer: ReplyModelIndex): ReplyModelIndex {
  if (!previous) return answer;
  const from = answer.from ?? 0;
  if (previous.status === answer.status && previous.models.length === from + answer.models.length
      && JSON.stringify(previous.models.slice(from)) === JSON.stringify(answer.models)) return previous;
  return { ...answer, models: [...previous.models.slice(0, from), ...answer.models] };
}

/**
 * Used by TokenMonitorProvider to share one metadata poll across every visible reply.
 * New records only come from a running response, so an idle or hidden page asks less often.
 */
export function ReplyModelProvider({ sessionId, responding, children }: { sessionId?: string | null; responding?: boolean; children: ReactNode }) {
  // Keep the index tied to its session so late reads never label another conversation.
  const [index, setIndex] = useState<ReplyModelIndex | null>(null);
  const latestRef = useRef<ReplyModelIndex | null>(null);
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController(); let cancelled = false; let reading = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (reading) return;
      reading = true; clearTimeout(timer);
      const previous = latestRef.current?.sessionId === sessionId ? latestRef.current : null;
      try {
        const answer = await readApiJson<ReplyModelIndex>(await api.tokenMonitor.replyModels(sessionId, previous?.tag, controller.signal));
        if (!cancelled && answer.sessionId === sessionId) latestRef.current = applyAnswer(previous, answer);
      } catch { if (!cancelled) latestRef.current = { sessionId, status: 'error', models: previous?.models ?? [] }; }
      reading = false;
      if (cancelled) return;
      setIndex(latestRef.current);
      timer = setTimeout(poll, document.hidden ? 60000 : responding ? 3000 : 15000);
    };
    const onVisible = () => { if (!document.hidden) void poll(); };
    document.addEventListener('visibilitychange', onVisible);
    void poll();
    return () => { cancelled = true; controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [responding, sessionId]);
  const lookup = useMemo(() => buildLookup(index?.sessionId === sessionId ? index : null), [index, sessionId]);
  return <ReplyModelsContext.Provider value={lookup}>{children}</ReplyModelsContext.Provider>;
}

function timestampKey(value: string | number | Date) {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d{10,13}(?:\.\d+)?$/.test(value) ? Number(value) : null;
  const time = number !== null ? number * (number < 1e12 ? 1000 : 1) : new Date(value).getTime();
  return Number.isFinite(time) ? String(time) : '';
}

/** Used by chat MessageComponent: a one-line, expandable request/response model annotation under each reply. */
export function ReplyModelDetails({ sessionId, messageId, timestamp, model, provider }: {
  sessionId: string | null; messageId?: string; timestamp: string | number | Date; model?: string; provider: string;
}) {
  const context = useContext(ReplyModelsContext);
  const index = context.index?.sessionId === sessionId ? context.index : null;
  const lookup = index ? context : { ids: new Map<string, ReplyModelEvidence | null>(), times: new Map<string, ReplyModelEvidence | null>() };
  // Prefer exact native ids. Only an unambiguous, exact timestamp can bridge
  // legacy rows whose normalizer did not retain ids; never use nearest/last model.
  const hasId = messageId && lookup.ids.has(messageId);
  const record = (hasId ? lookup.ids.get(messageId) : null) || lookup.times.get(timestampKey(timestamp));
  const used = record?.requestedModel || model || '未记录';
  const nativeClaudeModel = provider === 'claude' && model && !model.startsWith('<') ? model : null;
  const reported = record ? record.reportedModel : hasId ? null : nativeClaudeModel;
  const real = reported || (index?.sessionId === sessionId && index.status === 'error' ? '读取失败' : !index && sessionId ? '读取中…' : '未报告');
  const speedLabel = formatTokenSpeed(record?.tokensPerSec);
  const durationLabel = formatMonitorDuration(record?.durationMs);
  const transportLabel = record?.transport === 'claude_agy'
    ? 'Claude → agy'
    : record?.transport === 'acp'
      ? 'ACP'
      : record?.transport === 'cli'
        ? 'CLI'
        : null;
  const channelDetails = [transportLabel, ...(record?.plugins || [])].filter(Boolean);
  // One quiet line per reply; the full request/response evidence stays one click away.
  const differs = Boolean(reported && reported !== used);
  const headline = differs ? `${used} → ${reported}` : reported || used;
  return <details className="group mt-1 w-fit max-w-full text-[11px] text-muted-foreground" aria-label="回复模型信息">
    <summary className="flex cursor-pointer select-none list-none items-center gap-1 rounded px-0.5 hover:text-foreground [&::-webkit-details-marker]:hidden" title="展开：使用模型、真实返回模型、速度与通道">
      <ChevronRight aria-hidden="true" className="h-3 w-3 shrink-0 transition-transform group-open:rotate-90" />
      <span className="min-w-0 truncate font-mono">{headline}</span>
      {speedLabel && <span className="shrink-0 font-mono text-emerald-700 dark:text-emerald-400">· {speedLabel}{durationLabel ? ` · ${durationLabel}` : ''}</span>}
    </summary>
    <dl className="mt-1 grid min-w-0 gap-0.5 pl-4">
      <div className="break-all"><dt className="inline">使用模型：</dt><dd className="inline font-mono">{used}</dd></div>
      <div className="break-all"><dt className="inline">真实返回模型：</dt><dd className="inline font-mono">{real}</dd></div>
      {speedLabel && <div className="break-all"><dt className="inline">生成速度：</dt><dd className="inline font-mono text-emerald-700 dark:text-emerald-400">{speedLabel}{durationLabel ? ` (${durationLabel})` : ''}</dd></div>}
      {channelDetails.length > 0 && <div className="break-all"><dt className="inline">通道与插件：</dt><dd className="inline font-mono">{channelDetails.join(' · ')}</dd></div>}
    </dl>
  </details>;
}
