import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeskCompanion from '@/modules/chat/composer/DeskCompanion';
import TokenUsageSummary from '@/modules/chat/composer/TokenUsageSummary';
import { writeCompanionMode } from '@/modules/animated-themes';
import { THEME_SKINS } from '@/shared/constants';
import { ThemeProvider } from '@/shared/context/ThemeContext';

const { quotaMock } = vi.hoisted(() => ({
  quotaMock: vi.fn(),
}));

vi.mock('@/shared/api', () => ({
  api: {
    agentConnections: {
      quota: quotaMock,
    },
  },
  readApiJson: async <T,>(response: Response) => (await response.json()) as T,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

describe('Community skins, DeskCompanion, and unified dashboard pill', () => {
  beforeEach(() => {
    localStorage.clear();
    quotaMock.mockReset();
    writeCompanionMode('dynamic');
  });

  it('registers all 6 community skins and dynamic skins while removing deprecated doki/bewly skins', () => {
    const ids = THEME_SKINS.map((skin) => skin.id);
    for (const kept of ['bella', 'mygo', 'gbc', 'mujica']) {
      expect(ids).toContain(kept);
    }
    for (const removed of ['doki-sakura', 'doki-miku', 'doki-rem', 'bewly-blue']) {
      expect(ids).not.toContain(removed);
    }
    for (const added of [
      'agy-google',
      'agy-claude',
      'agy-nebula',
      'agy-everforest',
      'agy-kanagawa',
      'agy-bauhaus',
    ]) {
      expect(ids).toContain(added);
    }
  });

  it('renders DeskCompanion and cycles dynamic -> static -> off -> dynamic', () => {
    render(
      <ThemeProvider>
        <DeskCompanion
          isLoading
          activity={{ statusText: '思考中', canInterrupt: true, startedAt: Date.now() }}
          providerLabel="Codex"
        />
      </ThemeProvider>,
    );

    const button = screen.getByRole('button', { name: /composer\.companion/ });
    expect(button.textContent).toContain('思考中');
    expect(button.textContent).toContain('动态');

    fireEvent.click(button);
    expect(button.textContent).toContain('换装');

    fireEvent.click(button);
    const disabled = screen.getByRole('button', { name: 'composer.companion' });
    expect(disabled.getAttribute('aria-pressed')).toBe('false');
    expect(disabled.querySelector('img')).toBeNull();
    fireEvent.click(disabled);
    expect(screen.getByRole('button', { name: /composer\.companion/ }).textContent).toContain('动态');
  });

  it('shows compact pill and hover dashboard card with Codex/Claude/AGY quota', async () => {
    quotaMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          connectionId: 'codex:default',
          status: 'available',
          planType: 'Pro',
          checkedAt: Date.now(),
          windows: [
            { bucket: 'codex', type: 'five_hour', minutes: 300, remainingPercent: 82, resetsAt: Date.now() + 3600_000 },
            { bucket: 'codex', type: 'weekly', minutes: 10080, remainingPercent: 64, resetsAt: Date.now() + 86400_000 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const onClick = vi.fn();
    render(
      <TokenUsageSummary
        usage={{
          used: 54_400,
          inputTokens: 10_000,
          outputTokens: 4_400,
          cacheReadTokens: 40_000,
        }}
        provider="codex"
        model="gpt-5.4"
        connectionId="codex:default"
        onClick={onClick}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'chat:misc.showTokenUsage' });
    expect(trigger.textContent).toContain('54K');
    expect(trigger.textContent).toContain('80%'); // cache hit = 40k / (10k + 40k)

    fireEvent.mouseEnter(trigger.parentElement!);

    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toBeTruthy();
      expect(screen.getByText('Codex')).toBeTruthy();
      expect(screen.getByText('5h 额度')).toBeTruthy();
      expect(screen.getByText(/剩余 82%/)).toBeTruthy();
    });

    fireEvent.click(trigger);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
