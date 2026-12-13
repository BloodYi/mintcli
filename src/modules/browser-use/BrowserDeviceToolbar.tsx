import { useEffect, useState } from 'react';
import {
  Circle,
  Download,
  Laptop,
  Monitor,
  Paperclip,
  RotateCcw,
  Smartphone,
  Square,
  Tablet,
} from 'lucide-react';

import type { BrowserRecordingResult } from '@/modules/browser-use/browserRecording';

export type ViewportPreset = {
  id: string;
  label: string;
  width: number;
  height: number;
  icon: 'desktop' | 'laptop' | 'tablet' | 'mobile';
};

export const BROWSER_VIEWPORT_PRESETS: readonly ViewportPreset[] = [
  { id: 'desktop', label: 'Desktop', width: 1280, height: 800, icon: 'desktop' },
  { id: 'wide', label: 'Wide', width: 1440, height: 900, icon: 'laptop' },
  { id: 'tablet', label: 'iPad', width: 768, height: 1024, icon: 'tablet' },
  { id: 'mobile', label: 'iPhone', width: 390, height: 844, icon: 'mobile' },
];

type BrowserDeviceToolbarProps = {
  viewport: { width: number; height: number } | null;
  disabled: boolean;
  onApplyViewport: (width: number, height: number, deviceLabel?: string) => void;
  isRecording: boolean;
  recordingSeconds: number;
  lastRecording: BrowserRecordingResult | null;
  uploadingRecording: boolean;
  onToggleRecording: () => void;
  onDownloadRecording: () => void;
  onAttachRecording?: () => void;
};

function PresetIcon({ icon }: { icon: ViewportPreset['icon'] }) {
  if (icon === 'mobile') return <Smartphone className="h-3.5 w-3.5" />;
  if (icon === 'tablet') return <Tablet className="h-3.5 w-3.5" />;
  if (icon === 'laptop') return <Laptop className="h-3.5 w-3.5" />;
  return <Monitor className="h-3.5 w-3.5" />;
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export default function BrowserDeviceToolbar({
  viewport,
  disabled,
  onApplyViewport,
  isRecording,
  recordingSeconds,
  lastRecording,
  uploadingRecording,
  onToggleRecording,
  onDownloadRecording,
  onAttachRecording,
}: BrowserDeviceToolbarProps) {
  const [widthDraft, setWidthDraft] = useState(String(viewport?.width ?? 1280));
  const [heightDraft, setHeightDraft] = useState(String(viewport?.height ?? 800));

  useEffect(() => {
    if (viewport) {
      setWidthDraft(String(viewport.width));
      setHeightDraft(String(viewport.height));
    }
  }, [viewport]);

  const handleCustomSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const w = Math.max(320, Math.min(2560, Number.parseInt(widthDraft, 10) || 1280));
    const h = Math.max(320, Math.min(2000, Number.parseInt(heightDraft, 10) || 800));
    onApplyViewport(w, h, `${w}x${h}`);
  };

  const handleRotate = () => {
    const w = viewport?.width ?? 1280;
    const h = viewport?.height ?? 800;
    onApplyViewport(h, w, `Rotated ${h}x${w}`);
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-3 py-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-1">
        {BROWSER_VIEWPORT_PRESETS.map((preset) => {
          const active = viewport?.width === preset.width && viewport?.height === preset.height;
          return (
            <button
              key={preset.id}
              type="button"
              disabled={disabled}
              onClick={() => onApplyViewport(preset.width, preset.height, preset.label)}
              title={`${preset.label} (${preset.width}×${preset.height})`}
              className={`inline-flex h-6 items-center gap-1 rounded border px-2 text-[11px] font-medium transition-colors disabled:opacity-40 ${
                active
                  ? 'border-primary/40 bg-primary/15 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              <PresetIcon icon={preset.icon} />
              <span className="hidden sm:inline">{preset.label}</span>
            </button>
          );
        })}

        <button
          type="button"
          disabled={disabled}
          onClick={handleRotate}
          title="旋转横竖屏"
          className="inline-flex h-6 items-center gap-1 rounded border border-border bg-background px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <RotateCcw className="h-3 w-3" />
          <span className="hidden md:inline">旋转</span>
        </button>

        <form onSubmit={handleCustomSubmit} className="ml-1 flex items-center gap-1">
          <input
            type="number"
            aria-label="视口宽度"
            min={320}
            max={2560}
            disabled={disabled}
            value={widthDraft}
            onChange={(e) => setWidthDraft(e.target.value)}
            className="h-6 w-14 rounded border border-border bg-background px-1.5 font-mono text-[11px] text-foreground focus:border-primary focus:outline-none"
          />
          <span className="text-muted-foreground">×</span>
          <input
            type="number"
            aria-label="视口高度"
            min={320}
            max={2000}
            disabled={disabled}
            value={heightDraft}
            onChange={(e) => setHeightDraft(e.target.value)}
            className="h-6 w-14 rounded border border-border bg-background px-1.5 font-mono text-[11px] text-foreground focus:border-primary focus:outline-none"
          />
          <button
            type="submit"
            disabled={disabled}
            className="h-6 rounded border border-border bg-card px-2 text-[11px] text-foreground hover:bg-accent disabled:opacity-40"
          >
            应用
          </button>
        </form>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={disabled && !isRecording}
          onClick={onToggleRecording}
          title={isRecording ? '停止录制 WebM 视频' : '开始录制浏览器画面 (WebM)'}
          className={`inline-flex h-6 items-center gap-1 rounded border px-2 text-[11px] font-medium transition-colors disabled:opacity-40 ${
            isRecording
              ? 'border-red-500/50 bg-red-500/15 text-red-600 dark:text-red-400'
              : 'border-border bg-background text-foreground hover:bg-accent'
          }`}
        >
          {isRecording ? (
            <>
              <Square className="h-3 w-3 fill-current" />
              <span className="font-mono">{formatDuration(recordingSeconds)}</span>
            </>
          ) : (
            <>
              <Circle className="h-3 w-3 fill-red-500 text-red-500" />
              <span>录屏</span>
            </>
          )}
        </button>

        {lastRecording && !isRecording && (
          <>
            <button
              type="button"
              onClick={onDownloadRecording}
              className="inline-flex h-6 items-center gap-1 rounded border border-border bg-card px-2 text-[11px] text-foreground hover:bg-accent"
              title={`下载录屏 (${(lastRecording.sizeBytes / 1024).toFixed(0)} KB)`}
            >
              <Download className="h-3 w-3" />
              <span>下载 WebM ({lastRecording.durationSec}s)</span>
            </button>
            {onAttachRecording && (
              <button
                type="button"
                disabled={uploadingRecording}
                onClick={onAttachRecording}
                className="inline-flex h-6 items-center gap-1 rounded border border-primary/40 bg-primary/10 px-2 text-[11px] font-medium text-primary hover:bg-primary/20 disabled:opacity-50"
                title="上传录屏并将附件引用加入对话批注"
              >
                <Paperclip className="h-3 w-3" />
                <span>{uploadingRecording ? '上传中…' : '发到对话'}</span>
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
