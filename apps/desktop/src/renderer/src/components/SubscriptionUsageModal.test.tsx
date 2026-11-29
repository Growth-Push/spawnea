import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { SubscriptionProviderUsageResult, SubscriptionUsageProviderId } from '@spawnea/domain';
import { SubscriptionUsageModal } from './SubscriptionUsageModal';

describe('SubscriptionUsageModal', () => {
  beforeEach(() => {
    window.spawneaApi = {
      ...(window.spawneaApi ?? ({} as Window['spawneaApi'])),
      listUsageProviders: vi.fn().mockResolvedValue([]),
      getProviderUsage: vi.fn(),
    };
  });

  it('renders per-provider loading state, then quotas and per-provider error rows', async () => {
    let resolveClaude!: (value: SubscriptionProviderUsageResult) => void;
    const claudePromise = new Promise<SubscriptionProviderUsageResult>((resolve) => {
      resolveClaude = resolve;
    });

    const listUsageProviders = vi.fn().mockResolvedValue(['codex', 'claude', 'agy'] as SubscriptionUsageProviderId[]);
    const getProviderUsage = vi.fn().mockImplementation((provider: SubscriptionUsageProviderId) => {
      if (provider === 'codex') {
        return Promise.resolve({
          provider: 'codex',
          ok: true,
          plan: 'prolite',
          resetCredits: 3,
          quotas: [
            {
              scope: 'codex',
              window: '7d',
              remainingPercent: 48,
              usedPercent: 52,
              resetsAt: '2026-12-03T17:34:12.000Z',
              resetsDisplay: '2026-12-03 14:34 (in 4d 17h 54m)',
            },
          ],
          checkedAt: '2026-11-28T23:40:00.000Z',
          fromCache: false,
        });
      }
      if (provider === 'claude') {
        return claudePromise;
      }
      return Promise.resolve({
        provider: 'agy',
        ok: false,
        error: 'agy CLI not found in PATH',
        quotas: [],
        checkedAt: '2026-11-28T23:40:00.000Z',
        fromCache: false,
      });
    });

    window.spawneaApi = {
      ...window.spawneaApi,
      listUsageProviders,
      getProviderUsage,
    };

    render(<SubscriptionUsageModal isOpen onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId('usage-loading-claude')).toBeTruthy();
    });

    expect(screen.getByText('prolite')).toBeTruthy();
    expect(screen.getByText('reset credits: 3')).toBeTruthy();
    expect(screen.getByText('48%')).toBeTruthy();
    expect(screen.getByTestId('usage-error-agy').textContent).toContain('agy CLI not found in PATH');

    resolveClaude({
      provider: 'claude',
      ok: true,
      quotas: [
        {
          scope: 'all',
          window: '5h',
          remainingPercent: 67,
          usedPercent: 33,
          resetsAt: '2026-11-29T02:39:59.000Z',
          resetsDisplay: '2026-11-28 23:39 (in 2h 59m)',
        },
      ],
      checkedAt: '2026-11-28T23:40:05.000Z',
      fromCache: false,
    });

    await waitFor(() => {
      expect(screen.queryByTestId('usage-loading-claude')).toBeNull();
    });
    expect(screen.getByText('67%')).toBeTruthy();
    expect(screen.getByTestId('subscription-usage-checked-at').textContent).toContain('Last checked:');
  });

  it('calls getProviderUsage with forceRefresh=true when Refresh is clicked', async () => {
    const listUsageProviders = vi.fn().mockResolvedValue(['codex'] as SubscriptionUsageProviderId[]);
    const getProviderUsage = vi.fn().mockResolvedValue({
      provider: 'codex',
      ok: true,
      quotas: [
        {
          scope: 'codex',
          window: '7d',
          remainingPercent: 80,
          usedPercent: 20,
          resetsAt: '2026-12-03T17:34:12.000Z',
          resetsDisplay: '2026-12-03 14:34 (in 4d)',
        },
      ],
      checkedAt: '2026-11-28T23:40:00.000Z',
      fromCache: true,
    });

    window.spawneaApi = {
      ...window.spawneaApi,
      listUsageProviders,
      getProviderUsage,
    };

    render(<SubscriptionUsageModal isOpen onClose={vi.fn()} />);

    await waitFor(() => {
      expect(getProviderUsage).toHaveBeenCalledWith('codex', { forceRefresh: false });
    });

    fireEvent.click(screen.getByTestId('subscription-usage-refresh'));

    await waitFor(() => {
      expect(getProviderUsage).toHaveBeenCalledWith('codex', { forceRefresh: true });
    });
  });

  it('closes when Escape is pressed', async () => {
    const onClose = vi.fn();
    render(<SubscriptionUsageModal isOpen onClose={onClose} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('(F) moves focus into modal on open, traps Tab/Shift+Tab, and restores focus on close', async () => {
    function Harness() {
      const [open, setOpen] = React.useState(false);
      return (
        <div>
          <button type="button" data-testid="trigger-btn" onClick={() => setOpen(true)}>
            Open Usage
          </button>
          <SubscriptionUsageModal isOpen={open} onClose={() => setOpen(false)} />
        </div>
      );
    }

    render(<Harness />);
    const trigger = screen.getByTestId('trigger-btn');
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);

    const refreshBtn = screen.getByTestId('subscription-usage-refresh');
    const closeBtn = screen.getByTestId('subscription-usage-close');
    await waitFor(() => {
      expect(document.activeElement).toBe(refreshBtn);
    });

    closeBtn.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(refreshBtn);

    refreshBtn.focus();
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(closeBtn);

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('subscription-usage-modal')).toBeNull();
    });
    expect(document.activeElement).toBe(trigger);
  });

  it('clears abandoned loading rows when listUsageProviders fails on reopen', async () => {
    let rejectSecondList!: (err: Error) => void;
    const listUsageProviders = vi
      .fn()
      .mockResolvedValueOnce(['codex'] as SubscriptionUsageProviderId[])
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSecondList = reject;
          })
      );
    const getProviderUsage = vi.fn().mockImplementation(
      () => new Promise(() => {}) // Never resolves before close
    );

    window.spawneaApi = {
      ...window.spawneaApi,
      listUsageProviders,
      getProviderUsage,
    };

    const { rerender } = render(<SubscriptionUsageModal isOpen onClose={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId('usage-loading-codex')).toBeTruthy();
    });

    rerender(<SubscriptionUsageModal isOpen={false} onClose={vi.fn()} />);
    rerender(<SubscriptionUsageModal isOpen onClose={vi.fn()} />);

    rejectSecondList(new Error('catalog unavailable'));

    await waitFor(() => {
      expect(screen.getByText('catalog unavailable')).toBeTruthy();
    });
    const refreshBtn = screen.getByTestId('subscription-usage-refresh') as HTMLButtonElement;
    expect(refreshBtn.disabled).toBe(false);
  });
});
