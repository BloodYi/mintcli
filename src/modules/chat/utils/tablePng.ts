/**
 * Renders an HTML `<table>` onto a crisp 2x HiDPI `<canvas>` and exports it as PNG
 * (clipboard copy with download fallback) or CSV text. Zero external runtime dependencies.
 */

export type ExtractedTableData = {
  headers: string[];
  rows: string[][];
};

export function extractTableData(tableEl: HTMLTableElement): ExtractedTableData {
  const headers: string[] = [];
  const rows: string[][] = [];

  const theadRows = Array.from(tableEl.querySelectorAll('thead tr'));
  if (theadRows.length > 0) {
    const cells = Array.from(theadRows[0].querySelectorAll('th, td'));
    for (const cell of cells) {
      headers.push((cell.textContent || '').trim().replace(/\s+/g, ' '));
    }
  }

  const bodyRows = Array.from(tableEl.querySelectorAll('tbody tr'));
  const targetRows = bodyRows.length > 0 ? bodyRows : Array.from(tableEl.querySelectorAll('tr')).slice(headers.length > 0 ? 1 : 0);
  for (const tr of targetRows) {
    const cells = Array.from(tr.querySelectorAll('th, td'));
    if (cells.length === 0) continue;
    rows.push(cells.map((cell) => (cell.textContent || '').trim().replace(/\s+/g, ' ')));
  }

  if (headers.length === 0 && rows.length > 0) {
    headers.push(...rows.shift()!);
  }

  return { headers, rows };
}

export function tableDataToCsv(data: ExtractedTableData): string {
  const escapeCell = (value: string) => {
    if (/[",\r\n]/.test(value)) {
      return `"${value.replace(/"/g, '""')}"`;
    }
    return value;
  };
  const allRows = [data.headers, ...data.rows].filter((r) => r.length > 0);
  return allRows.map((row) => row.map(escapeCell).join(',')).join('\n');
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  if (!text) return [''];
  const lines: string[] = [];
  let current = '';
  for (const ch of Array.from(text)) {
    const candidate = current + ch;
    if (ctx.measureText(candidate).width > maxWidth && current) {
      lines.push(current);
      current = ch;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

export async function renderTableToPngBlob(
  tableEl: HTMLTableElement,
  isDark = false,
): Promise<Blob> {
  const data = extractTableData(tableEl);
  const colCount = Math.max(data.headers.length, ...data.rows.map((r) => r.length), 1);

  const fontFamily = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
  const fontSize = 13;
  const lineHeight = 19;
  const cellPadX = 14;
  const cellPadY = 10;
  const outerPad = 18;
  const maxColWidth = 340;
  const minColWidth = 84;
  const dpr = 2;

  const measureCanvas = document.createElement('canvas');
  const mctx = measureCanvas.getContext('2d');
  if (!mctx) {
    throw new Error('Canvas 2D context is unavailable.');
  }

  const colWidths = new Array<number>(colCount).fill(minColWidth);
  const allRows = [data.headers, ...data.rows];

  allRows.forEach((row, rowIdx) => {
    mctx.font = `${rowIdx === 0 ? '600 ' : ''}${fontSize}px ${fontFamily}`;
    for (let c = 0; c < colCount; c += 1) {
      const text = row[c] || '';
      const measured = mctx.measureText(text).width + cellPadX * 2;
      colWidths[c] = Math.min(maxColWidth, Math.max(colWidths[c], Math.ceil(measured)));
    }
  });

  const wrappedRows: string[][][] = allRows.map((row, rowIdx) => {
    mctx.font = `${rowIdx === 0 ? '600 ' : ''}${fontSize}px ${fontFamily}`;
    return Array.from({ length: colCount }, (_, c) =>
      wrapLines(mctx, row[c] || '', Math.max(40, colWidths[c] - cellPadX * 2)),
    );
  });

  const rowHeights = wrappedRows.map((cells) => {
    const maxLines = Math.max(1, ...cells.map((lines) => lines.length));
    return maxLines * lineHeight + cellPadY * 2;
  });

  const tableWidth = colWidths.reduce((sum, w) => sum + w, 0);
  const tableHeight = rowHeights.reduce((sum, h) => sum + h, 0);
  const canvasWidth = tableWidth + outerPad * 2;
  const canvasHeight = tableHeight + outerPad * 2;

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(canvasWidth * dpr);
  canvas.height = Math.round(canvasHeight * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context is unavailable.');
  }
  ctx.scale(dpr, dpr);

  const palette = isDark
    ? {
        bg: '#16161a',
        headerBg: '#23242b',
        rowEven: '#1a1b20',
        rowOdd: '#1e1f26',
        border: '#323442',
        headerText: '#f4f4f7',
        cellText: '#dcdee6',
      }
    : {
        bg: '#ffffff',
        headerBg: '#f3f4f6',
        rowEven: '#ffffff',
        rowOdd: '#fafafa',
        border: '#e5e7eb',
        headerText: '#111827',
        cellText: '#374151',
      };

  // Outer card background
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  // Draw table cells
  let y = outerPad;
  wrappedRows.forEach((cells, rowIdx) => {
    const rowHeight = rowHeights[rowIdx];
    ctx.fillStyle = rowIdx === 0 ? palette.headerBg : rowIdx % 2 === 1 ? palette.rowEven : palette.rowOdd;
    ctx.fillRect(outerPad, y, tableWidth, rowHeight);

    let x = outerPad;
    ctx.font = `${rowIdx === 0 ? '600 ' : ''}${fontSize}px ${fontFamily}`;
    ctx.fillStyle = rowIdx === 0 ? palette.headerText : palette.cellText;
    ctx.textBaseline = 'top';

    for (let c = 0; c < colCount; c += 1) {
      const lines = cells[c] || [''];
      lines.forEach((line, lineIdx) => {
        ctx.fillText(line, x + cellPadX, y + cellPadY + lineIdx * lineHeight);
      });
      if (c > 0) {
        ctx.strokeStyle = palette.border;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x + 0.5, y);
        ctx.lineTo(x + 0.5, y + rowHeight);
        ctx.stroke();
      }
      x += colWidths[c];
    }

    if (rowIdx > 0) {
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(outerPad, y + 0.5);
      ctx.lineTo(outerPad + tableWidth, y + 0.5);
      ctx.stroke();
    }

    y += rowHeight;
  });

  // Outer table border
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(outerPad + 0.5, outerPad + 0.5, tableWidth - 1, tableHeight - 1);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error('Failed to encode table PNG.'));
      }
    }, 'image/png');
  });
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyTableAsPng(
  tableEl: HTMLTableElement,
  isDark = false,
): Promise<'copied' | 'downloaded'> {
  const blob = await renderTableToPngBlob(tableEl, isDark);
  if (typeof navigator !== 'undefined' && navigator.clipboard && 'write' in navigator.clipboard && typeof ClipboardItem !== 'undefined') {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return 'copied';
    } catch {
      // Fall back to direct download if clipboard image write is blocked.
    }
  }
  downloadBlob(blob, `table-${Date.now()}.png`);
  return 'downloaded';
}
