import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Search, Table2 } from 'lucide-react';

type DelimitedTablePreviewProps = {
  content: string;
  filename: string;
};

type SortState = {
  col: number;
  dir: 'asc' | 'desc';
} | null;

const INITIAL_ROW_LIMIT = 400;

/** RFC 4180-aware delimited text parser supporting CSV and TSV. */
export function parseDelimitedText(text: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Drop trailing blank line produced by trailing newline.
  while (rows.length > 0 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') {
    rows.pop();
  }
  return rows;
}

export default function DelimitedTablePreview({ content, filename }: DelimitedTablePreviewProps) {
  const delimiter: ',' | '\t' = filename.toLowerCase().endsWith('.tsv') ? '\t' : ',';
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<SortState>(null);
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_ROW_LIMIT);

  const parsed = useMemo(() => parseDelimitedText(content, delimiter), [content, delimiter]);
  const headers = useMemo(() => parsed[0] ?? [], [parsed]);
  const dataRows = useMemo(() => parsed.slice(1), [parsed]);

  const filteredAndSorted = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    let rows = needle
      ? dataRows.filter((row) => row.some((cell) => cell.toLowerCase().includes(needle)))
      : dataRows;

    if (sort) {
      const { col, dir } = sort;
      rows = [...rows].sort((a, b) => {
        const av = a[col] ?? '';
        const bv = b[col] ?? '';
        const an = Number(av);
        const bn = Number(bv);
        let cmp: number;
        if (av !== '' && bv !== '' && Number.isFinite(an) && Number.isFinite(bn)) {
          cmp = an - bn;
        } else {
          cmp = av.localeCompare(bv, undefined, { numeric: true, sensitivity: 'base' });
        }
        return dir === 'asc' ? cmp : -cmp;
      });
    }
    return rows;
  }, [dataRows, filter, sort]);

  const toggleSort = (colIndex: number) => {
    setSort((prev) => {
      if (!prev || prev.col !== colIndex) return { col: colIndex, dir: 'asc' };
      if (prev.dir === 'asc') return { col: colIndex, dir: 'desc' };
      return null;
    });
  };

  if (parsed.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        空表格文件
      </div>
    );
  }

  const displayedRows = filteredAndSorted.slice(0, visibleLimit);

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/20 px-3 py-2 text-xs">
        <div className="flex items-center gap-2 text-muted-foreground">
          <Table2 className="h-3.5 w-3.5 text-primary" />
          <span className="font-medium text-foreground">
            {delimiter === '\t' ? 'TSV 表格预览' : 'CSV 表格预览'}
          </span>
          <span>
            {filteredAndSorted.length} 行 × {headers.length} 列
            {filter.trim() ? `（总计 ${dataRows.length} 行）` : ''}
          </span>
        </div>
        <div className="relative w-56 max-w-full">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setVisibleLimit(INITIAL_ROW_LIMIT);
            }}
            placeholder="筛选表格内容…"
            className="h-7 w-full rounded-md border border-border bg-background pl-7 pr-2 text-xs text-foreground focus:border-primary focus:outline-none"
          />
        </div>
      </div>

      <div className="flex-1 overflow-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur">
            <tr>
              <th className="w-10 border-b border-r border-border px-2 py-1.5 text-right font-mono text-[10px] text-muted-foreground">
                #
              </th>
              {headers.map((colName, idx) => {
                const isActive = sort?.col === idx;
                return (
                  <th
                    key={`${idx}-${colName}`}
                    className="border-b border-r border-border px-2.5 py-1.5 font-semibold text-foreground"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort(idx)}
                      className="inline-flex items-center gap-1 text-left hover:text-primary"
                    >
                      <span className="max-w-[240px] truncate">{colName || `Col ${idx + 1}`}</span>
                      {isActive ? (
                        sort.dir === 'asc' ? (
                          <ArrowUp className="h-3 w-3 text-primary" />
                        ) : (
                          <ArrowDown className="h-3 w-3 text-primary" />
                        )
                      ) : (
                        <ArrowUpDown className="h-3 w-3 opacity-35" />
                      )}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {displayedRows.map((row, rowIdx) => (
              <tr
                key={rowIdx}
                className="border-b border-border/60 odd:bg-background even:bg-muted/15 hover:bg-accent/35"
              >
                <td className="border-r border-border/60 px-2 py-1 text-right font-mono text-[10px] text-muted-foreground">
                  {rowIdx + 1}
                </td>
                {headers.map((_, colIdx) => (
                  <td
                    key={colIdx}
                    className="max-w-[320px] truncate border-r border-border/60 px-2.5 py-1 font-mono text-[11px] text-foreground"
                    title={row[colIdx] ?? ''}
                  >
                    {row[colIdx] ?? ''}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>

        {filteredAndSorted.length > visibleLimit && (
          <div className="flex items-center justify-center border-t border-border p-3">
            <button
              type="button"
              onClick={() => setVisibleLimit((prev) => prev + 400)}
              className="rounded-md border border-border bg-card px-3 py-1 text-xs font-medium text-foreground hover:bg-accent"
            >
              加载更多行（剩余 {filteredAndSorted.length - visibleLimit} 行）
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
