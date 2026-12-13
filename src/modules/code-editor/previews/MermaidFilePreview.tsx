import { useState } from 'react';
import { GitBranch, ZoomIn, ZoomOut } from 'lucide-react';

import MermaidDiagram from '@/modules/code-editor/markdown/MermaidDiagram';

export default function MermaidFilePreview({ content }: { content: string }) {
  const [scale, setScale] = useState(1);

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/20 px-3 py-2 text-xs">
        <div className="flex items-center gap-2 font-medium text-foreground">
          <GitBranch className="h-3.5 w-3.5 text-primary" />
          <span>Mermaid 实时图表预览</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.5, Math.round((s - 0.15) * 100) / 100))}
            className="rounded border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="缩小"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setScale(1)}
            className="rounded border border-border px-2 py-0.5 font-mono text-[11px] text-foreground hover:bg-accent"
            title="重置缩放"
          >
            {Math.round(scale * 100)}%
          </button>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(2.2, Math.round((s + 0.15) * 100) / 100))}
            className="rounded border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="放大"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-6">
        <div
          style={{
            transform: `scale(${scale})`,
            transformOrigin: 'top center',
          }}
          className="transition-transform duration-150"
        >
          <MermaidDiagram code={content} />
        </div>
      </div>
    </div>
  );
}
