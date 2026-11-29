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
  parseCodexRateLimitsResult,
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

  it.each(['claude', 'agy', 'hermes'] as const)('reports %s quota as unavailable', async (provider) => {
    const service = new SubscriptionUsageService({ getCatalog: () => null, pathValue: '' });
    expect(await service.getProviderUsage(provider)).toMatchObject({
      provider,
      ok: false,
      error: 'not-available',
      quotas: [],
    });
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

});

const codexFixture = `#!${process.execPath}
if (process.argv.slice(2).join(' ') !== 'app-server') process.exit(1);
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
`;

describe.skipIf(process.platform === 'win32')('SubscriptionUsageService POSIX process fixtures', () => {
  it('returns cached results within TTL and re-fetches on forceRefresh or expiry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawnea-usage-test-'));
    try {
      const binDir = join(dir, 'bin');
      const { mkdirSync, chmodSync } = await import('node:fs');
      mkdirSync(binDir);

      let currentNow = Date.parse('2026-11-28T23:40:00.000Z');
      const codexBin = join(binDir, 'codex');
      writeFileSync(codexBin, codexFixture);
      chmodSync(codexBin, 0o755);

      const service = new SubscriptionUsageService({
        getCatalog: () => null,
        cacheTtlMs: 60_000,
        now: () => currentNow,
        pathValue: binDir,
      });

      const firstRequest = service.getProviderUsage('codex');
      const overlappingRefresh = service.getProviderUsage('codex', { forceRefresh: true });
      const first = await firstRequest;
      expect(await overlappingRefresh).toBe(first);
      expect(first.ok).toBe(true);
      expect(first.fromCache).toBe(false);
      expect(first.quotas[0]?.remainingPercent).toBe(75);

      currentNow += 15_000;
      expect((await service.getProviderUsage('codex')).fromCache).toBe(true);
      expect((await service.getProviderUsage('codex', { forceRefresh: true })).fromCache).toBe(false);

      currentNow += 65_000;
      expect((await service.getProviderUsage('codex')).fromCache).toBe(false);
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
      const codexBin = join(binDir, 'codex');
      const { mkdirSync, chmodSync } = await import('node:fs');
      mkdirSync(binDir);
      writeFileSync(
        codexBin,
        `#!${process.execPath}
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n' + child.pid);
setInterval(() => {}, 1000);
`
      );
      chmodSync(codexBin, 0o755);

      const service = new SubscriptionUsageService({
        getCatalog: () => null,
        pathValue: binDir,
        codexTimeoutMs: 1_000,
      });

      const res = await service.getProviderUsage('codex');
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
          if (process.platform === 'linux') {
            const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
            return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
          }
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
      const codexBin = join(binDir, 'codex');
      const { mkdirSync, chmodSync } = await import('node:fs');
      mkdirSync(binDir);
      writeFileSync(
        codexBin,
        '#!/bin/sh\necho "SENSITIVE_STDERR_SECRET_123" >&2\nexit 2\n'
      );
      chmodSync(codexBin, 0o755);

      const warnSpy = vi.fn();
      const service = new SubscriptionUsageService({
        getCatalog: () => null,
        pathValue: binDir,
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

      const codexRes = await service.getProviderUsage('codex');
      expect(codexRes.ok).toBe(false);
      expect(codexRes.error).toBe('exited with code 2');
      expect(codexRes.error).not.toContain('SENSITIVE_STDERR_SECRET_123');
      expect(warnSpy).toHaveBeenCalled();
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('SENSITIVE_STDERR_SECRET_123');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses configured absolute executable path from catalog even when PATH is empty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawnea-abs-exec-'));
    try {
      const customCodex = join(dir, 'codex');
      const { chmodSync } = await import('node:fs');
      writeFileSync(customCodex, codexFixture);
      chmodSync(customCodex, 0o755);

      const catalog: OperationalCatalog = {
        version: 1,
        hosts: {
          local: {
            id: 'local',
            name: 'Local',
            enabled: true,
            projects: {},
            harnesses: {
              codex_abs: { id: 'codex_abs', name: 'Codex', command: customCodex, args: [], enabled: true },
            },
          },
        },
      };

      const service = new SubscriptionUsageService({
        getCatalog: () => catalog,
        pathValue: '',
      });
      const res = await service.getProviderUsage('codex');
      expect(res.ok).toBe(true);
      expect(res.quotas[0]?.remainingPercent).toBe(75);

      // Changing configured executable in catalog invalidates cache immediately.
      const customCodex2 = join(dir, 'codex2', 'codex');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(join(dir, 'codex2'));
      writeFileSync(customCodex2, codexFixture);
      chmodSync(customCodex2, 0o755);
      catalog.hosts.local.harnesses.codex_abs.command = customCodex2;

      const res2 = await service.getProviderUsage('codex');
      expect(res2.fromCache).toBe(false);
      expect(res2.quotas[0]?.remainingPercent).toBe(75);
      catalog.hosts.local.harnesses.codex_abs.args = ['--profile=demo'];
      expect(await service.getProviderUsage('codex')).toMatchObject({
        fromCache: false,
        ok: false,
        error: 'not-available',
      });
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
      writeFileSync(codexBin, codexFixture);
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
      const validCodex = join(dir, 'codex');
      const { chmodSync } = await import('node:fs');
      writeFileSync(validCodex, codexFixture);
      chmodSync(validCodex, 0o755);

      const catalog: OperationalCatalog = {
        version: 1,
        hosts: {
          local: {
            id: 'local',
            name: 'Local',
            enabled: true,
            projects: {},
            harnesses: {
              codex_missing: { id: 'codex_missing', name: 'Codex Missing', command: join(dir, 'missing-dir', 'codex'), args: [], enabled: true },
              codex_valid: { id: 'codex_valid', name: 'Codex Valid', command: validCodex, args: [], enabled: true },
            },
          },
        },
      };

      const service = new SubscriptionUsageService({
        getCatalog: () => catalog,
        pathValue: '',
      });
      const res = await service.getProviderUsage('codex');
      expect(res.ok).toBe(true);
      expect(res.quotas[0]?.remainingPercent).toBe(75);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
