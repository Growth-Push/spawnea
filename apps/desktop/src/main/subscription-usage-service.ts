import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import {
  createLogger,
  normalizeHarnessExecutable,
  type Logger,
  type OperationalCatalog,
  type SubscriptionProviderUsage,
  type SubscriptionProviderUsageResult,
  type SubscriptionQuotaWindow,
  type SubscriptionUsageProviderId,
} from '@spawnea/domain';

const DEFAULT_CACHE_TTL_MS = 60_000;
const CODEX_TIMEOUT_MS = 12_000;
const KILL_GRACE_MS = 1_000;
const MAX_STDOUT_BYTES = 1024 * 1024;

const EXECUTABLE_TO_PROVIDER: Readonly<Record<string, SubscriptionUsageProviderId>> = {
  codex: 'codex',
  claude: 'claude',
  'claude-code': 'claude',
  agy: 'agy',
  hermes: 'hermes',
};

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatResetTime(
  isoOrEpoch: string | number | null | undefined,
  nowMs: number = Date.now()
): { resetsAt: string | null; resetsDisplay: string } {
  if (isoOrEpoch === null || isoOrEpoch === undefined || isoOrEpoch === '') {
    return { resetsAt: null, resetsDisplay: '-' };
  }

  let target: Date;
  if (typeof isoOrEpoch === 'number') {
    if (!Number.isFinite(isoOrEpoch) || isoOrEpoch <= 0) {
      return { resetsAt: null, resetsDisplay: '-' };
    }
    target = new Date(isoOrEpoch * 1000);
  } else {
    let raw = String(isoOrEpoch).trim();
    if (!raw) {
      return { resetsAt: null, resetsDisplay: '-' };
    }
    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
    if (!hasZone && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(raw)) {
      raw = `${raw}Z`;
    }
    target = new Date(raw);
  }

  const targetMs = target.getTime();
  if (Number.isNaN(targetMs) || targetMs <= 0) {
    return { resetsAt: null, resetsDisplay: '-' };
  }

  const totalSec = Math.floor((targetMs - nowMs) / 1000);
  let rel: string;
  if (totalSec <= 0) {
    rel = 'now';
  } else {
    const days = Math.floor(totalSec / 86400);
    const remAfterDays = totalSec % 86400;
    const hours = Math.floor(remAfterDays / 3600);
    const mins = Math.floor((remAfterDays % 3600) / 60);
    const parts: string[] = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (mins > 0 || parts.length === 0) parts.push(`${mins}m`);
    rel = `in ${parts.join(' ')}`;
  }

  const localStr = `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())} ${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
  return {
    resetsAt: target.toISOString(),
    resetsDisplay: `${localStr} (${rel})`,
  };
}

export function formatWindowLabel(mins: number | null | undefined): string {
  if (!mins || !Number.isFinite(mins) || mins <= 0) {
    return 'window';
  }
  if (mins % 1440 === 0) {
    const days = mins / 1440;
    return `${days}d`;
  }
  if (mins % 60 === 0) {
    return `${mins / 60}h`;
  }
  return `${mins}m`;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function listConfiguredLocalProviders(catalog: OperationalCatalog | null): SubscriptionUsageProviderId[] {
  return Array.from(resolveConfiguredLocalProviderCommands(catalog).keys());
}

interface ProviderCommand {
  command: string;
  hasCustomConfig?: boolean;
}

function resolveConfiguredLocalProviderCommands(
  catalog: OperationalCatalog | null
): Map<SubscriptionUsageProviderId, ProviderCommand[]> {
  const providers = new Map<SubscriptionUsageProviderId, ProviderCommand[]>();
  if (!catalog) return providers;

  for (const host of Object.values(catalog.hosts)) {
    if (!host.enabled || host.ssh) continue;
    for (const harness of Object.values(host.harnesses)) {
      if (!harness.enabled) continue;
      const executable = normalizeHarnessExecutable(harness.command);
      if (Object.hasOwn(EXECUTABLE_TO_PROVIDER, executable)) {
        const provider = EXECUTABLE_TO_PROVIDER[executable];
        const command = harness.command.trim();
        const hasCustomConfig = provider === 'codex' &&
          harness.args.some((arg) => /^--(?:profile|config)(?:=|$)|^-[pc]/.test(arg));
        const candidate = { command, hasCustomConfig };
        const existing = providers.get(provider);
        if (!existing) {
          providers.set(provider, [candidate]);
        } else if (!existing.some((entry) => entry.command === command && entry.hasCustomConfig === hasCustomConfig)) {
          existing.push(candidate);
        }
      }
    }
  }

  return providers;
}

export function parseCodexRateLimitsResult(
  result: unknown,
  nowMs: number = Date.now()
): SubscriptionProviderUsage {
  const obj = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  const isRecord = (value: unknown) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
  if (!isRecord(obj.rateLimitsByLimitId) && !isRecord(obj.rateLimits)) {
    return { provider: 'codex', ok: false, error: 'invalid output', quotas: [] };
  }

  let rlMap = obj.rateLimitsByLimitId as Record<string, unknown> | undefined;
  if ((!rlMap || !isRecord(rlMap) || Object.keys(rlMap).length === 0) && isRecord(obj.rateLimits)) {
    rlMap = { codex: obj.rateLimits };
  }
  rlMap = rlMap && isRecord(rlMap) ? rlMap : {};

  const quotas: SubscriptionQuotaWindow[] = [];
  let plan: string | undefined;

  for (const [limitId, rawEntry] of Object.entries(rlMap)) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const entry = rawEntry as Record<string, unknown>;
    if (!plan && typeof entry.planType === 'string' && entry.planType.trim()) {
      plan = entry.planType.trim();
    }
    const name = typeof entry.limitName === 'string' && entry.limitName.trim() ? entry.limitName.trim() : limitId;

    for (const slot of ['primary', 'secondary'] as const) {
      const win = entry[slot];
      if (!win || typeof win !== 'object') continue;
      const winObj = win as Record<string, unknown>;
      if (typeof winObj.usedPercent !== 'number' || !Number.isFinite(winObj.usedPercent)) continue;
      const used = winObj.usedPercent;
      const remainingPercent = Math.max(0, round1(100 - used));
      const usedPercent = round1(used);
      const { resetsAt, resetsDisplay } = formatResetTime(
        winObj.resetsAt as string | number | null | undefined,
        nowMs
      );
      quotas.push({
        scope: name,
        window: formatWindowLabel(typeof winObj.windowDurationMins === 'number' ? winObj.windowDurationMins : undefined),
        remainingPercent,
        usedPercent,
        resetsAt,
        resetsDisplay,
      });
    }
  }

  const resetCreditsRaw = (obj.rateLimitResetCredits as Record<string, unknown> | undefined)?.availableCount;
  const resetCredits = typeof resetCreditsRaw === 'number' && Number.isFinite(resetCreditsRaw)
    ? resetCreditsRaw
    : undefined;

  return {
    provider: 'codex',
    ok: true,
    quotas,
    ...(plan ? { plan } : {}),
    ...(resetCredits !== undefined ? { resetCredits } : {}),
  };
}

function destroyProcessStreams(proc: ChildProcess): void {
  try {
    proc.stdin?.destroy();
  } catch {
    // Ignore stream destroy errors.
  }
  try {
    proc.stdout?.destroy();
  } catch {
    // Ignore stream destroy errors.
  }
  try {
    proc.stderr?.destroy();
  } catch {
    // Ignore stream destroy errors.
  }
}

function killProcessGroup(pid: number | undefined, proc: ChildProcess, signal: NodeJS.Signals): void {
  if (pid && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fallback to direct child kill if process group no longer exists or is unsupported.
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // Ignore already-exited process.
  }
}

function forceKillProcessTree(proc: ChildProcess): void {
  destroyProcessStreams(proc);
  const pid = proc.pid;
  if (!pid && (proc.exitCode !== null || proc.killed)) return;
  killProcessGroup(pid, proc, 'SIGTERM');
  const timer = setTimeout(() => {
    killProcessGroup(pid, proc, 'SIGKILL');
  }, KILL_GRACE_MS);
  timer.unref?.();
}

export async function handleUsageGetProvider(
  service: Pick<SubscriptionUsageService, 'listProviders' | 'getProviderUsage'>,
  provider: unknown,
  options?: unknown
): Promise<SubscriptionProviderUsageResult> {
  if (typeof provider !== 'string' || !service.listProviders().includes(provider as SubscriptionUsageProviderId)) {
    throw new Error('Subscription usage provider is not configured for a local harness');
  }
  const forceRefresh = Boolean(
    options &&
    typeof options === 'object' &&
    (options as Record<string, unknown>).forceRefresh === true
  );
  return service.getProviderUsage(provider as SubscriptionUsageProviderId, { forceRefresh });
}

async function resolveBinaryInPath(binaryName: string, pathValue: string): Promise<string | null> {
  const absolute = isAbsolute(binaryName);
  const candidates = absolute
    ? [binaryName]
    : pathValue.split(delimiter).filter(isAbsolute).map((directory) => join(directory, binaryName));
  for (const candidate of candidates) {
    const executable = process.platform === 'win32' && !extname(candidate)
      ? `${candidate}.exe`
      : candidate;
    try {
      const info = await stat(executable);
      if (!info.isFile()) continue;
      await access(executable, constants.X_OK);
      return executable;
    } catch {
      // Try next PATH entry.
    }
  }
  return null;
}

export interface SubscriptionUsageServiceOptions {
  getCatalog: () => OperationalCatalog | null;
  logger?: Logger;
  cacheTtlMs?: number;
  now?: () => number;
  pathValue?: string;
  codexTimeoutMs?: number;
}

interface CacheEntry {
  command: string;
  data: SubscriptionProviderUsage;
  checkedAt: string;
  checkedAtMs: number;
}

interface InFlightEntry {
  command: string;
  promise: Promise<SubscriptionProviderUsageResult>;
}

export class SubscriptionUsageService {
  private readonly getCatalog: () => OperationalCatalog | null;
  private readonly logger: Logger;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly pathValue: string;
  private readonly codexTimeoutMs: number;
  private readonly cache = new Map<SubscriptionUsageProviderId, CacheEntry>();
  private readonly inFlight = new Map<SubscriptionUsageProviderId, InFlightEntry>();
  private readonly generation = new Map<SubscriptionUsageProviderId, number>();

  constructor(options: SubscriptionUsageServiceOptions) {
    this.getCatalog = options.getCatalog;
    this.logger = options.logger ?? createLogger('SubscriptionUsageService');
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.pathValue = options.pathValue ?? process.env.PATH ?? '';
    this.codexTimeoutMs = options.codexTimeoutMs ?? CODEX_TIMEOUT_MS;
  }

  public listProviders(): SubscriptionUsageProviderId[] {
    return listConfiguredLocalProviders(this.getCatalog());
  }

  public async getProviderUsage(
    provider: SubscriptionUsageProviderId,
    options?: { forceRefresh?: boolean }
  ): Promise<SubscriptionProviderUsageResult> {
    const forceRefresh = options?.forceRefresh === true;
    const candidates = resolveConfiguredLocalProviderCommands(this.getCatalog()).get(provider) ?? [{ command: provider }];
    const configuredCommand = JSON.stringify(candidates);
    const nowMs = this.now();

    const existing = this.inFlight.get(provider);
    if (existing?.command === configuredCommand) return existing.promise;

    if (!forceRefresh) {
      const cached = this.cache.get(provider);
      if (cached && cached.command === configuredCommand && nowMs - cached.checkedAtMs < this.cacheTtlMs) {
        return {
          ...cached.data,
          quotas: cached.data.quotas.map((quota) => ({ ...quota, ...formatResetTime(quota.resetsAt, nowMs) })),
          checkedAt: cached.checkedAt,
          fromCache: true,
        };
      }
    }

    const gen = (this.generation.get(provider) ?? 0) + 1;
    this.generation.set(provider, gen);

    const promise = this.fetchAndCache(provider, candidates, configuredCommand, gen).finally(() => {
      if (this.inFlight.get(provider)?.promise === promise) {
        this.inFlight.delete(provider);
      }
    });
    this.inFlight.set(provider, { command: configuredCommand, promise });
    return promise;
  }

  private async fetchAndCache(
    provider: SubscriptionUsageProviderId,
    candidates: ProviderCommand[],
    configuredCommand: string,
    gen: number
  ): Promise<SubscriptionProviderUsageResult> {
    let data: SubscriptionProviderUsage;
    try {
      data = await this.fetchProvider(provider, candidates);
    } catch {
      this.logger.warn('Unexpected error fetching provider usage', { provider });
      data = {
        provider,
        ok: false,
        error: 'invalid output',
        quotas: [],
      };
    }

    const checkedAtMs = this.now();
    const checkedAt = new Date(checkedAtMs).toISOString();
    if (this.generation.get(provider) === gen) {
      this.cache.set(provider, { command: configuredCommand, data, checkedAt, checkedAtMs });
    }
    return {
      ...data,
      checkedAt,
      fromCache: false,
    };
  }

  private async fetchProvider(provider: SubscriptionUsageProviderId, candidates: ProviderCommand[]): Promise<SubscriptionProviderUsage> {
    switch (provider) {
      case 'codex':
        return this.fetchCodex(candidates);
      case 'hermes':
      case 'claude':
      case 'agy':
        return Promise.resolve({ provider, ok: false, error: 'not-available', quotas: [] });
    }
  }

  private async resolveProviderBinary(candidates: ProviderCommand[]): Promise<(ProviderCommand & { binary: string }) | null> {
    for (const candidate of candidates) {
      const binary = await resolveBinaryInPath(candidate.command, this.pathValue);
      if (binary) return { ...candidate, binary };
    }
    return null;
  }

  private async fetchCodex(candidates: ProviderCommand[]): Promise<SubscriptionProviderUsage> {
    if (candidates.some(({ command, hasCustomConfig }) =>
      hasCustomConfig || (!isAbsolute(command) && /[\\/]/.test(command))
    )) {
      return { provider: 'codex', ok: false, error: 'not-available', quotas: [] };
    }
    const binary = (await this.resolveProviderBinary(candidates))?.binary;
    if (!binary) {
      return { provider: 'codex', ok: false, error: 'not installed', quotas: [] };
    }

    return new Promise<SubscriptionProviderUsage>((resolve) => {
      const proc = spawn(binary, ['app-server'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        detached: true,
      });

      let settled = false;
      let stdoutBuffer = '';
      let stdoutBytes = 0;
      const stdoutDecoder = new StringDecoder('utf8');
      let initializedSent = false;

      const finish = (result: SubscriptionProviderUsage) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        forceKillProcessTree(proc);
        resolve(result);
      };

      const writeMessages = (msgs: readonly Record<string, unknown>[]) => {
        try {
          if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
            proc.stdin.write(`${msgs.map((m) => JSON.stringify(m)).join('\n')}\n`);
          } else {
            finish({
              provider: 'codex',
              ok: false,
              error: 'invalid output',
              quotas: [],
            });
          }
        } catch {
          this.logger.warn('Codex stdin write failed', { provider: 'codex' });
          finish({
            provider: 'codex',
            ok: false,
            error: 'invalid output',
            quotas: [],
          });
        }
      };

      const timer = setTimeout(() => {
        this.logger.warn('Codex usage query timed out', { provider: 'codex' });
        finish({
          provider: 'codex',
          ok: false,
          error: 'timeout',
          quotas: [],
        });
      }, this.codexTimeoutMs);
      timer.unref?.();

      proc.on('error', () => {
        this.logger.warn('Codex process error', { provider: 'codex' });
        finish({
          provider: 'codex',
          ok: false,
          error: 'invalid output',
          quotas: [],
        });
      });

      proc.stdin?.on('error', () => {
        this.logger.warn('Codex stdin error', { provider: 'codex' });
        finish({
          provider: 'codex',
          ok: false,
          error: 'invalid output',
          quotas: [],
        });
      });

      proc.stdout?.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          this.logger.warn('Codex stdout exceeded byte limit', { provider: 'codex' });
          finish({
            provider: 'codex',
            ok: false,
            error: 'invalid output',
            quotas: [],
          });
          return;
        }
        stdoutBuffer += stdoutDecoder.write(chunk);
        let newlineIdx = stdoutBuffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = stdoutBuffer.slice(0, newlineIdx).trim();
          stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
          if (line) {
            try {
              const obj = JSON.parse(line) as Record<string, unknown>;
              if (obj.id === 1 && !initializedSent) {
                if ('error' in obj && obj.error) {
                  this.logger.warn('Codex initialize returned error', { provider: 'codex' });
                  finish({
                    provider: 'codex',
                    ok: false,
                    error: 'invalid output',
                    quotas: [],
                  });
                  return;
                }
                initializedSent = true;
                writeMessages([
                  { jsonrpc: '2.0', method: 'initialized' },
                  { jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read' },
                ]);
              } else if (obj.id === 2) {
                if ('error' in obj && obj.error) {
                  this.logger.warn('Codex JSON-RPC returned error', { provider: 'codex' });
                  finish({
                    provider: 'codex',
                    ok: false,
                    error: 'invalid output',
                    quotas: [],
                  });
                  return;
                }
                finish(parseCodexRateLimitsResult(obj.result, this.now()));
                return;
              }
            } catch {
              // Ignore non-JSON lines on stdout.
            }
          }
          newlineIdx = stdoutBuffer.indexOf('\n');
        }
      });

      proc.on('close', (code) => {
        if (!settled) {
          if (code !== null && code !== 0) {
            this.logger.warn('Codex exited before returning usage', {
              provider: 'codex',
              code,
            });
          }
          finish({
            provider: 'codex',
            ok: false,
            error: code !== null && code !== 0 ? `exited with code ${code}` : 'invalid output',
            quotas: [],
          });
        }
      });

      writeMessages([
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'spawnea', version: '1.0.0' } } },
      ]);
    });
  }
}
