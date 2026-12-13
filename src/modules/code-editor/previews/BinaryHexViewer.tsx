import { useEffect, useMemo, useState } from 'react';
import { Binary, Loader2, Search } from 'lucide-react';

import { api } from '@/shared/api';

type BinaryHexViewerProps = {
  projectId: string | null;
  filePath: string;
};

type BinaryPreviewPayload = {
  path: string;
  size: number;
  previewBytes: number;
  base64: string;
  truncated: boolean;
};

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function formatHexRows(bytes: Uint8Array, bytesPerRow = 16): Array<{ offset: string; hex: string; ascii: string }> {
  const rows: Array<{ offset: string; hex: string; ascii: string }> = [];
  for (let offset = 0; offset < bytes.length; offset += bytesPerRow) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + bytesPerRow));
    const hexParts: string[] = [];
    let ascii = '';
    for (let i = 0; i < bytesPerRow; i += 1) {
      if (i < slice.length) {
        const b = slice[i];
        hexParts.push(b.toString(16).padStart(2, '0'));
        ascii += b >= 32 && b <= 126 ? String.fromCharCode(b) : '.';
      } else {
        hexParts.push('  ');
        ascii += ' ';
      }
    }
    const leftHex = hexParts.slice(0, 8).join(' ');
    const rightHex = hexParts.slice(8).join(' ');
    rows.push({
      offset: offset.toString(16).padStart(8, '0'),
      hex: `${leftHex}  ${rightHex}`,
      ascii,
    });
  }
  return rows;
}

export default function BinaryHexViewer({ projectId, filePath }: BinaryHexViewerProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [payload, setPayload] = useState<BinaryPreviewPayload | null>(null);
  const [filter, setFilter] = useState('');

  useEffect(() => {
    if (!projectId || !filePath) {
      setPayload(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api
      .readBinaryPreview(projectId, filePath, 32 * 1024)
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as BinaryPreviewPayload;
        if (!cancelled) {
          setPayload(data);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '加载二进制预览失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, filePath]);

  const rows = useMemo(() => {
    if (!payload?.base64) return [];
    try {
      const bytes = decodeBase64Bytes(payload.base64);
      return formatHexRows(bytes);
    } catch {
      return [];
    }
  }, [payload]);

  const filteredRows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter(
      (r) => r.offset.includes(needle) || r.hex.includes(needle) || r.ascii.toLowerCase().includes(needle),
    );
  }, [filter, rows]);

  if (!projectId) {
    return null;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/20 px-3 py-2 text-xs">
        <div className="flex items-center gap-2 text-muted-foreground">
          <Binary className="h-3.5 w-3.5 text-primary" />
          <span className="font-medium text-foreground">十六进制 Hex 预览</span>
          {payload && (
            <span>
              共 {payload.size.toLocaleString()} 字节
              {payload.truncated ? `（仅预览前 ${(payload.previewBytes / 1024).toFixed(0)} KB）` : ''}
            </span>
          )}
        </div>
        <div className="relative w-48 max-w-full">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="过滤 Hex 或 ASCII…"
            className="h-7 w-full rounded-md border border-border bg-background pl-6 pr-2 text-xs text-foreground focus:border-primary focus:outline-none"
          />
        </div>
      </div>

      {loading ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>读取字节流中…</span>
        </div>
      ) : error ? (
        <div className="p-6 text-center text-xs text-destructive">{error}</div>
      ) : (
        <div className="flex-1 overflow-auto p-3 font-mono text-[11px] leading-5">
          {filteredRows.length === 0 ? (
            <div className="py-8 text-center text-muted-foreground">无匹配字节行</div>
          ) : (
            <div className="min-w-[540px] space-y-0.5">
              {filteredRows.map((row) => (
                <div key={row.offset} className="flex items-center gap-4 rounded px-1.5 hover:bg-muted/40">
                  <span className="select-none text-primary/80">{row.offset}</span>
                  <span className="text-foreground">{row.hex}</span>
                  <span className="border-l border-border/60 pl-3 text-muted-foreground">{row.ascii}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
