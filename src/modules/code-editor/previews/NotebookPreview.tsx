import { useMemo } from 'react';
import { AlertCircle, BookOpen, Code2, FileText } from 'lucide-react';

import MarkdownPreview from '@/modules/code-editor/markdown/MarkdownPreview';

type NotebookOutput = {
  output_type?: string;
  name?: string;
  text?: string | string[];
  data?: Record<string, string | string[]>;
  ename?: string;
  evalue?: string;
  traceback?: string[];
};

type NotebookCell = {
  cell_type?: 'markdown' | 'code' | 'raw' | string;
  execution_count?: number | null;
  source?: string | string[];
  outputs?: NotebookOutput[];
};

type ParsedNotebook = {
  cells: NotebookCell[];
  kernelName: string;
  language: string;
  error?: string;
};

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;

function joinLines(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.join('');
  return typeof value === 'string' ? value : '';
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

export function parseJupyterNotebook(raw: string): ParsedNotebook {
  try {
    const parsed = JSON.parse(raw) as {
      cells?: NotebookCell[];
      metadata?: {
        kernelspec?: { display_name?: string; name?: string; language?: string };
        language_info?: { name?: string };
      };
    };
    const cells = Array.isArray(parsed.cells) ? parsed.cells : [];
    const kernelName = parsed.metadata?.kernelspec?.display_name
      || parsed.metadata?.kernelspec?.name
      || 'Jupyter Notebook';
    const language = parsed.metadata?.language_info?.name
      || parsed.metadata?.kernelspec?.language
      || 'python';
    return { cells, kernelName, language };
  } catch (err) {
    return {
      cells: [],
      kernelName: 'Notebook',
      language: 'python',
      error: err instanceof Error ? err.message : 'Invalid JSON in .ipynb file',
    };
  }
}

function renderCellOutput(output: NotebookOutput, index: number) {
  if (output.output_type === 'stream') {
    const text = stripAnsi(joinLines(output.text));
    const isErr = output.name === 'stderr';
    return (
      <pre
        key={index}
        className={`overflow-x-auto whitespace-pre-wrap rounded-md border px-2.5 py-2 font-mono text-[11px] leading-relaxed ${
          isErr
            ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
            : 'border-border/70 bg-muted/40 text-foreground'
        }`}
      >
        {text}
      </pre>
    );
  }

  if (output.output_type === 'error') {
    const trace = Array.isArray(output.traceback) && output.traceback.length > 0
      ? stripAnsi(output.traceback.join('\n'))
      : `${output.ename || 'Error'}: ${output.evalue || ''}`;
    return (
      <pre
        key={index}
        className="overflow-x-auto whitespace-pre-wrap rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 font-mono text-[11px] text-destructive"
      >
        {trace}
      </pre>
    );
  }

  const data = output.data ?? {};
  const png = joinLines(data['image/png']).trim();
  if (png) {
    return (
      <div key={index} className="overflow-x-auto rounded-md border border-border bg-white p-2">
        <img src={`data:image/png;base64,${png}`} alt="Notebook output" className="max-w-full" />
      </div>
    );
  }

  const jpeg = joinLines(data['image/jpeg']).trim();
  if (jpeg) {
    return (
      <div key={index} className="overflow-x-auto rounded-md border border-border bg-white p-2">
        <img src={`data:image/jpeg;base64,${jpeg}`} alt="Notebook output" className="max-w-full" />
      </div>
    );
  }

  const plain = stripAnsi(joinLines(data['text/plain']));
  if (plain) {
    return (
      <pre
        key={index}
        className="overflow-x-auto whitespace-pre-wrap rounded-md border border-border/70 bg-muted/30 px-2.5 py-2 font-mono text-[11px] text-foreground"
      >
        {plain}
      </pre>
    );
  }

  return null;
}

export default function NotebookPreview({ content }: { content: string }) {
  const notebook = useMemo(() => parseJupyterNotebook(content), [content]);

  if (notebook.error) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="flex max-w-md items-start gap-2.5 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-semibold">无法解析 Jupyter Notebook</p>
            <p className="mt-1 opacity-90">{notebook.error}</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/20 px-4 py-2 text-xs text-muted-foreground">
        <div className="flex items-center gap-2">
          <BookOpen className="h-3.5 w-3.5 text-primary" />
          <span className="font-medium text-foreground">{notebook.kernelName}</span>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{notebook.language}</span>
        </div>
        <span>{notebook.cells.length} cells</span>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6">
        {notebook.cells.map((cell, idx) => {
          const source = joinLines(cell.source);
          if (cell.cell_type === 'markdown') {
            return (
              <div key={idx} className="rounded-xl border border-border/60 bg-card/40 px-4 py-3">
                <div className="mb-1.5 flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                  <FileText className="h-3 w-3" />
                  <span>Markdown #{idx + 1}</span>
                </div>
                <div className="prose prose-sm max-w-none dark:prose-invert">
                  <MarkdownPreview content={source} />
                </div>
              </div>
            );
          }

          return (
            <div key={idx} className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex items-center justify-between border-b border-border/60 bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
                <span className="inline-flex items-center gap-1.5 font-mono">
                  <Code2 className="h-3 w-3 text-primary" />
                  In [{cell.execution_count ?? ' '}]
                </span>
                <span className="uppercase">{cell.cell_type || 'code'}</span>
              </div>
              <pre className="overflow-x-auto bg-zinc-950/95 p-3 font-mono text-xs leading-relaxed text-zinc-100">
                <code>{source}</code>
              </pre>
              {Array.isArray(cell.outputs) && cell.outputs.length > 0 && (
                <div className="space-y-2 border-t border-border/60 bg-background/80 p-3">
                  {cell.outputs.map((output, outIdx) => renderCellOutput(output, outIdx))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
