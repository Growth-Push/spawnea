import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  SubscriptionProviderUsageResult,
  SubscriptionUsageProviderId,
} from '@spawnea/domain';
import { AlertCircle, Gauge, Loader2, RefreshCw, X } from 'lucide-react';

interface SubscriptionUsageModalProps {
  isOpen: boolean;
  uiZoom?: number;
  onClose: () => void;
}

interface ProviderEntryState {
  provider: SubscriptionUsageProviderId;
  loading: boolean;
  result?: SubscriptionProviderUsageResult;
}

function formatCheckedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  const localStr = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const diffSec = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (diffSec < 5) return `${localStr} (just now)`;
  if (diffSec < 60) return `${localStr} (${diffSec}s ago)`;
  const mins = Math.floor(diffSec / 60);
  return `${localStr} (${mins}m ago)`;
}

function remainingColorClass(remainingPercent: number): string {
  if (remainingPercent >= 50) return 'text-emerald-400';
  if (remainingPercent >= 20) return 'text-amber-400';
  return 'text-rose-400';
}

export function SubscriptionUsageModal({
  isOpen,
  uiZoom = 1,
  onClose,
}: SubscriptionUsageModalProps): React.JSX.Element | null {
  const [entries, setEntries] = useState<ProviderEntryState[]>([]);
  const [isListingProviders, setIsListingProviders] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const refreshButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const loadUsage = useCallback(async (forceRefresh: boolean) => {
    const seq = ++requestSeqRef.current;
    setListError(null);
    setIsListingProviders(true);

    let providers: SubscriptionUsageProviderId[];
    try {
      providers = await window.spawneaApi.listUsageProviders();
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setIsListingProviders(false);
      setEntries([]);
      setListError(err instanceof Error ? err.message : 'Failed to list configured local harnesses.');
      return;
    }

    if (requestSeqRef.current !== seq) return;
    setIsListingProviders(false);

    if (providers.length === 0) {
      setEntries([]);
      return;
    }

    setEntries(providers.map((provider) => ({ provider, loading: true })));

    await Promise.all(
      providers.map(async (provider) => {
        try {
          const result = await window.spawneaApi.getProviderUsage(provider, { forceRefresh });
          if (requestSeqRef.current !== seq) return;
          setEntries((prev) =>
            prev.map((item) =>
              item.provider === provider ? { provider, loading: false, result } : item
            )
          );
        } catch (err) {
          if (requestSeqRef.current !== seq) return;
          const fallback: SubscriptionProviderUsageResult = {
            provider,
            ok: false,
            error: err instanceof Error ? err.message : 'Failed to query provider usage',
            quotas: [],
            checkedAt: new Date().toISOString(),
            fromCache: false,
          };
          setEntries((prev) =>
            prev.map((item) =>
              item.provider === provider ? { provider, loading: false, result: fallback } : item
            )
          );
        }
      })
    );
  }, []);

  useEffect(() => {
    if (!isOpen) {
      requestSeqRef.current += 1;
      return;
    }
    void loadUsage(false);
  }, [isOpen, loadUsage]);

  useEffect(() => {
    if (!isOpen) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (refreshButtonRef.current && !refreshButtonRef.current.disabled) {
      refreshButtonRef.current.focus();
    } else {
      dialogRef.current?.focus();
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }

      if (event.key === 'Tab') {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusable = Array.from(
          dialog.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
          )
        );
        if (focusable.length === 0) {
          event.preventDefault();
          dialog.focus();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!active || active === first || active === dialog || !dialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !dialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      previousFocusRef.current?.focus();
      previousFocusRef.current = null;
    };
  }, [isOpen, onClose]);

  const anyLoading = isListingProviders || entries.some((entry) => entry.loading);

  const lastCheckedSummary = useMemo(() => {
    const resolved = entries
      .map((e) => e.result)
      .filter((r): r is SubscriptionProviderUsageResult => Boolean(r));
    if (resolved.length === 0) {
      return anyLoading ? 'Checking configured providers...' : null;
    }
    const latest = resolved.reduce((best, cur) =>
      Date.parse(cur.checkedAt) > Date.parse(best.checkedAt) ? cur : best
    );
    const allCached = resolved.every((r) => r.fromCache);
    return `Last checked: ${formatCheckedAt(latest.checkedAt)}${allCached ? ' · cached' : ''}`;
  }, [entries, anyLoading]);

  const quotaEntries = useMemo(
    () => entries.filter((entry) => entry.provider !== 'hermes'),
    [entries]
  );

  const hermesEntry = useMemo(
    () => entries.find((entry) => entry.provider === 'hermes'),
    [entries]
  );

  if (!isOpen) return null;

  return (
    <div
      data-testid="subscription-usage-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      style={{ zoom: uiZoom }}
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="subscription-usage-title"
        className="w-full max-w-3xl rounded-xl border border-[#30363d] bg-[#161b22] text-zinc-100 shadow-2xl overflow-hidden outline-none"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-4 border-b border-[#30363d] px-5 py-4 bg-[#12161c]">
          <div className="flex items-center gap-2.5 min-w-0">
            <Gauge className="w-5 h-5 text-emerald-400 shrink-0" />
            <div className="min-w-0">
              <h2 id="subscription-usage-title" className="text-sm font-semibold text-zinc-100">
                Subscription Usage
              </h2>
              {lastCheckedSummary && (
                <p data-testid="subscription-usage-checked-at" className="text-[11px] text-zinc-400 truncate">
                  {lastCheckedSummary}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              ref={refreshButtonRef}
              type="button"
              data-testid="subscription-usage-refresh"
              onClick={() => void loadUsage(true)}
              disabled={anyLoading}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-[#2b313a] disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
              title="Refresh subscription usage"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${anyLoading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              data-testid="subscription-usage-close"
              onClick={onClose}
              className="rounded-md p-1.5 text-zinc-400 hover:bg-[#21262d] hover:text-zinc-200 transition-colors cursor-pointer"
              title="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-5 space-y-5 max-h-[75vh] overflow-y-auto">
          {listError ? (
            <div className="flex items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{listError}</span>
            </div>
          ) : isListingProviders && entries.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-zinc-400">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Loading configured local harnesses...</span>
            </div>
          ) : entries.length === 0 ? (
            <div className="rounded-lg border border-[#30363d] bg-[#0d1117] px-4 py-6 text-center text-xs text-zinc-400">
              No supported local harnesses (codex, claude, agy, hermes) are configured in the active catalog.
            </div>
          ) : (
            <>
              {quotaEntries.length > 0 && (
                <div className="overflow-x-auto rounded-lg border border-[#30363d] bg-[#0d1117]">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-[#30363d] bg-[#12161c] text-[11px] uppercase tracking-wider text-zinc-400">
                        <th className="py-2.5 px-3 font-semibold">Provider</th>
                        <th className="py-2.5 px-3 font-semibold">Scope</th>
                        <th className="py-2.5 px-3 font-semibold">Window</th>
                        <th className="py-2.5 px-3 font-semibold text-right">Available</th>
                        <th className="py-2.5 px-3 font-semibold text-right">Used</th>
                        <th className="py-2.5 px-3 font-semibold">Resets</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#21262d]">
                      {quotaEntries.map((entry) => {
                        if (entry.loading) {
                          return (
                            <tr key={entry.provider} data-testid={`usage-loading-${entry.provider}`}>
                              <td className="py-2.5 px-3 font-medium text-zinc-200">{entry.provider}</td>
                              <td colSpan={5} className="py-2.5 px-3 text-zinc-400">
                                <span className="inline-flex items-center gap-1.5">
                                  <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-400" />
                                  <span>Checking {entry.provider} quota...</span>
                                </span>
                              </td>
                            </tr>
                          );
                        }

                        const res = entry.result;
                        if (!res || !res.ok) {
                          return (
                            <tr
                              key={entry.provider}
                              data-testid={`usage-error-${entry.provider}`}
                              className="bg-rose-950/15"
                            >
                              <td className="py-2.5 px-3 font-medium text-zinc-200">{entry.provider}</td>
                              <td colSpan={5} className="py-2.5 px-3 text-rose-300">
                                <span className="inline-flex items-center gap-1.5">
                                  <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-400" />
                                  <span>{res?.error || 'Unavailable'}</span>
                                </span>
                              </td>
                            </tr>
                          );
                        }

                        if (res.quotas.length === 0) {
                          return (
                            <tr key={entry.provider}>
                              <td className="py-2.5 px-3 font-medium text-zinc-200">{entry.provider}</td>
                              <td colSpan={5} className="py-2.5 px-3 text-zinc-400 italic">
                                No quota windows reported
                              </td>
                            </tr>
                          );
                        }

                        return res.quotas.map((quota, idx) => (
                          <tr key={`${entry.provider}-${quota.scope}-${quota.window}-${idx}`} className="hover:bg-[#161b22]/60">
                            <td className="py-2.5 px-3 font-medium text-zinc-200 whitespace-nowrap">
                              <div className="flex items-center gap-1.5">
                                <span>{entry.provider}</span>
                                {idx === 0 && res.plan && (
                                  <span className="rounded bg-[#21262d] px-1.5 py-0.5 text-[10px] font-mono text-sky-300 border border-[#30363d]">
                                    {res.plan}
                                  </span>
                                )}
                                {idx === 0 && res.resetCredits !== undefined && (
                                  <span className="rounded bg-[#21262d] px-1.5 py-0.5 text-[10px] font-mono text-zinc-300 border border-[#30363d]">
                                    reset credits: {res.resetCredits}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 text-zinc-300">{quota.scope}</td>
                            <td className="py-2.5 px-3 font-mono text-zinc-300">{quota.window}</td>
                            <td className={`py-2.5 px-3 font-mono text-right font-semibold ${remainingColorClass(quota.remainingPercent)}`}>
                              {quota.remainingPercent}%
                            </td>
                            <td className="py-2.5 px-3 font-mono text-right text-zinc-400">
                              {quota.usedPercent}%
                            </td>
                            <td className="py-2.5 px-3 font-mono text-zinc-300 whitespace-nowrap">
                              {quota.resetsDisplay}
                            </td>
                          </tr>
                        ));
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {hermesEntry && (
                <div className="rounded-lg border border-[#30363d] bg-[#0d1117] p-3.5 space-y-2.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Hermes Credential Pools
                  </div>
                  {hermesEntry.loading ? (
                    <div
                      data-testid="usage-loading-hermes"
                      className="flex items-center gap-1.5 text-xs text-zinc-400"
                    >
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Checking hermes auth list...</span>
                    </div>
                  ) : !hermesEntry.result?.ok ? (
                    <div
                      data-testid="usage-error-hermes"
                      className="flex items-center gap-1.5 text-xs text-rose-300"
                    >
                      <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-400" />
                      <span>{hermesEntry.result?.error || 'Unavailable'}</span>
                    </div>
                  ) : (hermesEntry.result.credentialPools ?? []).length === 0 ? (
                    <div className="text-xs text-zinc-400 italic">No credential pools configured</div>
                  ) : (
                    <div className="space-y-2">
                      {(hermesEntry.result.credentialPools ?? []).map((pool) => (
                        <div key={pool.pool} className="rounded border border-[#21262d] bg-[#12161c] p-2.5 space-y-1.5">
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-mono font-medium text-zinc-200">{pool.pool}</span>
                            <span className="text-[11px] text-zinc-400">
                              {pool.credentialCount} credential{pool.credentialCount === 1 ? '' : 's'}
                            </span>
                          </div>
                          <div className="space-y-1">
                            {pool.credentials.map((cred, index) => (
                              <div
                                key={`${pool.pool}-${cred.label}-${index}`}
                                className="flex items-center justify-between text-[11px] text-zinc-300 font-mono"
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <span className="text-zinc-500">#{index + 1}</span>
                                  <span className="truncate">{cred.label}</span>
                                  <span className="text-zinc-500">{cred.authType}</span>
                                  {cred.priority !== undefined && (
                                    <span className="text-zinc-500">p{cred.priority}</span>
                                  )}
                                </div>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  {cred.status && (
                                    <span className={cred.status === 'exhausted' ? 'text-rose-400' : 'text-amber-300'}>
                                      {cred.status}
                                    </span>
                                  )}
                                  {cred.active && (
                                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-400 border border-emerald-500/30">
                                      active
                                    </span>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
