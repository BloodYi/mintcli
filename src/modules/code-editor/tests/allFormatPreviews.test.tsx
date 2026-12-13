import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import DelimitedTablePreview, { parseDelimitedText } from '@/modules/code-editor/previews/DelimitedTablePreview';
import NotebookPreview, { parseJupyterNotebook } from '@/modules/code-editor/previews/NotebookPreview';
import LargeTextViewer from '@/modules/code-editor/previews/LargeTextViewer';
import { formatHexRows } from '@/modules/code-editor/previews/BinaryHexViewer';

describe('CodeEditor all-format previews', () => {
  it('parses quoted CSV/TSV cells and filters/sorts DelimitedTablePreview', () => {
    const csv = 'name,score\n"Alice, A",95\nBob,80\nCharlie,99\n';
    const parsed = parseDelimitedText(csv, ',');
    expect(parsed).toEqual([
      ['name', 'score'],
      ['Alice, A', '95'],
      ['Bob', '80'],
      ['Charlie', '99'],
    ]);

    render(<DelimitedTablePreview content={csv} filename="scores.csv" />);
    expect(screen.getByText('CSV 表格预览')).toBeTruthy();
    expect(screen.getByText('Alice, A')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('筛选表格内容…'), { target: { value: 'Bob' } });
    expect(screen.getByText('Bob')).toBeTruthy();
    expect(screen.queryByText('Charlie')).toBeNull();
  });

  it('parses and renders Jupyter notebook markdown, code, and outputs', () => {
    const ipynb = JSON.stringify({
      metadata: { kernelspec: { display_name: 'Python 3', language: 'python' } },
      cells: [
        { cell_type: 'markdown', source: ['# Demo Notebook'] },
        {
          cell_type: 'code',
          execution_count: 1,
          source: ['print("hello world")'],
          outputs: [{ output_type: 'stream', name: 'stdout', text: ['hello world\n'] }],
        },
      ],
    });
    const parsed = parseJupyterNotebook(ipynb);
    expect(parsed.cells).toHaveLength(2);
    expect(parsed.kernelName).toBe('Python 3');

    render(<NotebookPreview content={ipynb} />);
    expect(screen.getByText('Python 3')).toBeTruthy();
    expect(screen.getByText('print("hello world")')).toBeTruthy();
    expect(screen.getByText('hello world')).toBeTruthy();
  });

  it('paginates and filters LargeTextViewer and allows switching to full editor', () => {
    const lines = Array.from({ length: 600 }, (_, i) => `log line #${i + 1}${i === 499 ? ' SPECIAL_ERR' : ''}`);
    const onSwitch = vi.fn();
    render(<LargeTextViewer content={lines.join('\n')} onSwitchToFullEditor={onSwitch} />);

    expect(screen.getByText('大文件分块只读模式')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('过滤日志/关键字…'), { target: { value: 'SPECIAL_ERR' } });
    expect(screen.getByText(/log line #500 SPECIAL_ERR/)).toBeTruthy();

    fireEvent.click(screen.getByText('完整编辑'));
    expect(onSwitch).toHaveBeenCalledTimes(1);
  });

  it('formats binary bytes into 16-byte Hex + ASCII rows', () => {
    const rows = formatHexRows(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x41]));
    expect(rows).toHaveLength(1);
    expect(rows[0].offset).toBe('00000000');
    expect(rows[0].hex.startsWith('89 50 4e 47 00 41')).toBe(true);
    expect(rows[0].ascii.startsWith('.PNG.A')).toBe(true);
  });
});
