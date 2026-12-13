import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SavedViewsMenu from '@/modules/sidebar/SavedViewsMenu';

describe('SavedViewsMenu', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('creates, applies, and deletes custom saved sidebar views', () => {
    const onApplyView = vi.fn();
    render(
      <SavedViewsMenu
        searchMode="conversations"
        searchFilter="auth"
        onApplyView={onApplyView}
      />,
    );

    fireEvent.click(screen.getByLabelText('保存当前筛选视图'));
    fireEvent.change(screen.getByPlaceholderText('输入视图名称…'), { target: { value: '认证排查' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    const savedBtn = screen.getByRole('button', { name: '认证排查' });
    expect(savedBtn).toBeTruthy();
    fireEvent.click(savedBtn);
    expect(onApplyView).toHaveBeenCalledWith('conversations', 'auth');

    fireEvent.click(screen.getByLabelText('删除保存视图 认证排查'));
    expect(screen.queryByRole('button', { name: '认证排查' })).toBeNull();
  });
});
