import { useTranslation } from 'react-i18next';
import { memo, useEffect, useRef, useState } from 'react';

import {
  readCompanionMode,
  subscribeCompanionMode,
  writeCompanionMode,
  type CompanionMode,
} from '@/modules/animated-themes';
import { useTheme } from '@/shared/context/ThemeContext';
import type { SessionActivity } from '@/shared/types';

type CompanionPose = 'idle' | 'think' | 'type' | 'done';

type DeskCompanionProps = {
  isLoading: boolean;
  activity: SessionActivity | null;
  providerLabel?: string;
};

const POSE_LABELS: Record<CompanionPose, string> = {
  idle: '待命',
  think: '思考中',
  type: '输出中',
  done: '已完成',
};

function resolveOutfitFolder(themeMode: string): 'claude' | 'everforest' | 'kanagawa' {
  if (themeMode === 'agy-everforest') return 'everforest';
  if (themeMode === 'agy-kanagawa') return 'kanagawa';
  return 'claude';
}

function resolveSpritePath(mode: Exclude<CompanionMode, 'off'>, pose: CompanionPose, themeMode: string): string {
  const base = import.meta.env.BASE_URL || '/';
  if (mode === 'dynamic') {
    return `${base}companion/dynamic/${pose}.webp`;
  }
  const outfit = resolveOutfitFolder(themeMode);
  const file =
    pose === 'think'
      ? 'muse-laptop1.webp'
      : pose === 'type'
        ? 'muse-write1.webp'
        : pose === 'done'
          ? 'muse-done.webp'
          : 'muse-idle.webp';
  return `${base}companion/${outfit}/${file}`;
}

function cycleCompanionMode(current: CompanionMode): CompanionMode {
  if (current === 'dynamic') return 'static';
  if (current === 'static') return 'off';
  return 'dynamic';
}

/**
 * Compact desk companion inspired by antigravity-community-kit.
 * Tracks unified session streaming state across Antigravity, Codex, and Claude Code.
 */
function DeskCompanion({ isLoading, activity, providerLabel }: DeskCompanionProps) {
  const { themeMode } = useTheme();
  const [mode, setMode] = useState<CompanionMode>(readCompanionMode);
  const [doneUntil, setDoneUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const wasLoadingRef = useRef(isLoading);

  useEffect(() => subscribeCompanionMode(setMode), []);

  useEffect(() => {
    const finished = wasLoadingRef.current && !isLoading;
    wasLoadingRef.current = isLoading;
    if (!finished) return;
    const expiry = Date.now() + 4000;
    const enterTimer = setTimeout(() => {
      setDoneUntil(expiry);
      setNow(Date.now());
    }, 0);
    const exitTimer = setTimeout(() => setNow(Date.now() + 10), 4050);
    return () => {
      clearTimeout(enterTimer);
      clearTimeout(exitTimer);
    };
  }, [isLoading]);

  const { t } = useTranslation('chat');
  const label = t('composer.companion');
  if (mode === 'off') return <button type="button" aria-pressed={false} onClick={() => writeCompanionMode('dynamic')}>{label}</button>;

  const justFinished = !isLoading && doneUntil > now;
  const rawStatus = activity?.statusText?.trim() || '';
  const lowerStatus = rawStatus.toLowerCase();
  const pose: CompanionPose = isLoading
    ? /think|reason|tool|search|read|exec|plan|思考|推理|搜索|读取|执行/.test(lowerStatus)
      ? 'think'
      : 'type'
    : justFinished
      ? 'done'
      : 'idle';

  const spriteSrc = resolveSpritePath(mode, pose, themeMode);
  const statusText = rawStatus || POSE_LABELS[pose];
  const modeLabel = mode === 'dynamic' ? '动态' : '换装';

  return (
    <button
      type="button"
      onClick={() => writeCompanionMode(cycleCompanionMode(mode))}
      title={`桌边搭子（${modeLabel}）· ${providerLabel ? `${providerLabel} · ` : ''}${statusText} — 点击切换动态 / 换装 / 隐藏`}
      aria-label={`${label} · ${statusText}`}
      className="group inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-card/90 py-0.5 pl-1 pr-2.5 text-[11px] text-muted-foreground shadow-sm backdrop-blur-sm transition-all hover:border-primary/40 hover:text-foreground"
    >
      <img
        src={spriteSrc}
        alt=""
        width={26}
        height={26}
        className="h-6 w-6 shrink-0 rounded-full object-contain transition-transform duration-200 group-hover:scale-110"
      />
      <span className="max-w-52 truncate font-medium text-foreground/90">{label} · {statusText}</span>
      <span className="hidden rounded bg-primary/10 px-1 py-0.5 text-[9px] font-semibold text-primary sm:inline">
        {modeLabel}
      </span>
    </button>
  );
}

export default memo(DeskCompanion);
