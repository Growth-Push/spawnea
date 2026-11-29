import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { OperationalCatalog } from '@spawnea/domain';
import {
  SubscriptionUsageService,
  formatResetTime,
  formatWindowLabel,
  handleUsageGetProvider,
  listConfiguredLocalProviders,
  parseAgyUsageOutput,
  parseClaudeUsagePayload,
  parseCodexRateLimitsResult,
  parseHermesAuthListOutput,
  sanitizeUsageError,
} from './subscription-usage-service.js';

describe('subscription-usage-service parsers & helpers', () => {
  const fixedNow = Date.parse('2026-11-28T23:40:00.000Z');

  it('deduplicates configured local harnesses by provider and excludes remote/disabled ones', () => {
    const catalog: OperationalCatalog = {
      version: 1,
      hosts: {
        local: {
          id: 'local',
          name: 'Local',
          enabled: true,
          projects: {},
          harnesses: {
            codex_default: { id: 'codex_default', name: 'Codex', command: 'codex', args: [], enabled: true },
            codex_custom: { id: 'codex_custom', name: 'Codex Custom', command: '/usr/local/bin/codex', args: [], enabled: true },
            claude_code: { id: 'claude_code', name: 'Claude', command: 'claude-code', args: [], enabled: true },
            agy_cli: { id: 'agy_cli', name: 'Agy', command: 'agy', args: [], enabled: true },
            hermes_cli: { id: 'hermes_cli', name: 'Hermes', command: 'hermes', args: [], enabled: true },
            disabled_claude: { id: 'disabled_claude', name: 'Claude Off', command: 'claude', args: [], enabled: false },
            constructor_cmd: { id: 'constructor_cmd', name: 'Ctor', command: 'constructor', args: [], enabled: true },
            shell: { id: 'shell', name: 'Shell', command: 'zsh', args: [], enabled: true },
          },
        },
        remote: {
          id: 'remote',
          name: 'Remote',
          enabled: true,
          ssh: { target: 'remote.example.com' },
          projects: {},
          harnesses: {
            remote_codex: { id: 'remote_codex', name: 'Codex', command: 'codex', args: [], enabled: true },
          },
        },
        disabled_local: {
          id: 'disabled_local',
          name: 'Disabled Local',
          enabled: false,
          projects: {},
          harnesses: {
            hermes_disabled: { id: 'hermes_disabled', name: 'Hermes', command: 'hermes', args: [], enabled: true },
          },
        },
      },
    };

    expect(listConfiguredLocalProviders(catalog)).toEqual(['codex', 'claude', 'agy', 'hermes']);
    expect(listConfiguredLocalProviders(null)).toEqual([]);
  });

  it('formats window labels and reset times consistently', () => {
    expect(formatWindowLabel(300)).toBe('5h');
    expect(formatWindowLabel(10080)).toBe('7d');
    expect(formatWindowLabel(45)).toBe('45m');
    expect(formatWindowLabel(undefined)).toBe('window');

    const res = formatResetTime('2026-12-03T17:34:12+00:00', fixedNow);
    expect(res.resetsAt).toBe('2026-12-03T17:34:12.000Z');
    expect(res.resetsDisplay).toContain('(in 4d 17h 54m)');

    expect(formatResetTime(null, fixedNow)).toEqual({ resetsAt: null, resetsDisplay: '-' });
    expect(formatResetTime('2026-11-28T23:39:00Z', fixedNow).resetsDisplay).toContain('(now)');
  });

  it('parses codex JSON-RPC rateLimitsByLimitId payload', () => {
    const payload = {
      rateLimitsByLimitId: {
        codex: {
          limitName: 'codex',
          planType: 'prolite',
          primary: {
            usedPercent: 52,
            windowDurationMins: 10080,
            resetsAt: '2026-12-03T17:34:12+00:00',
          },
          secondary: {
            usedPercent: 10.5,
            windowDurationMins: 300,
            resetsAt: 1796000000,
          },
        },
      },
      rateLimitResetCredits: {
        availableCount: 3,
      },
    };

    const parsed = parseCodexRateLimitsResult(payload, fixedNow);
    expect(parsed).toMatchObject({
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
        },
        {
          scope: 'codex',
          window: '5h',
          remainingPercent: 89.5,
          usedPercent: 10.5,
        },
      ],
    });
  });

  it('parses claude OAuth usage payload and skips null buckets', () => {
    const payload = {
      five_hour: {
        utilization: 33,
        resets_at: '2026-11-29T02:39:59.617189+00:00',
      },
      seven_day: {
        utilization: 47.2,
        resets_at: '2026-12-03T23:59:59.617207+00:00',
      },
      seven_day_opus: null,
      seven_day_sonnet: {
        utilization: 12,
        resets_at: '2026-12-03T23:59:59Z',
      },
    };

    const parsed = parseClaudeUsagePayload(payload, fixedNow);
    expect(parsed).toMatchObject({
      provider: 'claude',
      ok: true,
      quotas: [
        { scope: 'all', window: '5h', remainingPercent: 67, usedPercent: 33 },
        { scope: 'all', window: '7d', remainingPercent: 52.8, usedPercent: 47.2 },
        { scope: 'sonnet', window: '7d', remainingPercent: 88, usedPercent: 12 },
      ],
    });
  });

  it('parses agy -p /usage table output and skips disabled rows', () => {
    const stdout = [
      'Gemini Models\tWeekly Limit Remaining\t46%\t2026-12-03T09:01:21Z',
      'Gemini Models\tFive Hour Limit Remaining\t55%\t2026-11-29T04:22:59Z',
      'Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-03T01:09:50Z',
      'Claude and GPT models\tFive Hour Limit Remaining\tdisabled',
    ].join('\n');

    const parsed = parseAgyUsageOutput(stdout, fixedNow);
    expect(parsed).toMatchObject({
      provider: 'agy',
      ok: true,
      quotas: [
        { scope: 'Gemini Models', window: '7d', remainingPercent: 46, usedPercent: 54 },
        { scope: 'Gemini Models', window: '5h', remainingPercent: 55, usedPercent: 45 },
        { scope: 'Claude and GPT models', window: '7d', remainingPercent: 0, usedPercent: 100 },
      ],
    });

    const emptyParsed = parseAgyUsageOutput('no valid rows\n', fixedNow);
    expect(emptyParsed.ok).toBe(false);
    expect(emptyParsed.error).toBe('invalid output');
  });

  it('parses hermes auth list output without leaking credential ids, including custom pools, spaced labels, and failure statuses', () => {
    const stdout = [
      'openai-codex (2 credentials):',
      '  #1  device_code          oauth   id=390733 priority=0 device_code rate-limited (429) (2h 10m left)',
      '  #2  Work account         oauth   id=99ae19 priority=1 device_code auth failed (401) ←',
      'custom:together.ai (1 credentials):',
      '  #1  Together key         api_key id=ab12cd priority=0',
    ].join('\n');

    const parsed = parseHermesAuthListOutput(stdout);
    expect(parsed).toEqual({
      provider: 'hermes',
      ok: true,
      quotas: [],
      credentialPools: [
        {
          pool: 'openai-codex',
          credentialCount: 2,
          credentials: [
            { label: 'device_code', authType: 'oauth', priority: 0, status: 'rate-limited' },
            { label: 'Work account', authType: 'oauth', priority: 1, active: true, status: 'auth failed' },
          ],
        },
        {
          pool: 'custom:together.ai',
          credentialCount: 1,
          credentials: [
            { label: 'Together key', authType: 'api_key', priority: 0 },
          ],
        },
      ],
    });
    expect(JSON.stringify(parsed)).not.toContain('390733');
    expect(JSON.stringify(parsed)).not.toContain('99ae19');
    expect(JSON.stringify(parsed)).not.toContain('ab12cd');
  });

  it('sanitizes tokens from error messages', () => {
    const sanitized = sanitizeUsageError(
      new Error('Request failed with Bearer secret-token-123 and sk-ant-api03-abcdef123456')
    );
    expect(sanitized).not.toContain('secret-token-123');
    expect(sanitized).not.toContain('sk-ant-api03-abcdef123456');
    expect(sanitized).toContain('Bearer [REDACTED]');
  });
});

describe('SubscriptionUsageService caching & error isolation', () => {
  it('returns cached results within TTL and re-fetches on forceRefresh or expiry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawnea-usage-test-'));
    try {
      const binDir = join(dir, 'bin');
      const claudeBin = join(binDir, 'claude');
      const credsPath = join(dir, 'creds.json');
      const { mkdirSync, chmodSync } = await import('node:fs');
      mkdirSync(binDir);
      writeFileSync(claudeBin, '#!/bin/sh\nexit 0\n');
      chmodSync(claudeBin, 0o755);
      writeFileSync(credsPath, JSON.stringify({ claudeAiOauth: { accessToken: 'test-token-value' } }));

      let currentNow = Date.parse('2026-11-28T23:40:00.000Z');
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          five_hour: { utilization: 25, resets_at: '2026-11-29T02:00:00Z' },
        }),
      });

      const service = new SubscriptionUsageService({
        getCatalog: () => null,
        cacheTtlMs: 60_000,
        now: () => currentNow,
        pathValue: binDir,
        credentialsPath: credsPath,
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const first = await service.getProviderUsage('claude');
      expect(first.ok).toBe(true);
      expect(first.fromCache).toBe(false);
      expect(first.quotas[0]?.remainingPercent).toBe(75);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      currentNow += 15_000;
      const second = await service.getProviderUsage('claude');
      expect(second.fromCache).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const forced = await service.getProviderUsage('claude', { forceRefresh: true });
      expect(forced.fromCache).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      currentNow += 65_000;
      const expired = await service.getProviderUsage('claude');
      expect(expired.fromCache).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns a clean error row when CLI binary is missing from PATH', async () => {
    const service = new SubscriptionUsageService({
      getCatalog: () => null,
      pathValue: '/nonexistent-dir-for-test',
    });

    const res = await service.getProviderUsage('codex');
    expect(res.ok).toBe(false);
    expect(res.error).toBe('not installed');
    expect(res.quotas).toEqual([]);
  });

  it('(A) handles codex closing stdin immediately without unhandled exception', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawnea-codex-stdin-'));
    try {
      const binDir = join(dir, 'bin');
      const codexBin = join(binDir, 'codex');
      const { mkdirSync, chmodSync } = await import('node:fs');
      mkdirSync(binDir);
      writeFileSync(
        codexBin,
        `#!${process.execPath}\nprocess.stdin.destroy();\nsetTimeout(() => process.exit(1), 50);\n`
      );
      chmodSync(codexBin, 0o755);

      const service = new SubscriptionUsageService({
        getCatalog: () => null,
        pathValue: binDir,
        codexTimeoutMs: 2_000,
      });

      const res = await service.getProviderUsage('codex');
      expect(res.ok).toBe(false);
      expect(['invalid output', 'exited with code 1']).toContain(res.error);
      expect(res.quotas).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(B) kills entire process tree including grandchild on timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawnea-tree-kill-'));
    const pidFile = join(dir, 'pids.txt');
    let pids: number[] = [];
    try {
      const binDir = join(dir, 'bin');
      const agyBin = join(binDir, 'agy');
      const { mkdirSync, chmodSync } = await import('node:fs');
      mkdirSync(binDir);
      writeFileSync(
        agyBin,
        `#!${process.execPath}
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n' + child.pid);
setInterval(() => {}, 1000);
`
      );
      chmodSync(agyBin, 0o755);

      const service = new SubscriptionUsageService({
        getCatalog: () => null,
        pathValue: binDir,
        agyTimeoutMs: 200,
      });

      const res = await service.getProviderUsage('agy');
      expect(res.ok).toBe(false);
      expect(res.error).toBe('timeout');

      pids = readFileSync(pidFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => Number(line.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
      expect(pids.length).toBe(2);

      const isAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      const deadline = Date.now() + 2_500;
      while (Date.now() < deadline && pids.some(isAlive)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(pids.some(isAlive)).toBe(false);
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already dead.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(C) prevents stale in-flight fetch from overwriting newer forceRefresh cache in both completion orders', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawnea-cache-race-'));
    try {
      const binDir = join(dir, 'bin');
      const claudeBin = join(binDir, 'claude');
      const credsPath = join(dir, 'creds.json');
      const { mkdirSync, chmodSync } = await import('node:fs');
      mkdirSync(binDir);
      writeFileSync(claudeBin, '#!/bin/sh\nexit 0\n');
      chmodSync(claudeBin, 0o755);
      writeFileSync(credsPath, JSON.stringify({ claudeAiOauth: { accessToken: 'test-token-value' } }));

      // Order 1: newer forceRefresh finishes FIRST, older in-flight finishes SECOND.
      let resolveFirst!: (value: unknown) => void;
      let resolveSecond!: (value: unknown) => void;
      let callCount = 0;
      const fetchMock = vi.fn().mockImplementation(() => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return new Promise((resolve) => {
          resolveSecond = resolve;
        });
      });

      const service = new SubscriptionUsageService({
        getCatalog: () => null,
        cacheTtlMs: 60_000,
        pathValue: binDir,
        credentialsPath: credsPath,
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const p1 = service.getProviderUsage('claude');
      await new Promise((r) => setTimeout(r, 10));
      const p2 = service.getProviderUsage('claude', { forceRefresh: true });
      await new Promise((r) => setTimeout(r, 10));

      resolveSecond({
        ok: true,
        json: async () => ({ five_hour: { utilization: 10, resets_at: '2026-11-29T02:00:00Z' } }),
      });
      const r2 = await p2;
      expect(r2.quotas[0]?.remainingPercent).toBe(90);

      resolveFirst({
        ok: true,
        json: async () => ({ five_hour: { utilization: 80, resets_at: '2026-11-29T02:00:00Z' } }),
      });
      await p1;

      const cachedAfterOrder1 = await service.getProviderUsage('claude');
      expect(cachedAfterOrder1.fromCache).toBe(true);
      expect(cachedAfterOrder1.quotas[0]?.remainingPercent).toBe(90);

      // Order 2: older in-flight finishes FIRST, newer forceRefresh finishes SECOND.
      callCount = 0;
      const p3 = service.getProviderUsage('claude', { forceRefresh: true });
      await new Promise((r) => setTimeout(r, 10));
      const p4 = service.getProviderUsage('claude', { forceRefresh: true });
      await new Promise((r) => setTimeout(r, 10));

      resolveFirst({
        ok: true,
        json: async () => ({ five_hour: { utilization: 70, resets_at: '2026-11-29T02:00:00Z' } }),
      });
      await p3;

      resolveSecond({
        ok: true,
        json: async () => ({ five_hour: { utilization: 5, resets_at: '2026-11-29T02:00:00Z' } }),
      });
      await p4;

      const cachedAfterOrder2 = await service.getProviderUsage('claude');
      expect(cachedAfterOrder2.fromCache).toBe(true);
      expect(cachedAfterOrder2.quotas[0]?.remainingPercent).toBe(95);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(D) validates configured provider and boolean forceRefresh in IPC handler', async () => {
    const getProviderUsage = vi.fn().mockResolvedValue({
      provider: 'codex',
      ok: true,
      quotas: [],
      checkedAt: '2026-11-28T23:40:00.000Z',
      fromCache: false,
    });
    const mockService = {
      listProviders: () => ['codex'] as Array<'codex'>,
      getProviderUsage,
    };

    await expect(handleUsageGetProvider(mockService, 'claude')).rejects.toThrow(
      'Subscription usage provider is not configured for a local harness'
    );
    await expect(handleUsageGetProvider(mockService, 'unknown')).rejects.toThrow(
      'Subscription usage provider is not configured for a local harness'
    );

    await handleUsageGetProvider(mockService, 'codex', { forceRefresh: 'yes' });
    expect(getProviderUsage).toHaveBeenLastCalledWith('codex', { forceRefresh: false });

    await handleUsageGetProvider(mockService, 'codex', { forceRefresh: true });
    expect(getProviderUsage).toHaveBeenLastCalledWith('codex', { forceRefresh: true });
  });

  it('(E) returns fixed error messages without leaking stderr and maps invalid reset dates to null', async () => {
    expect(formatResetTime('not-a-valid-date', Date.parse('2026-11-28T23:40:00.000Z'))).toEqual({
      resetsAt: null,
      resetsDisplay: '-',
    });

    const dir = mkdtempSync(join(tmpdir(), 'spawnea-err-fixed-'));
    try {
      const binDir = join(dir, 'bin');
      const agyBin = join(binDir, 'agy');
      const claudeBin = join(binDir, 'claude');
      const { mkdirSync, chmodSync } = await import('node:fs');
      mkdirSync(binDir);
      writeFileSync(
        agyBin,
        '#!/bin/sh\necho "SENSITIVE_STDERR_SECRET_123" >&2\nexit 2\n'
      );
      chmodSync(agyBin, 0o755);
      writeFileSync(claudeBin, '#!/bin/sh\nexit 0\n');
      chmodSync(claudeBin, 0o755);

      const warnSpy = vi.fn();
      const service = new SubscriptionUsageService({
        getCatalog: () => null,
        pathValue: binDir,
        credentialsPath: join(dir, 'missing-creds.json'),
        logger: {
          namespace: 'test',
          minLevel: 'debug',
          debug: vi.fn(),
          info: vi.fn(),
          warn: warnSpy,
          error: vi.fn(),
          child: vi.fn(),
        },
      });

      const agyRes = await service.getProviderUsage('agy');
      expect(agyRes.ok).toBe(false);
      expect(agyRes.error).toBe('exited with code 2');
      expect(agyRes.error).not.toContain('SENSITIVE_STDERR_SECRET_123');
      expect(warnSpy).toHaveBeenCalled();

      const claudeRes = await service.getProviderUsage('claude');
      expect(claudeRes.ok).toBe(false);
      expect(claudeRes.error).toBe('credentials missing');

      // Malformed JSON credentials must not log raw file contents.
      const badCredsPath = join(dir, 'bad-creds.json');
      writeFileSync(badCredsPath, 'RAW_MALFORMED_TOKEN_SECRET_XYZ');
      const warnSpy2 = vi.fn();
      const service2 = new SubscriptionUsageService({
        getCatalog: () => null,
        pathValue: binDir,
        credentialsPath: badCredsPath,
        logger: {
          namespace: 'test',
          minLevel: 'debug',
          debug: vi.fn(),
          info: vi.fn(),
          warn: warnSpy2,
          error: vi.fn(),
          child: vi.fn(),
        },
      });
      const badRes = await service2.getProviderUsage('claude');
      expect(badRes.ok).toBe(false);
      expect(badRes.error).toBe('credentials missing');
      expect(JSON.stringify(warnSpy2.mock.calls)).not.toContain('RAW_MALFORMED_TOKEN_SECRET_XYZ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses configured absolute executable path from catalog even when PATH is empty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawnea-abs-exec-'));
    try {
      const customAgy = join(dir, 'agy');
      const { chmodSync } = await import('node:fs');
      writeFileSync(
        customAgy,
        '#!/bin/sh\nprintf \'%s\\t%s\\t%s\\t%s\\n\' \'Gemini Models\' \'Weekly Limit Remaining\' \'50%\' \'2026-12-03T09:01:21Z\'\n'
      );
      chmodSync(customAgy, 0o755);

      const catalog: OperationalCatalog = {
        version: 1,
        hosts: {
          local: {
            id: 'local',
            name: 'Local',
            enabled: true,
            projects: {},
            harnesses: {
              agy_abs: { id: 'agy_abs', name: 'Agy', command: customAgy, args: [], enabled: true },
            },
          },
        },
      };

      const service = new SubscriptionUsageService({
        getCatalog: () => catalog,
        pathValue: '',
      });
      const res = await service.getProviderUsage('agy');
      expect(res.ok).toBe(true);
      expect(res.quotas[0]?.remainingPercent).toBe(50);

      // Changing configured executable in catalog invalidates cache immediately.
      const customAgy2 = join(dir, 'agy2', 'agy');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(join(dir, 'agy2'));
      writeFileSync(
        customAgy2,
        '#!/bin/sh\nprintf \'%s\\t%s\\t%s\\t%s\\n\' \'Gemini Models\' \'Weekly Limit Remaining\' \'90%\' \'2026-12-03T09:01:21Z\'\n'
      );
      chmodSync(customAgy2, 0o755);
      catalog.hosts.local.harnesses.agy_abs.command = customAgy2;

      const res2 = await service.getProviderUsage('agy');
      expect(res2.fromCache).toBe(false);
      expect(res2.quotas[0]?.remainingPercent).toBe(90);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('completes Codex initialize handshake before sending initialized and rateLimits/read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawnea-codex-handshake-'));
    try {
      const binDir = join(dir, 'bin');
      const codexBin = join(binDir, 'codex');
      const { mkdirSync, chmodSync } = await import('node:fs');
      mkdirSync(binDir);
      writeFileSync(
        codexBin,
        `#!${process.execPath}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let step = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (step === 0 && msg.id === 1 && msg.method === 'initialize') {
    step = 1;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\\n');
  } else if (step === 1 && msg.method === 'initialized') {
    step = 2;
  } else if (step === 2 && msg.id === 2 && msg.method === 'account/rateLimits/read') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      result: {
        rateLimitsByLimitId: {
          codex: {
            planType: 'plus',
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: '2026-12-03T17:34:12Z' },
          },
        },
      },
    }) + '\\n', () => rl.close());
  }
});
`
      );
      chmodSync(codexBin, 0o755);

      const service = new SubscriptionUsageService({
        getCatalog: () => null,
        pathValue: binDir,
        codexTimeoutMs: 2_000,
      });

      const res = await service.getProviderUsage('codex');
      expect(res.ok).toBe(true);
      expect(res.plan).toBe('plus');
      expect(res.quotas[0]?.remainingPercent).toBe(75);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to second configured executable when first candidate is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawnea-fallback-exec-'));
    try {
      const validAgy = join(dir, 'agy');
      const { chmodSync } = await import('node:fs');
      writeFileSync(
        validAgy,
        '#!/bin/sh\nprintf \'%s\\t%s\\t%s\\t%s\\n\' \'Gemini Models\' \'Weekly Limit Remaining\' \'65%\' \'2026-12-03T09:01:21Z\'\n'
      );
      chmodSync(validAgy, 0o755);

      const catalog: OperationalCatalog = {
        version: 1,
        hosts: {
          local: {
            id: 'local',
            name: 'Local',
            enabled: true,
            projects: {},
            harnesses: {
              agy_missing: { id: 'agy_missing', name: 'Agy Missing', command: join(dir, 'missing-dir', 'agy'), args: [], enabled: true },
              agy_valid: { id: 'agy_valid', name: 'Agy Valid', command: validAgy, args: [], enabled: true },
            },
          },
        },
      };

      const service = new SubscriptionUsageService({
        getCatalog: () => catalog,
        pathValue: '',
      });
      const res = await service.getProviderUsage('agy');
      expect(res.ok).toBe(true);
      expect(res.quotas[0]?.remainingPercent).toBe(65);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
