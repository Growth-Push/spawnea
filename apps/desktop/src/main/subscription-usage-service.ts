import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import {
  createLogger,
  maskSensitiveString,
  normalizeHarnessExecutable,
  type HermesCredentialEntry,
  type HermesCredentialPool,
  type Logger,
  type OperationalCatalog,
  type SubscriptionProviderUsage,
  type SubscriptionProviderUsageResult,
  type SubscriptionQuotaWindow,
  type SubscriptionUsageProviderId,
} from '@spawnea/domain';

const DEFAULT_CACHE_TTL_MS = 60_000;
const CODEX_TIMEOUT_MS = 12_000;
const CLAUDE_TIMEOUT_MS = 10_000;
const AGY_TIMEOUT_MS = 20_000;
const HERMES_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 1_000;
const MAX_STDOUT_BYTES = 1024 * 1024;

const EXECUTABLE_TO_PROVIDER: Readonly<Record<string, SubscriptionUsageProviderId>> = {
  codex: 'codex',
  claude: 'claude',
  'claude-code': 'claude',
  agy: 'agy',
  hermes: 'hermes',
};

export function sanitizeUsageError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  const redacted = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9._-]{10,})\b/g, '[REDACTED]')
    .replace(/("?(?:accessToken|refreshToken|token|apiKey)"?\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"')
    .replace(/\s+/g, ' ')
    .trim();
  const masked = maskSensitiveString(redacted);
  return masked.length > 200 ? `${masked.slice(0, 197)}...` : masked || 'Unknown error';
}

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

export function resolveConfiguredLocalProviderCommands(
  catalog: OperationalCatalog | null
): Map<SubscriptionUsageProviderId, string[]> {
  const providers = new Map<SubscriptionUsageProviderId, string[]>();
  if (!catalog) return providers;

  for (const host of Object.values(catalog.hosts)) {
    if (!host.enabled || host.ssh) continue;
    for (const harness of Object.values(host.harnesses)) {
      if (!harness.enabled) continue;
      const executable = normalizeHarnessExecutable(harness.command);
      if (Object.hasOwn(EXECUTABLE_TO_PROVIDER, executable)) {
        const provider = EXECUTABLE_TO_PROVIDER[executable];
        const cmd = harness.command.trim();
        const existing = providers.get(provider);
        if (!existing) {
          providers.set(provider, [cmd]);
        } else if (!existing.includes(cmd)) {
          existing.push(cmd);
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
  let rlMap = obj.rateLimitsByLimitId as Record<string, unknown> | undefined;
  if ((!rlMap || typeof rlMap !== 'object' || Object.keys(rlMap).length === 0) && obj.rateLimits && typeof obj.rateLimits === 'object') {
    rlMap = { codex: obj.rateLimits };
  }
  rlMap = rlMap && typeof rlMap === 'object' ? rlMap : {};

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

const CLAUDE_BUCKETS: ReadonlyArray<readonly [key: string, scope: string, window: string]> = [
  ['five_hour', 'all', '5h'],
  ['seven_day', 'all', '7d'],
  ['seven_day_opus', 'opus', '7d'],
  ['seven_day_sonnet', 'sonnet', '7d'],
  ['seven_day_oauth_apps', 'oauth-apps', '7d'],
];

export function parseClaudeUsagePayload(
  data: unknown,
  nowMs: number = Date.now()
): SubscriptionProviderUsage {
  const obj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const quotas: SubscriptionQuotaWindow[] = [];

  for (const [key, scope, window] of CLAUDE_BUCKETS) {
    const entry = obj[key];
    if (!entry || typeof entry !== 'object') continue;
    const entryObj = entry as Record<string, unknown>;
    if (typeof entryObj.utilization !== 'number' || !Number.isFinite(entryObj.utilization)) continue;
    const used = entryObj.utilization;

    const remainingPercent = Math.max(0, round1(100 - used));
    const usedPercent = round1(used);
    const { resetsAt, resetsDisplay } = formatResetTime(
      entryObj.resets_at as string | number | null | undefined,
      nowMs
    );

    quotas.push({
      scope,
      window,
      remainingPercent,
      usedPercent,
      resetsAt,
      resetsDisplay,
    });
  }

  return {
    provider: 'claude',
    ok: true,
    quotas,
  };
}

function normalizeAgyWindow(raw: string): string {
  const low = raw.toLowerCase();
  if (low.includes('five hour') || low.includes('5 hour')) return '5h';
  if (low.includes('weekly') || low.includes('7 day')) return '7d';
  return raw.trim();
}

export function parseAgyUsageOutput(
  stdout: string,
  nowMs: number = Date.now()
): SubscriptionProviderUsage {
  const quotas: SubscriptionQuotaWindow[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t').map((part) => part.trim());
    if (parts.length < 3) continue;

    const [scope, rawWindow, pctStr, resetRaw] = parts;
    const normalizedPct = pctStr.replace(/%$/, '').trim();
    if (!normalizedPct || !/^-?\d+(?:\.\d+)?$/.test(normalizedPct)) continue;

    const rem = Number(normalizedPct);
    if (!Number.isFinite(rem)) continue;

    const remainingPercent = round1(rem);
    const usedPercent = Math.max(0, round1(100 - rem));
    const { resetsAt, resetsDisplay } = formatResetTime(resetRaw ?? null, nowMs);

    quotas.push({
      scope,
      window: normalizeAgyWindow(rawWindow),
      remainingPercent,
      usedPercent,
      resetsAt,
      resetsDisplay,
    });
  }

  if (quotas.length === 0) {
    return {
      provider: 'agy',
      ok: false,
      error: 'invalid output',
      quotas: [],
    };
  }

  return {
    provider: 'agy',
    ok: true,
    quotas,
  };
}

export function parseHermesAuthListOutput(stdout: string): SubscriptionProviderUsage {
  const pools: HermesCredentialPool[] = [];
  let current: HermesCredentialPool | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const headerMatch = /^([A-Za-z0-9_.:-]+)\s+\((\d+)\s+credentials?\):$/i.exec(trimmed);
    if (headerMatch) {
      current = {
        pool: headerMatch[1],
        credentialCount: Number(headerMatch[2]),
        credentials: [],
      };
      pools.push(current);
      continue;
    }

    if (rawLine === trimmed && !trimmed.startsWith('#')) {
      current = null;
      continue;
    }

    if (current && trimmed.startsWith('#')) {
      const active = trimmed.includes('←');
      const withoutMarker = trimmed.replace(/←/g, '').trim();
      const idMatch = /\bid=[A-Za-z0-9_-]+/.exec(withoutMarker);
      const beforeId = idMatch ? withoutMarker.slice(0, idMatch.index).trim() : withoutMarker;
      const afterId = idMatch ? withoutMarker.slice(idMatch.index + idMatch[0].length).trim() : '';

      const beforeTokens = beforeId.split(/\s+/);
      // Format: #<n> <label (may contain spaces)> <authType>
      const bodyTokens = beforeTokens[0]?.startsWith('#') ? beforeTokens.slice(1) : beforeTokens;
      const authType = bodyTokens.length >= 2 ? bodyTokens[bodyTokens.length - 1] : 'oauth';
      const label = bodyTokens.length >= 2 ? bodyTokens.slice(0, -1).join(' ') : (bodyTokens[0] || 'credential');

      const priorityMatch = /\bpriority=(-?\d+)/i.exec(afterId || withoutMarker);
      const priority = priorityMatch ? Number(priorityMatch[1]) : undefined;
      const trailingStr = (afterId || withoutMarker).replace(/\bpriority=-?\d+/gi, ' ').trim();
      const phraseMatch = /\b(rate-limited|auth failed|exhausted|cooldown|expired|error|ok)\b/i.exec(trailingStr);
      const statusHint = phraseMatch ? phraseMatch[1].toLowerCase() : undefined;

      const entry: HermesCredentialEntry = {
        label,
        authType,
        ...(priority !== undefined ? { priority } : {}),
        ...(active ? { active: true } : {}),
        ...(statusHint ? { status: statusHint.toLowerCase() } : {}),
      };
      current.credentials.push(entry);
    }
  }

  return {
    provider: 'hermes',
    ok: true,
    quotas: [],
    credentialPools: pools,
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
  if (isAbsolute(binaryName)) {
    try {
      const info = await stat(binaryName);
      if (!info.isFile()) return null;
      await access(binaryName, constants.X_OK);
      return binaryName;
    } catch {
      return null;
    }
  }
  const directories = pathValue.split(delimiter).filter((entry) => entry && isAbsolute(entry));
  for (const directory of directories) {
    const candidate = join(directory, binaryName);
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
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
  credentialsPath?: string;
  fetchFn?: typeof fetch;
  codexTimeoutMs?: number;
  claudeTimeoutMs?: number;
  agyTimeoutMs?: number;
  hermesTimeoutMs?: number;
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
  private readonly credentialsPath: string;
  private readonly fetchFn: typeof fetch;
  private readonly codexTimeoutMs: number;
  private readonly claudeTimeoutMs: number;
  private readonly agyTimeoutMs: number;
  private readonly hermesTimeoutMs: number;
  private readonly cache = new Map<SubscriptionUsageProviderId, CacheEntry>();
  private readonly inFlight = new Map<SubscriptionUsageProviderId, InFlightEntry>();
  private readonly generation = new Map<SubscriptionUsageProviderId, number>();

  constructor(options: SubscriptionUsageServiceOptions) {
    this.getCatalog = options.getCatalog;
    this.logger = options.logger ?? createLogger('SubscriptionUsageService');
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.pathValue = options.pathValue ?? process.env.PATH ?? '';
    const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim()
      ? resolve(process.env.CLAUDE_CONFIG_DIR.trim())
      : join(homedir(), '.claude');
    this.credentialsPath = options.credentialsPath ?? join(claudeConfigDir, '.credentials.json');
    this.fetchFn = options.fetchFn ?? fetch;
    this.codexTimeoutMs = options.codexTimeoutMs ?? CODEX_TIMEOUT_MS;
    this.claudeTimeoutMs = options.claudeTimeoutMs ?? CLAUDE_TIMEOUT_MS;
    this.agyTimeoutMs = options.agyTimeoutMs ?? AGY_TIMEOUT_MS;
    this.hermesTimeoutMs = options.hermesTimeoutMs ?? HERMES_TIMEOUT_MS;
  }

  public listProviders(): SubscriptionUsageProviderId[] {
    return listConfiguredLocalProviders(this.getCatalog());
  }

  public async getProviderUsage(
    provider: SubscriptionUsageProviderId,
    options?: { forceRefresh?: boolean }
  ): Promise<SubscriptionProviderUsageResult> {
    const forceRefresh = options?.forceRefresh === true;
    const configuredCommand = this.getConfiguredCommandKey(provider);
    const nowMs = this.now();

    if (!forceRefresh) {
      const cached = this.cache.get(provider);
      if (cached && cached.command === configuredCommand && nowMs - cached.checkedAtMs < this.cacheTtlMs) {
        return {
          ...cached.data,
          checkedAt: cached.checkedAt,
          fromCache: true,
        };
      }
      const existing = this.inFlight.get(provider);
      if (existing && existing.command === configuredCommand) return existing.promise;
    }

    const gen = (this.generation.get(provider) ?? 0) + 1;
    this.generation.set(provider, gen);

    const promise = this.fetchAndCache(provider, configuredCommand, gen).finally(() => {
      if (this.inFlight.get(provider)?.promise === promise) {
        this.inFlight.delete(provider);
      }
    });
    this.inFlight.set(provider, { command: configuredCommand, promise });
    return promise;
  }

  private async fetchAndCache(
    provider: SubscriptionUsageProviderId,
    configuredCommand: string,
    gen: number
  ): Promise<SubscriptionProviderUsageResult> {
    let data: SubscriptionProviderUsage;
    try {
      data = await this.fetchProvider(provider);
    } catch (err) {
      this.logger.warn('Unexpected error fetching provider usage', {
        provider,
        reason: sanitizeUsageError(err),
      });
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

  private async fetchProvider(provider: SubscriptionUsageProviderId): Promise<SubscriptionProviderUsage> {
    switch (provider) {
      case 'codex':
        return this.fetchCodex();
      case 'claude':
        return this.fetchClaude();
      case 'agy':
        return this.fetchAgy();
      case 'hermes':
        return this.fetchHermes();
    }
  }

  private getConfiguredCommandKey(provider: SubscriptionUsageProviderId): string {
    const candidates = resolveConfiguredLocalProviderCommands(this.getCatalog()).get(provider);
    return candidates && candidates.length > 0 ? candidates.join('\0') : provider;
  }

  private async resolveProviderBinary(provider: SubscriptionUsageProviderId): Promise<string | null> {
    const candidates = resolveConfiguredLocalProviderCommands(this.getCatalog()).get(provider) ?? [provider];
    for (const candidate of candidates) {
      const resolved = await resolveBinaryInPath(candidate, this.pathValue);
      if (resolved) return resolved;
    }
    return null;
  }

  private async fetchCodex(): Promise<SubscriptionProviderUsage> {
    const binary = await this.resolveProviderBinary('codex');
    if (!binary) {
      return { provider: 'codex', ok: false, error: 'not installed', quotas: [] };
    }

    return new Promise<SubscriptionProviderUsage>((resolve) => {
      const proc = spawn(binary, ['app-server', '--stdio'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });

      let settled = false;
      let stdoutBuffer = '';
      let stdoutBytes = 0;
      let stderrBuffer = '';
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
        } catch (err) {
          this.logger.warn('Codex stdin write failed', { provider: 'codex', reason: sanitizeUsageError(err) });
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

      proc.on('error', (err) => {
        this.logger.warn('Codex process error', { provider: 'codex', reason: sanitizeUsageError(err) });
        finish({
          provider: 'codex',
          ok: false,
          error: 'invalid output',
          quotas: [],
        });
      });

      proc.stdin?.on('error', (err) => {
        this.logger.warn('Codex stdin error', { provider: 'codex', reason: sanitizeUsageError(err) });
        finish({
          provider: 'codex',
          ok: false,
          error: 'invalid output',
          quotas: [],
        });
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBuffer.length < 4096) {
          stderrBuffer += chunk.toString('utf8');
        }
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
        stdoutBuffer += chunk.toString('utf8');
        let newlineIdx = stdoutBuffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = stdoutBuffer.slice(0, newlineIdx).trim();
          stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
          if (line) {
            try {
              const obj = JSON.parse(line) as Record<string, unknown>;
              if (obj.id === 1 && !initializedSent) {
                if ('error' in obj && obj.error) {
                  this.logger.warn('Codex initialize returned error', {
                    provider: 'codex',
                    reason: sanitizeUsageError(
                      typeof obj.error === 'object' ? JSON.stringify(obj.error) : obj.error
                    ),
                  });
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
                  { jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} },
                ]);
              } else if (obj.id === 2) {
                if ('error' in obj && obj.error) {
                  this.logger.warn('Codex JSON-RPC returned error', {
                    provider: 'codex',
                    reason: sanitizeUsageError(
                      typeof obj.error === 'object' ? JSON.stringify(obj.error) : obj.error
                    ),
                  });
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

  private async fetchClaude(): Promise<SubscriptionProviderUsage> {
    const binary = await this.resolveProviderBinary('claude');
    if (!binary) {
      return { provider: 'claude', ok: false, error: 'not installed', quotas: [] };
    }

    let rawCreds: string;
    try {
      rawCreds = await readFile(this.credentialsPath, 'utf8');
    } catch (err) {
      this.logger.warn('Claude credentials unreadable', { provider: 'claude', reason: sanitizeUsageError(err) });
      return {
        provider: 'claude',
        ok: false,
        error: 'credentials missing',
        quotas: [],
      };
    }

    let token: string | undefined;
    try {
      const parsed = JSON.parse(rawCreds) as { claudeAiOauth?: { accessToken?: unknown } };
      if (typeof parsed?.claudeAiOauth?.accessToken === 'string' && parsed.claudeAiOauth.accessToken.trim()) {
        token = parsed.claudeAiOauth.accessToken.trim();
      }
    } catch {
      this.logger.warn('Claude credentials invalid JSON', { provider: 'claude' });
      return {
        provider: 'claude',
        ok: false,
        error: 'credentials missing',
        quotas: [],
      };
    }

    if (!token) {
      return {
        provider: 'claude',
        ok: false,
        error: 'credentials missing',
        quotas: [],
      };
    }

    try {
      const resp = await this.fetchFn('https://api.anthropic.com/api/oauth/usage', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'User-Agent': 'claude-code/cli-usage',
        },
        signal: AbortSignal.timeout(this.claudeTimeoutMs),
      });

      if (!resp.ok) {
        this.logger.warn('Claude usage API returned non-OK status', { provider: 'claude', status: resp.status });
        return {
          provider: 'claude',
          ok: false,
          error: `HTTP ${resp.status}`,
          quotas: [],
        };
      }

      const data = await resp.json();
      return parseClaudeUsagePayload(data, this.now());
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      this.logger.warn('Claude usage request failed', { provider: 'claude', reason: sanitizeUsageError(err) });
      return {
        provider: 'claude',
        ok: false,
        error: isTimeout ? 'timeout' : 'invalid output',
        quotas: [],
      };
    }
  }

  private async fetchAgy(): Promise<SubscriptionProviderUsage> {
    const binary = await this.resolveProviderBinary('agy');
    if (!binary) {
      return { provider: 'agy', ok: false, error: 'not installed', quotas: [] };
    }

    const res = await this.runCommand('agy', binary, ['-p', '/usage'], this.agyTimeoutMs);
    if (res.timedOut) {
      return { provider: 'agy', ok: false, error: 'timeout', quotas: [] };
    }
    if (res.error) {
      return { provider: 'agy', ok: false, error: 'invalid output', quotas: [] };
    }
    if (res.exitCode !== 0) {
      return {
        provider: 'agy',
        ok: false,
        error: `exited with code ${res.exitCode ?? 'unknown'}`,
        quotas: [],
      };
    }
    return parseAgyUsageOutput(res.stdout, this.now());
  }

  private async fetchHermes(): Promise<SubscriptionProviderUsage> {
    const binary = await this.resolveProviderBinary('hermes');
    if (!binary) {
      return { provider: 'hermes', ok: false, error: 'not installed', quotas: [] };
    }

    const res = await this.runCommand('hermes', binary, ['auth', 'list'], this.hermesTimeoutMs);
    if (res.timedOut) {
      return { provider: 'hermes', ok: false, error: 'timeout', quotas: [] };
    }
    if (res.error) {
      return { provider: 'hermes', ok: false, error: 'invalid output', quotas: [] };
    }
    if (res.exitCode !== 0) {
      return {
        provider: 'hermes',
        ok: false,
        error: `exited with code ${res.exitCode ?? 'unknown'}`,
        quotas: [],
      };
    }
    return parseHermesAuthListOutput(res.stdout);
  }

  private runCommand(
    provider: SubscriptionUsageProviderId,
    binary: string,
    args: string[],
    timeoutMs: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; error?: unknown }> {
    return new Promise((resolve) => {
      const proc = spawn(binary, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });

      let settled = false;
      let stdout = '';
      let stdoutBytes = 0;
      let stderr = '';

      const finish = (result: { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; error?: unknown }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (result.timedOut || result.error) {
          forceKillProcessTree(proc);
        } else {
          destroyProcessStreams(proc);
        }
        resolve(result);
      };

      const timer = setTimeout(() => {
        this.logger.warn('Provider command timed out', { provider });
        finish({ stdout, stderr, exitCode: null, timedOut: true });
      }, timeoutMs);
      timer.unref?.();

      proc.on('error', (error) => {
        this.logger.warn('Provider command error', { provider, reason: sanitizeUsageError(error) });
        finish({ stdout, stderr, exitCode: null, timedOut: false, error });
      });

      proc.stdout?.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          this.logger.warn('Provider command stdout exceeded byte limit', { provider });
          finish({
            stdout: '',
            stderr,
            exitCode: null,
            timedOut: false,
            error: new Error('stdout exceeded limit'),
          });
          return;
        }
        stdout += chunk.toString('utf8');
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 4096) {
          stderr += chunk.toString('utf8');
        }
      });

      proc.on('close', (exitCode) => {
        if (exitCode !== 0) {
          this.logger.warn('Provider command exited with error', {
            provider,
            exitCode,
          });
        }
        finish({ stdout, stderr, exitCode, timedOut: false });
      });
    });
  }
}
