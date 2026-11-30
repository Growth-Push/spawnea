import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDatabase, createRepositories, type Repositories } from '@spawnea/db';
import { LocalHostAdapter, MockHostAdapter, OnePasswordResolver, SSHHostAdapter, GitService, TmuxManager } from '@spawnea/hosts';
import * as hostOperations from '@spawnea/hosts';
import {
  createLogger,
  type Logger,
  type SessionTopologySnapshot,
  type OperationalCatalog,
  createCatalogProjectPathLocator,
  createCatalogWorktreePathLocator,
  registerSensitiveValue,
  SecretResolutionError,
} from '@spawnea/domain';
import { CatalogManager } from './catalog-manager.js';
import { SessionContextStore } from './session-context-store.js';
import { PtyBroker } from './pty-broker.js';
import { SessionManager } from './session-manager.js';

describe('SessionManager', () => {
  let tempDir: string;
  let repos: Repositories;
  let dbConn: ReturnType<typeof createDatabase>;
  let catManager: CatalogManager;
  let contextStore: SessionContextStore;
  let ptyBroker: PtyBroker;
  let sessionManager: SessionManager;
  let mockHost: MockHostAdapter;
  let logger: Logger;

  async function enableManagedWorktrees(profile?: { id: string; command: string; args: string[] }): Promise<void> {
    mockHost.customRules.push({ pattern: 'git merge-tree --write-tree', response: { stdout: '0123456789abcdef0123456789abcdef01234567\0', stderr: '', exitCode: 0 } });
    const catalogPath = join(tempDir, 'spawnea.yaml');
    writeFileSync(catalogPath, `
version: 1
hosts:
  dev-workstation:
    name: Development Workstation
    enabled: true
    projects:
      spawnea:
        name: Spawnea
        path: /workspace/spawnea
        base_branch: main
        worktree:
          enabled: true
          copy_files: []
        enabled: true
    harnesses:
      claude:
        name: Claude Code
        command: claude
        args: []
        enabled: true
${profile ? `      ${profile.id}:
        name: Example Review Profile
        command: ${profile.command}
        args: ${JSON.stringify(profile.args)}
        enabled: true
` : ''}
`);
    catManager = new CatalogManager({ catalogPath });
    expect(catManager.load().errors).toBeNull();
    sessionManager = new SessionManager({
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker,
      hostAdapterFactory: async () => mockHost,
    });

    mockHost.customRules.push({
      pattern: 'git rev-parse --show-toplevel',
      response: (_command, options) => ({
        stdout: `${options?.cwd || '/workspace/spawnea'}\n`,
        stderr: '',
        exitCode: 0,
      }),
    });
    mockHost.customRules.push({
      pattern: /git rev-parse '[^']+\^\{commit\}'/,
      response: () => ({
        stdout: '0123456789abcdef0123456789abcdef01234567\n',
        stderr: '',
        exitCode: 0,
      }),
    });
    mockHost.customRules.push({
      pattern: 'git branch --show-current',
      response: (_command, options) => {
        const cwd = options?.cwd || '';
        const leaf = cwd.split('/').pop() || '';
        return {
          stdout: cwd.includes('__worktrees/') ? `spawnea/${leaf}\n` : 'main\n',
          stderr: '',
          exitCode: 0,
        };
      },
    });
    const trackedWorktrees = new Map<string, string>();
    const trackedBranches = new Set<string>(['main']);
    mockHost.customRules.push({
      pattern: 'git worktree add -b',
      response: (command) => {
        const parts = command.match(/git worktree add -b '([^']+)' '([^']+)'/);
        if (parts) {
          trackedWorktrees.set(parts[2], parts[1]);
          trackedBranches.add(parts[1]);
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });
    mockHost.customRules.push({
      pattern: 'git worktree list --porcelain',
      response: () => {
        let out = 'worktree /workspace/spawnea\nbranch refs/heads/main\n\n';
        for (const [wtPath, wtBranch] of trackedWorktrees.entries()) {
          out += `worktree ${wtPath}\nbranch refs/heads/${wtBranch}\n\n`;
        }
        return { stdout: out, stderr: '', exitCode: 0 };
      },
    });
    mockHost.customRules.push({
      pattern: 'git status --porcelain=v1 --untracked-files=all',
      response: () => ({ stdout: '', stderr: '', exitCode: 0 }),
    });
    mockHost.customRules.push({
      pattern: 'git merge --no-ff',
      response: () => ({ stdout: 'Merge made by the recursive strategy.\n', stderr: '', exitCode: 0 }),
    });
    mockHost.customRules.push({
      pattern: 'git worktree remove',
      response: (command) => {
        const parts = command.match(/git worktree remove (?:-- )?'([^']+)'/);
        if (parts) {
          trackedWorktrees.delete(parts[1]);
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });
    mockHost.customRules.push({
      pattern: 'git branch -d',
      response: (command) => {
        const parts = command.match(/git branch -d.*?['"]([^'"]+)['"]/);
        if (parts) {
          trackedBranches.delete(parts[1]);
        }
        return { stdout: 'Deleted branch\n', stderr: '', exitCode: 0 };
      },
    });
    mockHost.customRules.push({
      pattern: 'git show-ref --verify --quiet',
      response: (command) => {
        const match = command.match(/refs\/heads\/([^']+)/);
        const branch = match ? match[1] : '';
        return {
          stdout: '',
          stderr: '',
          exitCode: trackedBranches.has(branch) ? 0 : 1,
        };
      },
    });
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'spawnea-test-mgr-'));
    dbConn = createDatabase({ path: ':memory:', migrate: true });
    repos = createRepositories(dbConn.db);
    catManager = new CatalogManager();
    contextStore = new SessionContextStore({ storeDir: join(tempDir, 'sessions') });
    ptyBroker = new PtyBroker();
    mockHost = new MockHostAdapter('dev-workstation', ['/workspace/spawnea']);

    // Seed mock server, project, agent in DB
    await repos.servers.save({
      id: 'dev-workstation',
      name: 'Development Workstation',
      host: 'example-host',
      sshPort: 22,
      enabled: true,
    });

    await repos.projects.save({
      id: 'dev-workstation:spawnea',
      serverId: 'dev-workstation',
      name: 'Spawnea',
      rootPath: '/workspace/spawnea',
    });

    await repos.agents.save({
      id: 'dev-workstation:claude',
      name: 'Claude Code',
      harness: 'claude',
      command: 'claude',
    });

    logger = createLogger('session-manager-test');
    sessionManager = new SessionManager({
      logger,
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker,
      hostAdapterFactory: async (_serverId) => mockHost,
    });
  });

  afterEach(async () => {
    await sessionManager.dispose();
    dbConn.close();
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('sendPrompt delivery', () => {
    async function createPromptSession() {
      return repos.sessions.save({
        id: 'sess-prompt',
        name: 'Prompt Session',
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Prompt delivery',
        worktreePath: '/workspace/spawnea',
        branch: 'main',
        tmuxSessionName: 'spawnea-prompt',
        status: 'working',
      });
    }

    it('delivers through an active PTY', async () => {
      await createPromptSession();
      vi.spyOn(ptyBroker, 'getMetrics').mockReturnValue({ recentOutputBytes: 0 });
      const write = vi.spyOn(ptyBroker, 'write').mockReturnValue(true);

      await expect(sessionManager.sendPrompt('sess-prompt', 'Run tests')).resolves.toEqual({
        delivered: true,
        deliveryMethod: 'pty',
      });
      expect(write.mock.calls).toEqual([
        ['pty-sess-prompt', '\x1b[200~Run tests\x1b[201~'],
        ['pty-sess-prompt', '\r'],
      ]);
    });

    it('closes a same-project child without removing shared files and injects its own identity', async () => {
      await createPromptSession();
      const child = await sessionManager.createChildSession({ parentSessionId: 'sess-prompt', task: 'Shared child', workspace: 'same-project' }, 'control');
      const launch = mockHost.executedCommands.find(({ command }) => command.includes('SPAWNEA_SESSION_ID=') && command.includes(child.id));
      expect(launch).toBeDefined();
      await expect(sessionManager.closeSharedChildSession(child.id)).rejects.toThrow('force=true');
      mockHost.executedCommands.length = 0;
      await expect(sessionManager.closeSharedChildSession(child.id, true)).resolves.toMatchObject({ removed: true, workspacePreserved: true });
      expect(await repos.sessions.findById('sess-prompt')).not.toBeNull();
      expect(mockHost.executedCommands.some(({ command }) => /worktree remove|git clean|git reset/.test(command))).toBe(false);
    });

    it('reports a failed Enter without replaying already delivered text', async () => {
      await createPromptSession();
      vi.spyOn(ptyBroker, 'getMetrics').mockReturnValue({ recentOutputBytes: 0 });
      vi.spyOn(ptyBroker, 'write').mockReturnValueOnce(true).mockReturnValueOnce(false);
      await expect(sessionManager.sendPrompt('sess-prompt', 'Run tests')).rejects.toThrow('Enter could not be confirmed');
      expect(mockHost.executedCommands.some(({ command }) => command.includes('tmux send-keys'))).toBe(false);
    });

    it('falls back to tmux when the PTY closes after its metrics are read', async () => {
      await createPromptSession();
      vi.spyOn(ptyBroker, 'getMetrics').mockReturnValue({ recentOutputBytes: 0 });
      vi.spyOn(ptyBroker, 'write').mockReturnValue(false);

      await expect(sessionManager.sendPrompt('sess-prompt', 'Run tests')).resolves.toEqual({
        delivered: true,
        deliveryMethod: 'tmux',
      });
      expect(mockHost.executedCommands.some(({ command }) => command.includes('tmux send-keys'))).toBe(true);
    });

    it('throws when tmux cannot deliver the prompt', async () => {
      await createPromptSession();
      mockHost.customRules.push({
        pattern: "tmux send-keys -t 'spawnea-prompt' -l",
        response: { stdout: '', stderr: 'send failed', exitCode: 1 },
      });
      vi.spyOn(ptyBroker, 'getMetrics').mockReturnValue({ recentOutputBytes: 0 });
      vi.spyOn(ptyBroker, 'write').mockReturnValue(false);

      await expect(sessionManager.sendPrompt('sess-prompt', 'Run tests')).rejects.toThrow(
        "Failed to deliver prompt to tmux session 'spawnea-prompt'"
      );
    });
  });

  it('tests selected host connection successfully (FG-1.2, FG-2.1)', async () => {
    const result = await sessionManager.testHost('dev-workstation');
    expect(result.success).toBe(true);
    expect(result.hostId).toBe('dev-workstation');
  });

  it('rejects session file paths outside the active worktree', async () => {
    const session = await repos.sessions.save({
      id: 'sess-path-boundary',
      name: 'Path Boundary Session',
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Test path boundaries',
      worktreePath: '/workspace/spawnea',
      branch: 'main',
      tmuxSessionName: 'spawnea-path-boundary',
      status: 'working',
    });
    const listFiles = vi.spyOn(mockHost, 'listFiles');
    const readFile = vi.spyOn(mockHost, 'readFile');

    await expect(sessionManager.listFiles(session.id, '../../etc')).rejects.toThrow();
    await expect(sessionManager.listFiles(session.id, '/workspace/spawnea-other')).rejects.toThrow();
    await expect(sessionManager.readFile(session.id, '../outside.txt')).rejects.toThrow();
    await expect(sessionManager.readFile(session.id, '/workspace/spawnea-other/file.txt')).rejects.toThrow();

    expect(listFiles).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('creates an Spawnea-owned persistent session and context file (FG-2.2)', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Implement authentication flow',
    });

    expect(session).toBeDefined();
    expect(session.task).toBe('Implement authentication flow');
    expect(session.status).toBe('working');
    expect(session.tmuxSessionName).toContain('spawnea-implement-authentication-');

    // Verify context file was persisted
    const context = await contextStore.load(session.id);
    expect(context).not.toBeNull();
    expect(context?.sessionId).toBe(session.id);
    expect(context?.project.path).toBe('/workspace/spawnea');
    expect(context?.persistentSession.name).toBe(session.tmuxSessionName);
    expect(context?.creationSource).toBe('ui');
    expect(session.creationSource).toBe('ui');
  });

  it('creates a local Claude session with injected --session-id and persists agentSessionId', async () => {
    await enableManagedWorktrees();
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Local Claude task',
    });

    expect(session.agentSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    const context = await contextStore.load(session.id);
    expect(context?.agentSessionId).toBe(session.agentSessionId);
    expect(context?.harness.args).toEqual(['--session-id', session.agentSessionId!]);
  });

  it('persists the generated Claude session ID instead of a flag-shaped name after a literal --', async () => {
    const args = ['--append-system-prompt', '--', '--name', '--session-id=label'];
    await enableManagedWorktrees({ id: 'claude-review', command: 'claude', args });
    const agentId = 'dev-workstation:claude-review';
    await repos.agents.save({ id: agentId, name: 'Claude review', harness: 'claude', command: 'claude' });
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId,
      task: 'Local Claude task',
    });

    const id = session.agentSessionId;
    expect(id).toMatch(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
    expect((await repos.sessions.findById(session.id))?.agentSessionId).toBe(id);
    expect(await contextStore.load(session.id)).toMatchObject({
      agentSessionId: id,
      harness: { args: [...args, '--session-id', id] },
    });
  });

  it('retrieves session history through getSessionHistory delegating to SessionHistoryService', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Check history retrieval',
    });

    const history = await sessionManager.getSessionHistory(session.id);
    expect(history).toBeDefined();
    expect(history.sessionId).toBe(session.id);
    // Because no transcript file exists on disk in unit test, it falls back to screen
    expect(history.source).toBe('screen');
    expect(Array.isArray(history.items)).toBe(true);
  });

  it('resolves the first window once and inspects that window for both pane PID and screen tail', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Check window alignment',
    });

    const tmux = (sessionManager as any).tmuxManager;
    const resolveWindowSpy = vi.spyOn(tmux, 'resolveFirstWindowIndex').mockResolvedValue(0);
    const getPaneSpy = vi.spyOn(tmux, 'getPaneInspection').mockResolvedValue({
      sessionName: session.tmuxSessionName,
      panePid: 9876,
      paneCurrentCommand: 'codex',
      paneDead: false,
    });
    const captureTailSpy = vi.spyOn(tmux, 'capturePaneTailDetailed').mockResolvedValue({
      success: true,
      lines: [
        '› Prompt in window 0',
        'Worked for 1s · done',
      ],
    });
    vi.spyOn(tmux, 'hasSession').mockResolvedValue(true);

    const history = await sessionManager.getSessionHistory(session.id);

    expect(resolveWindowSpy).toHaveBeenCalledWith(expect.anything(), session.tmuxSessionName);
    expect(getPaneSpy).toHaveBeenCalledWith(expect.anything(), session.tmuxSessionName, 0);
    expect(captureTailSpy).toHaveBeenCalledWith(expect.anything(), session.tmuxSessionName, 100, 0, true);
    expect(history.sessionId).toBe(session.id);
    expect(history.captureSuccess).toBe(true);
  });

  it('captures screen history with joinWrapped = true to preserve soft-wrapped prompts', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Check soft wrapped prompt',
    });

    const tmux = (sessionManager as any).tmuxManager;
    vi.spyOn(tmux, 'hasSession').mockResolvedValue(true);
    vi.spyOn(tmux, 'resolveFirstWindowIndex').mockResolvedValue(0);
    vi.spyOn(tmux, 'getPaneInspection').mockResolvedValue(null);
    const captureTailSpy = vi.spyOn(tmux, 'capturePaneTailDetailed').mockImplementation(
      async (_host, _sess, _lines, _win, joinWrapped) => {
        if (joinWrapped) {
          // Soft-wrapped prompt joined with -J by tmux
          return {
            success: true,
            lines: [
              '❯ Please review the entire patch carefully and check for soft-wrapped input across terminal widths',
              '● The patch looks solid and verified',
              '✻ Done in 0.8s',
            ],
          };
        }
        // Physical terminal lines without -J would split across screen width
        return {
          success: true,
          lines: [
            '❯ Please review the entire patch carefully',
            'and check for soft-wrapped input across terminal widths',
            '● The patch looks solid and verified',
            '✻ Done in 0.8s',
          ],
        };
      }
    );

    const history = await sessionManager.getSessionHistory(session.id);

    // Verify joinWrapped flag was passed
    expect(captureTailSpy).toHaveBeenCalledWith(expect.anything(), session.tmuxSessionName, 100, 0, true);
    expect(history.captureSuccess).toBe(true);

    // Because joinWrapped was true, user prompt is unified into a single user turn rather than split into agent role
    expect(history.items.length).toBeGreaterThanOrEqual(2);
    expect(history.items[0]).toMatchObject({
      role: 'user',
      text: 'Please review the entire patch carefully and check for soft-wrapped input across terminal widths',
      turnBoundary: 'start',
    });
    expect(history.items[1].role).toBe('agent');
  });

  it('propagates captureSuccess: false when capturePaneTailDetailed fails even if hasSession succeeds', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Check capture failure propagation',
    });

    const tmux = (sessionManager as any).tmuxManager;
    vi.spyOn(tmux, 'hasSession').mockResolvedValue(true);
    vi.spyOn(tmux, 'resolveFirstWindowIndex').mockResolvedValue(0);
    vi.spyOn(tmux, 'getPaneInspection').mockResolvedValue(null);
    vi.spyOn(tmux, 'capturePaneTailDetailed').mockResolvedValue({
      success: false,
      lines: [],
    });

    const history = await sessionManager.getSessionHistory(session.id);
    expect(history.captureSuccess).toBe(false);
    expect(history.source).toBe('screen');
    expect(history.items).toEqual([]);
  });

  it('throws from captureSessionTerminal when tmux capture fails and returns empty string when capture succeeds empty', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Check captureSessionTerminal error propagation',
    });

    const tmux = (sessionManager as any).tmuxManager;
    const captureSpy = vi.spyOn(tmux, 'capturePaneTailDetailed');

    captureSpy.mockResolvedValueOnce({ success: false, lines: [] });
    await expect(sessionManager.captureSessionTerminal(session.id)).rejects.toThrow(
      `Failed to capture terminal output for session '${session.id}'`
    );

    captureSpy.mockResolvedValueOnce({ success: true, lines: [] });
    await expect(sessionManager.captureSessionTerminal(session.id)).resolves.toBe('');
  });

  describe('direct root model validation before resource creation', () => {
    const input = {
      serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude', task: 'Validate root model', useWorktree: true,
    };

    async function expectResourceFreeRejection(agentId: string, model: string, message: string) {
      const prepare = vi.spyOn(hostOperations, 'prepareProjectFolder');
      const saveSession = vi.spyOn(repos.sessions, 'save');
      const saveContext = vi.spyOn(contextStore, 'save');
      const createWorktree = vi.spyOn(GitService.prototype, 'createManagedWorktree');
      const launchTmux = vi.spyOn(TmuxManager.prototype, 'createPersistentSession');
      const commandsBefore = [...mockHost.executedCommands];
      try {
        await expect(sessionManager.createSession({ ...input, agentId, model })).rejects.toThrow(message);
        expect(prepare).not.toHaveBeenCalled();
        expect(saveSession).not.toHaveBeenCalled();
        expect(saveContext).not.toHaveBeenCalled();
        expect(createWorktree).not.toHaveBeenCalled();
        expect(launchTmux).not.toHaveBeenCalled();
        expect(mockHost.executedCommands).toEqual(commandsBefore);
        expect(await repos.sessions.findAll()).toEqual([]);
        expect(await contextStore.list()).toEqual([]);
      } finally {
        for (const spy of [prepare, saveSession, saveContext, createWorktree, launchTmux]) spy.mockRestore();
      }
    }

    it.each(['', ' model', 'model ', 'mo del', 'model\tname', 'model\nname', 'model$unsafe', '-model', 'a'.repeat(241)])(
      'rejects invalid literal %j directly without preparation, persistence, worktree or tmux', async (model) => {
        await enableManagedWorktrees();
        await expectResourceFreeRejection(input.agentId, model, 'safe model identifier');
      },
    );

    it('rejects an invalid effort before preparing the root workspace', async () => {
      const commandsBefore = [...mockHost.executedCommands];
      await expect(sessionManager.createSession({ ...input, effort: 'invalid' })).rejects.toThrow('Invalid effort');
      expect(mockHost.executedCommands).toEqual(commandsBefore);
      expect(await repos.sessions.findAll()).toEqual([]);
      expect(await contextStore.list()).toEqual([]);
    });

    it('rejects an invalid child effort before preparing a worktree or allocating a child alias', async () => {
      const parent = await sessionManager.createSession({ ...input, useWorktree: false });
      const allocateAlias = vi.spyOn(repos.sessions, 'allocateChildAlias');
      const commandsBefore = [...mockHost.executedCommands];
      try {
        await expect(sessionManager.createChildSession({
          parentSessionId: parent.id, task: 'Invalid child', workspace: 'new-worktree', effort: 'invalid',
        })).rejects.toThrow('Invalid effort');
        expect(allocateAlias).not.toHaveBeenCalled();
        expect(mockHost.executedCommands).toEqual(commandsBefore);
        expect((await repos.sessions.findAll()).map((session) => session.id)).toEqual([parent.id]);
        expect((await contextStore.list()).map((context) => context.sessionId)).toEqual([parent.id]);
      } finally {
        allocateAlias.mockRestore();
      }
    });

    it('uses the launch-time catalog alias to observe a wrapped child', async () => {
      const profile = { id: 'codex', command: 'example-wrapper', args: [] };
      await enableManagedWorktrees(profile);
      const agentId = `dev-workstation:${profile.id}`;
      const catalogAgent = catManager.getFlatLists().agents.find((agent) => agent.id === agentId)!;
      expect(catalogAgent.harness).toBe('example-wrapper');
      await repos.agents.save(catalogAgent);
      const launch = vi.spyOn(TmuxManager.prototype, 'createPersistentSession');
      const capture = vi.spyOn(TmuxManager.prototype, 'capturePaneScreen').mockResolvedValue({
        harness: 'codex', command: 'codex', alternateScreen: false, cursorRow: 0,
        lines: ['› Ask Codex to do anything', '', 'GPT-6.2-Sol medium', '? for shortcuts'],
      });
      try {
        const root = await sessionManager.createSession({ ...input, agentId, useWorktree: false });
        expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({
          observation: { sessionId: root.id, harness: 'example-wrapper' },
        }));
        const child = await sessionManager.createChildSession({
          parentSessionId: root.id, task: 'Wrapped child', workspace: 'same-project', model: 'gpt-6.2-sol', effort: 'medium',
        });
        expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({
          args: ['-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort=medium'],
          observation: { sessionId: child.id, harness: 'codex' },
        }));
        const local = new LocalHostAdapter({ serverId: child.serverId });
        const resolveHost = vi.spyOn(sessionManager, 'getHostAdapter').mockResolvedValue(local);
        try {
          await expect(sessionManager.observeHarnessSelection(child)).resolves.toEqual({
            effectiveModel: 'GPT-6.2-Sol', effectiveEffort: 'medium',
          });
          expect(capture).toHaveBeenCalledWith(local, child.tmuxSessionName, child.id);
          capture.mockClear();
          await expect(sessionManager.observeHarnessSelection({ ...child, isExternal: true })).resolves.toEqual({});
          expect(capture).not.toHaveBeenCalled();
        } finally {
          resolveHost.mockRestore();
        }
      } finally {
        launch.mockRestore();
        capture.mockRestore();
      }
    });

    it('keeps status capture away from a cached SSH adapter after the server record becomes local', async () => {
      const started = await sessionManager.createSession({ ...input, useWorktree: false });
      const serverId = 'previously-remote';
      await repos.servers.save({ id: serverId, name: 'Old remote host', host: 'example.invalid', sshPort: 22, enabled: true });
      const observer = new SessionManager({
        repositories: repos, catalogManager: catManager, contextStore, ptyBroker,
      });
      try {
        const cached = await observer.getHostAdapter(serverId);
        expect(cached).toBeInstanceOf(SSHHostAdapter);
        const execute = vi.spyOn(cached, 'execute').mockRejectedValue(new Error('Unexpected SSH query'));
        await repos.servers.save({ id: serverId, name: 'Local host', host: 'localhost', sshPort: 22, enabled: true });
        expect(await observer.getHostAdapter(serverId)).toBe(cached);
        await expect(observer.observeHarnessSelection({ ...started, serverId })).resolves.toEqual({});
        expect(execute).not.toHaveBeenCalled();
      } finally {
        await observer.dispose();
      }
    });

    it.each(['antigravity', 'opencode', 'shell'])(
      'rejects unsupported %s root override directly without resources', async (harness) => {
        await enableManagedWorktrees();
        const agentId = `dev-workstation:${harness}`;
        await repos.agents.save({ id: agentId, name: harness, harness, command: harness === 'shell' ? 'bash' : harness });
        await expectResourceFreeRejection(agentId, 'Valid.v1:Org/Exact_ID', 'does not support explicit model selection');
      },
    );

    it('rejects an unknown catalog executable with a canonical profile key before resources', async () => {
      await enableManagedWorktrees({ id: 'codex', command: 'example-wrapper', args: [] });
      await expectResourceFreeRejection('dev-workstation:codex', 'Literal.v1:Exact_ID', 'does not support explicit model selection');
    });

    it.each(['claude', 'codex', 'hermes', 'agy'])(
      'permits a literal %s root override in the same creation-capable fixture', async (harness) => {
        await enableManagedWorktrees();
        const agentId = `dev-workstation:${harness}`;
        await repos.agents.save({ id: agentId, name: harness, harness, command: harness });
        const model = 'Valid.v1:Org/Exact_ID';
        const created = await sessionManager.createSession({ ...input, agentId, model });
        expect(created.requestedModel).toBe(model);
        expect(created.managedWorktree).toBe(true);
        expect((await repos.sessions.findById(created.id))?.requestedModel).toBe(model);
        const context = await contextStore.load(created.id);
        expect(context?.requestedModel).toBe(model);
        const expectedArgs = harness === 'claude'
          ? ['--model', model, '--session-id', context?.agentSessionId ?? '']
          : [harness === 'agy' ? '--model' : '-m', model];
        expect(context?.harness.args).toEqual(expectedArgs);
        expect(mockHost.executedCommands.some(({ command }) => command.includes('git worktree add -b'))).toBe(true);
        expect(mockHost.executedCommands.some(({ command }) => command.includes('tmux new-session'))).toBe(true);
      },
    );

    it.each([
      ['hermes', '-m'], ['codex', '-m'], ['claude', '--model'],
    ])('creates catalog-backed %s profiles with literal overrides and unchanged defaults', async (command, flag) => {
      const profile = { id: `${command}-review`, command, args: ['--profile', 'example-profile', '--model=previous-model', '--verbose'] };
      await enableManagedWorktrees(profile);
      const agentId = `dev-workstation:${profile.id}`;
      const catalogAgent = catManager.getFlatLists().agents.find((agent) => agent.id === agentId);
      expect(catalogAgent).toBeDefined();
      await repos.agents.save(catalogAgent!);
      const originalCatalog = JSON.stringify(catManager.getActiveCatalog());
      const model = 'Literal.v1:Org/Model_ID';
      const created = await sessionManager.createSession({ ...input, agentId, model });
      expect(created.agentId).toBe(agentId);
      expect(created.requestedModel).toBe(model);
      expect((await repos.sessions.findById(created.id))?.requestedModel).toBe(model);
      const context = await contextStore.load(created.id);
      expect(context?.harness.command).toBe(command);
      const expectedCreatedArgs = command === 'claude'
        ? ['--profile', 'example-profile', '--verbose', flag, model, '--session-id', created.agentSessionId ?? '']
        : ['--profile', 'example-profile', '--verbose', flag, model];
      expect(context?.harness.args).toEqual(expectedCreatedArgs);
      expect(mockHost.sessions.has(created.tmuxSessionName)).toBe(true);

      const defaultSession = await sessionManager.createSession({ ...input, agentId });
      expect(defaultSession.requestedModel).toBeUndefined();
      const expectedDefaultArgs = command === 'claude'
        ? [...profile.args, '--session-id', defaultSession.agentSessionId ?? '']
        : profile.args;
      expect((await contextStore.load(defaultSession.id))?.harness.args).toEqual(expectedDefaultArgs);
      expect(JSON.stringify(catManager.getActiveCatalog())).toBe(originalCatalog);
    });

    it.each(['claude', 'codex', 'hermes', 'agy', 'antigravity', 'opencode', 'shell'])(
      'preserves omitted/default root creation for %s', async (harness) => {
        await enableManagedWorktrees();
        const agentId = `dev-workstation:${harness}`;
        await repos.agents.save({ id: agentId, name: harness, harness, command: harness === 'shell' ? 'bash' : harness, argsTemplate: ['--fixture-option'] });
        const created = await sessionManager.createSession({ ...input, agentId });
        expect(created.requestedModel).toBeUndefined();
        expect(created.managedWorktree).toBe(true);
        const context = await contextStore.load(created.id);
        expect(context?.requestedModel).toBeUndefined();
        const expectedArgs = harness === 'claude'
          ? ['--session-id', context?.agentSessionId ?? '']
          : ['--fixture-option'];
        expect(context?.harness.args).toEqual(expectedArgs);
      },
    );

    it('preserves the existing extended AGY child model behavior', async () => {
      await enableManagedWorktrees();
      await repos.agents.save({ id: 'dev-workstation:agy', name: 'AGY', harness: 'agy', command: 'agy' });
      const parent = await sessionManager.createSession({ ...input, useWorktree: false });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id, task: 'Existing child behavior', workspace: 'same-project',
        agentId: 'dev-workstation:agy', model: 'Child.v1:Exact_ID',
      });
      expect(child.parentSessionId).toBe(parent.id);
      expect((await contextStore.load(child.id))?.harness.args).toEqual(['--model', 'Child.v1:Exact_ID']);
    });
  });

  it('rejects invalid directly supplied profile identities before starting sessions', () => {
    expect(() => new SessionManager({
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker,
      profile: 'invalid/profile',
    })).toThrow('Invalid profile name');
  });

  it('incorporates the profile into tmux session name when configured', async () => {
    const profiledManager = new SessionManager({
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker,
      profile: ' Project-A ',
      hostAdapterFactory: async () => mockHost,
    });


    const session = await profiledManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Profiled task',
    });

    expect(session.tmuxSessionName).toContain('spawnea-project-a-profiled-task-');
    const launch = mockHost.executedCommands.find(({ command }) =>
      command.includes('SPAWNEA_PROFILE') && command.includes('project-a')
    );
    expect(launch).toBeDefined();
    expect(launch?.command).not.toContain('Project-A');

    const child = await profiledManager.createChildSession({
      parentSessionId: session.id,
      task: 'Profiled child task',
      workspace: 'same-project',
    });
    expect(child.tmuxSessionName).toContain('spawnea-project-a-profiled-child-task-');
  });

  it('persists the root identity before launching its harness', async () => {

    let persistedBeforeTmux = false;
    mockHost.customRules.unshift({
      pattern: 'tmux new-session',
      response: async () => {
        persistedBeforeTmux = (await repos.sessions.findAll()).length === 1;
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });

    await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Authenticate control on startup',
    });

    expect(persistedBeforeTmux).toBe(true);
  });

  it('persists the control creation source when the control path creates a session', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'control-created session',
    }, 'control');

    expect(session.creationSource).toBe('control');
    expect((await repos.sessions.findById(session.id))?.creationSource).toBe('control');
    expect((await contextStore.load(session.id))?.creationSource).toBe('control');
  });

  it('resolves a credential-backed project only for runtime and persists safe locators', async () => {
    const catalogPath = join(tempDir, 'spawnea-secure.yaml');
    const projectReference = 'op://example-vault/secure-server/project-root';
    const targetReference = 'op://example-vault/secure-server/hostname';
    const resolvedProjectPath = '/srv/private/customer-app';
    writeFileSync(catalogPath, `
version: 1
hosts:
  secure:
    name: Secure host
    ssh:
      target: ${targetReference}
    projects:
      app:
        name: Customer app
        path: ${projectReference}
    harnesses:
      shell:
        name: Shell
        command: bash
`);
    catManager = new CatalogManager({ catalogPath });
    expect(catManager.load().errors).toBeNull();

    await repos.servers.save({
      id: 'secure',
      name: 'Secure host',
      host: 'credential-backed',
      sshPort: 22,
      enabled: true,
    });
    await repos.projects.save({
      id: 'secure:app',
      serverId: 'secure',
      name: 'Customer app',
      rootPath: createCatalogProjectPathLocator('secure', 'app'),
    });
    await repos.agents.save({
      id: 'secure:shell',
      name: 'Shell',
      harness: 'shell',
      command: 'bash',
    });

    const resolver = new OnePasswordResolver();
    const allowManualRetry = vi.spyOn(resolver, 'allowManualRetry');
    const release = vi.fn();
    const resolveString = vi.spyOn(resolver, 'resolveString').mockImplementation(async (value, _field, kind) => {
      if (kind === 'project_path' && value === projectReference) {
        const unregister = registerSensitiveValue(resolvedProjectPath);
        return {
          value: resolvedProjectPath,
          sensitive: true,
          release: () => {
            release();
            unregister();
          },
        };
      }
      throw new Error('Unexpected secret field resolution');
    });
    const secureHost = new MockHostAdapter('secure', [resolvedProjectPath]);
    const allowManualAuthenticationRetry = vi.fn();
    Object.assign(secureHost, { allowManualAuthenticationRetry });

    await sessionManager.dispose();
    sessionManager = new SessionManager({
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker,
      hostAdapterFactory: async () => secureHost,
      onePasswordResolver: resolver,
    });

    expect(resolveString).not.toHaveBeenCalled();
    const session = await sessionManager.createSession({
      serverId: 'secure',
      projectId: 'secure:app',
      agentId: 'secure:shell',
      task: 'Credential safe session',
      useWorktree: false,
    });
    expect(allowManualRetry).toHaveBeenCalledWith(targetReference, 'hosts.secure.ssh.target');
    expect(allowManualRetry).toHaveBeenCalledWith(projectReference, 'hosts.secure.projects.app.path');
    expect(allowManualAuthenticationRetry).toHaveBeenCalledTimes(1);
    const context = await contextStore.load(session.id);
    const persisted = await repos.sessions.findById(session.id);
    const serializedPersistence = JSON.stringify({ context, persisted });

    expect(session.worktreePath).toBe(createCatalogProjectPathLocator('secure', 'app'));
    expect(context?.project.path).toBe(session.worktreePath);
    expect(context?.host.ssh).toBeUndefined();
    expect(serializedPersistence).not.toContain('op://');
    expect(serializedPersistence).not.toContain(resolvedProjectPath);
    expect(release).toHaveBeenCalledTimes(1);

    await sessionManager.listFiles(session.id);
    expect(resolveString).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);

    const worktreeLocator = createCatalogWorktreePathLocator('secure', 'app', 'restart-task-abc');
    await repos.sessions.save({
      ...session,
      worktreePath: worktreeLocator,
      managedWorktree: true,
      branch: 'spawnea/restart-task-abc',
      baseBranch: 'main',
    });
    const listFiles = vi.spyOn(secureHost, 'listFiles');
    await sessionManager.dispose();
    sessionManager = new SessionManager({
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker: new PtyBroker(),
      hostAdapterFactory: async () => secureHost,
      onePasswordResolver: resolver,
    });

    await sessionManager.listFiles(session.id);
    expect(listFiles).toHaveBeenLastCalledWith(
      `${resolvedProjectPath}__worktrees/restart-task-abc`
    );

    // Verify that saving topology converts physical paths to safe locators
    secureHost.customRules.push({
      pattern: 'tmux list-windows',
      response: {
        stdout: `0:::1:::c625,260x56,0,0,1:::win-${resolvedProjectPath}__worktrees/restart-task-abc\n`,
        stderr: '',
        exitCode: 0,
      },
    });
    secureHost.customRules.push({
      pattern: 'tmux list-panes',
      response: {
        stdout: `0:::0:::1:::${resolvedProjectPath}__worktrees/restart-task-abc/src:::bash - ${resolvedProjectPath}__worktrees/restart-task-abc/src\n0:::1:::0:::/srv/other/secret:::extra\n`,
        stderr: '',
        exitCode: 0,
      },
    });
    secureHost.customRules.push({
      pattern: 'tmux capture-pane',
      response: { stdout: '', stderr: '', exitCode: 0 },
    });

    const savedTopo = await sessionManager.saveSessionLayout(session.id);
    expect(savedTopo.windows[0].name).not.toContain(resolvedProjectPath);
    expect(savedTopo.windows[0].name).toContain(worktreeLocator);
    expect(savedTopo.windows[0].panes[0].title).not.toContain(resolvedProjectPath);
    expect(savedTopo.windows[0].panes[0].title).toContain(worktreeLocator);
    expect(savedTopo.windows[0].panes[0].cwd).toBe(`${worktreeLocator}/src`);
    expect(savedTopo.windows[0].panes[0].cwd).not.toContain(resolvedProjectPath);
    // Out-of-root pane cwd must fall back to worktreeLocator to prevent path leaks
    expect(savedTopo.windows[0].panes[1].cwd).toBe(worktreeLocator);
    expect(savedTopo.windows[0].panes[1].cwd).not.toContain('/srv/other/secret');

    const persistedAfterSave = await repos.sessions.findById(session.id);
    const contextAfterSave = await contextStore.load(session.id);
    const serializedAfterSave = JSON.stringify({ contextAfterSave, persistedAfterSave });
    expect(serializedAfterSave).not.toContain(resolvedProjectPath);
    expect(serializedAfterSave).not.toContain('/srv/other/secret');
    expect(serializedAfterSave).toContain(`${worktreeLocator}/src`);

    // Verify resurrect resolves the safe locator back to physical path
    await repos.sessions.updateStatus(session.id, 'done');
    secureHost.sessions.clear();
    secureHost.directories.add(`${resolvedProjectPath}__worktrees/restart-task-abc`);
    secureHost.directories.add(`${resolvedProjectPath}__worktrees/restart-task-abc/src`);
    const resurrectCmds: string[] = [];
    secureHost.customRules.push({
      pattern: 'tmux',
      response: (cmd) => {
        resurrectCmds.push(cmd);
        if (cmd.includes('has-session')) return { stdout: '', stderr: 'no session', exitCode: 1 };
        if (cmd.includes('#{window_index}')) return { stdout: '0\n', stderr: '', exitCode: 0 };
        if (cmd.includes('#{pane_id}')) return { stdout: '%0\n', stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });

    const resurrectedSession = await sessionManager.resurrectSession(session.id);
    expect(resurrectedSession.status).toBe('idle');
    expect(resurrectCmds.some((c) => c.includes(`'${resolvedProjectPath}__worktrees/restart-task-abc/src'`))).toBe(true);

    // Verify stop and resurrect lifecycle collision guards
    (sessionManager as any).resurrectingSessionIds.add(session.id);
    await expect(sessionManager.stopSession(session.id)).rejects.toThrow(
      `Session '${session.id}' is currently being resurrected`
    );
    (sessionManager as any).resurrectingSessionIds.delete(session.id);

    (sessionManager as any).stoppingSessionIds.add(session.id);
    await repos.sessions.updateStatus(session.id, 'done');
    await expect(sessionManager.resurrectSession(session.id)).rejects.toThrow(
      `Session '${session.id}' is currently being stopped`
    );
    (sessionManager as any).stoppingSessionIds.delete(session.id);
  });

  it('does not resolve SSH references until an explicit connection test', async () => {
    const catalogPath = join(tempDir, 'spawnea-secure-host.yaml');
    writeFileSync(catalogPath, `
version: 1
hosts:
  secure:
    name: Secure host
    ssh:
      target: op://example-vault/secure-server/hostname
    projects: {}
    harnesses: {}
`);
    catManager = new CatalogManager({ catalogPath });
    expect(catManager.load().errors).toBeNull();
    const resolver = new OnePasswordResolver();
    const resolveString = vi.spyOn(resolver, 'resolveString').mockRejectedValue(
      new SecretResolutionError('authentication_required', 'hosts.secure.ssh.target')
    );

    await sessionManager.dispose();
    sessionManager = new SessionManager({
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker,
      onePasswordResolver: resolver,
    });

    await sessionManager.getHostAdapter('secure');
    expect(resolveString).not.toHaveBeenCalled();
    await repos.servers.delete('dev-workstation');
    await repos.servers.save({
      id: 'secure',
      name: 'Secure host',
      host: 'credential-backed',
      sshPort: 22,
      enabled: true,
    });
    expect(await sessionManager.checkAllHostsHealth()).toEqual({});
    expect(resolveString).not.toHaveBeenCalled();

    const result = await sessionManager.testHost('secure');
    expect(resolveString).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.error).toContain('sign in to the 1Password CLI');
    expect(JSON.stringify(result)).not.toContain('op://');
  });

  it('excludes credential-backed hosts from immediate and periodic automatic health checks', async () => {
    vi.useFakeTimers();
    try {
      const catalogPath = join(tempDir, 'spawnea-secure-monitoring.yaml');
      writeFileSync(catalogPath, `
version: 1
hosts:
  secure:
    name: Secure host
    ssh:
      target: op://example-vault/secure-server/hostname
    projects: {}
    harnesses: {}
`);
      catManager = new CatalogManager({ catalogPath });
      expect(catManager.load().errors).toBeNull();
      const resolver = new OnePasswordResolver();
      const resolveString = vi.spyOn(resolver, 'resolveString').mockRejectedValue(
        new SecretResolutionError('authentication_required', 'hosts.secure.ssh.target')
      );

      await sessionManager.dispose();
      sessionManager = new SessionManager({
        repositories: repos,
        catalogManager: catManager,
        contextStore,
        ptyBroker,
        onePasswordResolver: resolver,
      });

      sessionManager.startHostHealthMonitoring(30_000);
      await vi.advanceTimersByTimeAsync(90_000);

      expect(resolveString).not.toHaveBeenCalled();
      expect(sessionManager.getAllCachedHostHealth()).toEqual({});
    } finally {
      sessionManager.stopHostHealthMonitoring();
      vi.useRealTimers();
    }
  });

  it('renames only the session display title and restores it from context', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Implement authentication flow',
    });

    const renamed = await sessionManager.renameSession(session.id, '  Auth follow-up  ');
    expect(renamed.name).toBe('Auth follow-up');
    expect(renamed.task).toBe(session.task);
    expect(renamed.tmuxSessionName).toBe(session.tmuxSessionName);
    expect(renamed.branch).toBe(session.branch);
    expect(renamed.worktreePath).toBe(session.worktreePath);
    expect(renamed.baseBranch).toBe(session.baseBranch);
    expect(renamed.managedWorktree).toBe(session.managedWorktree);

    const persisted = await repos.sessions.findById(session.id);
    expect(persisted?.name).toBe('Auth follow-up');

    const context = await contextStore.load(session.id);
    expect(context?.sessionName).toBe('Auth follow-up');
    expect(context?.task).toBe(session.task);
    expect(context?.persistentSession.name).toBe(session.tmuxSessionName);

    await repos.sessions.delete(session.id);
    const restored = await sessionManager.restoreSessions();
    expect(restored.find((candidate) => candidate.id === session.id)?.name).toBe('Auth follow-up');
  });

  it.each([
    [undefined, undefined],
    ['Literal.v1:Org/Model_ID', undefined],
    [undefined, 'medium'],
    ['Literal.v1:Org/Model_ID', 'high'],
  ])('restores requested model %j and effort %j from context after restart', async (model, effort) => {
    const created = await sessionManager.createSession({
      serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude', task: 'Restore selection metadata', model, effort,
    });
    expect((await contextStore.load(created.id))?.requestedModel).toBe(model);
    await repos.sessions.delete(created.id);
    expect(await repos.sessions.findById(created.id)).toBeNull();
    await sessionManager.dispose();
    sessionManager = new SessionManager({
      repositories: repos, catalogManager: catManager, contextStore,
      ptyBroker: new PtyBroker(), hostAdapterFactory: async () => mockHost,
    });

    const restored = await sessionManager.restoreSessions();
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ id: created.id, tmuxSessionName: created.tmuxSessionName });
    expect(restored[0].requestedModel).toBe(model);
    expect(restored[0].requestedEffort).toBe(effort);
    expect((await repos.sessions.findById(created.id))?.requestedEffort).toBe(effort);
    expect((await repos.sessions.findById(created.id))?.requestedModel).toBe(model);
    expect((await contextStore.load(created.id))?.requestedModel).toBe(model);
    expect(mockHost.sessions.has(created.tmuxSessionName)).toBe(true);
  });

  it('restores the independent originating issue and retained task links from context', async () => {
    const created = await sessionManager.createSession({
      serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea', agentId: 'dev-workstation:claude',
      task: 'Inspect https://github.com/example/repo/pull/9 and https://github.com/example/my_repo', originIssueUrl: 'https://github.com/example/other/issues/4',
    });
    expect(created.originIssueUrl).toBe('https://github.com/example/other/issues/4');
    expect((await contextStore.load(created.id))?.retainedLinks).toEqual([{ url: 'https://github.com/example/repo/pull/9', kind: 'pull', source: 'task' }, { url: 'https://github.com/example/my_repo', kind: 'repository', source: 'task' }]);
    const child = await sessionManager.createChildSession({ parentSessionId: created.id, task: 'Child', workspace: 'same-project' });
    expect(child.originIssueUrl).toBeUndefined();
    await repos.sessions.delete(created.id);
    await sessionManager.restoreSessions();
    expect((await repos.sessions.findById(created.id))?.originIssueUrl).toBe('https://github.com/example/other/issues/4');
    expect(await repos.github?.links(created.id)).toEqual(expect.arrayContaining([expect.objectContaining({ url: 'https://github.com/example/repo/pull/9', kind: 'pull', source: 'task' }), expect.objectContaining({ url: 'https://github.com/example/my_repo', kind: 'repository', source: 'task' })]));
  });

  it('rejects a repository as an originating issue', async () => {
    await expect(sessionManager.createSession({ serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea', agentId: 'dev-workstation:claude', task: 'Task', originIssueUrl: 'https://github.com/example/repo' })).rejects.toThrow('Origin must be a complete GitHub issue URL');
  });

  it.each([
    { missingRow: false, emptyLinks: false },
    { missingRow: false, emptyLinks: true },
    { missingRow: true, emptyLinks: false },
    { missingRow: true, emptyLinks: true },
  ])('extracts task references from legacy contexts ($missingRow missing row, $emptyLinks empty links)', async ({ missingRow, emptyLinks }) => {
    const created = await sessionManager.createSession({
      serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea', agentId: 'dev-workstation:claude',
      task: 'Inspect https://github.com/Example/Repo/pull/9 and https://github.com/example/my_repo',
      originIssueUrl: 'https://github.com/example/other/issues/4',
    });
    dbConn.sqlite.prepare('DELETE FROM session_links WHERE session_id = ?').run(created.id);
    await contextStore.update(created.id, (context) => ({ ...context, retainedLinks: emptyLinks ? [] : undefined }));
    if (missingRow) await repos.sessions.delete(created.id);

    const expected = [
      { url: 'https://github.com/example/repo/pull/9', kind: 'pull', source: 'task' },
      { url: 'https://github.com/example/my_repo', kind: 'repository', source: 'task' },
    ];
    await sessionManager.restoreSessions();
    expect((await repos.github!.links(created.id)).map(({ url, kind, source }) => ({ url, kind, source }))).toEqual(expected);
    expect((await contextStore.load(created.id))?.retainedLinks).toEqual(expected);
    expect((await repos.sessions.findById(created.id))?.originIssueUrl).toBe(created.originIssueUrl);
    expect((await contextStore.load(created.id))?.originIssueUrl).toBe(created.originIssueUrl);
    await sessionManager.restoreSessions();
    expect((await repos.github!.links(created.id)).map(({ url, kind, source }) => ({ url, kind, source }))).toEqual(expected);
    expect((await contextStore.load(created.id))?.retainedLinks).toEqual(expected);
  });

  it('restores task references alongside retained prompt and output provenance', async () => {
    const created = await sessionManager.createSession({
      serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea', agentId: 'dev-workstation:claude',
      task: 'Inspect https://github.com/example/repo/pull/9',
    });
    const retained = [
      { url: 'https://github.com/example/repo/pull/9', kind: 'pull' as const, source: 'output' as const },
      { url: 'https://github.com/example/other/issues/2', kind: 'issue' as const, source: 'prompt' as const },
    ];
    dbConn.sqlite.prepare('DELETE FROM session_links WHERE session_id = ?').run(created.id);
    await contextStore.update(created.id, (context) => ({ ...context, retainedLinks: retained }));

    await sessionManager.restoreSessions();
    const actual = (await repos.github!.links(created.id)).map(({ url, kind, source }) => ({ url, kind, source }));
    expect(actual).toHaveLength(3);
    expect(actual).toEqual(expect.arrayContaining([...retained, { url: 'https://github.com/example/repo/pull/9', kind: 'pull', source: 'task' }]));
    const saved = (await contextStore.load(created.id))?.retainedLinks;
    expect(saved).toHaveLength(actual.length);
    expect(saved).toEqual(expect.arrayContaining(actual));
  });

  it('restores a bounded snapshot after more references than the retention budget', async () => {
    const created = await sessionManager.createSession({ serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea', agentId: 'dev-workstation:claude', task: 'Restore references' });
    await contextStore.retainLinks(created.id, Array.from({ length: 3000 }, (_, index) => ({ url: `https://github.com/example/repo/issues/${index + 1}`, kind: 'issue' as const, source: 'output' as const })));
    expect((await contextStore.load(created.id))?.retainedLinks).toHaveLength(128);
    await repos.sessions.delete(created.id);
    await sessionManager.restoreSessions();
    expect(await repos.github?.links(created.id)).toHaveLength(128);
    expect((await contextStore.load(created.id))?.retainedLinks).toHaveLength(128);
  });

  it('rejects blank and oversized session titles without changing persistence', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Keep this title',
    });

    await expect(sessionManager.renameSession(session.id, '   ')).rejects.toThrow('cannot be empty');
    await expect(sessionManager.renameSession(session.id, 'x'.repeat(121))).rejects.toThrow(
      '120 characters or fewer'
    );
    expect((await repos.sessions.findById(session.id))?.name).toBe('Keep this title');
    expect((await contextStore.load(session.id))?.sessionName).toBe('Keep this title');
  });

  it('creates an isolated session in its verified managed worktree', async () => {
    await enableManagedWorktrees();

    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Isolated feature',
      baseBranch: 'main',
    });

    expect(session.managedWorktree).toBe(true);
    expect(session.baseBranch).toBe('main');
    expect(session.baseCommit).toBe('0123456789abcdef0123456789abcdef01234567');
    expect(session.branch).toMatch(/^spawnea\/task-/);
    expect(session.branch).not.toContain('isolated-feature');
    expect(session.worktreePath).toMatch(/spawnea__worktrees\/task-/);

    const tmuxCreate = mockHost.executedCommands.find(({ command }) => command.includes('tmux new-session'));
    expect(tmuxCreate?.command).toContain(`-c '${session.worktreePath}'`);

    const context = await contextStore.load(session.id);
    expect(context?.project.path).toBe(session.worktreePath);
    expect(context?.worktree).toEqual({
      managed: true,
      path: session.worktreePath,
      branch: session.branch,
      baseBranch: 'main',
      baseCommit: '0123456789abcdef0123456789abcdef01234567',
    });
  });

  it('respects useWorktree: false to run on project root even if worktree is enabled in catalog', async () => {
    await enableManagedWorktrees();

    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Direct root task',
      useWorktree: false,
    });

    expect(session.managedWorktree).toBe(false);
    expect(session.worktreePath).toBe('/workspace/spawnea');
  });

  it('respects useWorktree: true to create an isolated worktree', async () => {
    await enableManagedWorktrees();

    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Explicit worktree task',
      useWorktree: true,
      baseBranch: 'main',
    });

    expect(session.managedWorktree).toBe(true);
    expect(session.worktreePath).toMatch(/spawnea__worktrees\/task-/);
    expect(session.branch).not.toContain('explicit-worktree-task');
  });

  it('adopts an existing worktree with autodetected branch and managedWorktree: false', async () => {
    mockHost.directories.add('/workspace/spawnea/.worktrees/custom-wt');
    mockHost.customRules.unshift(
      {
        pattern: 'git rev-parse --show-toplevel',
        response: (cmd, opts) => {
          if (opts?.cwd?.includes('custom-wt')) {
            return { stdout: '/workspace/spawnea/.worktrees/custom-wt\n', stderr: '', exitCode: 0 };
          }
          return { stdout: '/workspace/spawnea\n', stderr: '', exitCode: 0 };
        },
      },
      {
        pattern: 'git branch --show-current',
        response: (cmd, opts) => {
          if (opts?.cwd?.includes('custom-wt')) {
            return { stdout: 'feat/pre-existing\n', stderr: '', exitCode: 0 };
          }
          return { stdout: 'main\n', stderr: '', exitCode: 0 };
        },
      }
    );

    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Adopted worktree task',
      worktreePath: '/workspace/spawnea/.worktrees/custom-wt',
    });

    expect(session.managedWorktree).toBe(false);
    expect(session.worktreePath).toBe('/workspace/spawnea/.worktrees/custom-wt');
    expect(session.branch).toBe('feat/pre-existing');

    const context = await contextStore.load(session.id);
    expect(context?.project.path).toBe('/workspace/spawnea/.worktrees/custom-wt');
    expect(context?.worktree).toEqual({
      managed: false,
      path: '/workspace/spawnea/.worktrees/custom-wt',
      branch: 'feat/pre-existing',
      baseBranch: 'feat/pre-existing',
      baseCommit: undefined,
    });
  });

  it('rejects adoption if the worktree belongs to a different repository', async () => {
    mockHost.directories.add('/workspace/foreign-repo/wt');
    mockHost.customRules.unshift(
      {
        pattern: 'git rev-parse --show-toplevel',
        response: (cmd, opts) => {
          if (opts?.cwd?.includes('foreign-repo')) {
            return { stdout: '/workspace/foreign-repo/wt\n', stderr: '', exitCode: 0 };
          }
          return { stdout: '/workspace/spawnea\n', stderr: '', exitCode: 0 };
        },
      },
      {
        pattern: 'git rev-parse --git-common-dir',
        response: (cmd, opts) => {
          if (opts?.cwd?.includes('foreign-repo')) {
            return { stdout: '/workspace/foreign-repo/.git\n', stderr: '', exitCode: 0 };
          }
          return { stdout: '/workspace/spawnea/.git\n', stderr: '', exitCode: 0 };
        },
      }
    );

    await expect(
      sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Foreign worktree task',
        worktreePath: '/workspace/foreign-repo/wt',
      })
    ).rejects.toThrow(/does not belong to project repository/);
  });

  it('rejects adoption if the candidate path is not a valid git worktree', async () => {
    mockHost.directories.add('/workspace/not-git');
    mockHost.customRules.unshift({
      pattern: 'git rev-parse --show-toplevel',
      response: (cmd, opts) => {
        if (opts?.cwd?.includes('not-git')) {
          return { stdout: '', stderr: 'fatal: not a git repository', exitCode: 128 };
        }
        return { stdout: '/workspace/spawnea\n', stderr: '', exitCode: 0 };
      },
    });

    await expect(
      sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Not a git worktree',
        worktreePath: '/workspace/not-git',
      })
    ).rejects.toThrow(/is not a valid Git worktree or repository/);
  });

  it('rejects worktree adoption for credential-backed projects', async () => {
    const catalogPath = join(tempDir, 'spawnea-secure-adopt.yaml');
    writeFileSync(catalogPath, `
version: 1
hosts:
  secure-host:
    name: Secure Host
    projects:
      cred-proj:
        name: Credential Project
        path: op://vault/item/path
        enabled: true
    harnesses:
      claude:
        name: Claude Code
        command: claude
`);
    catManager = new CatalogManager({ catalogPath });
    expect(catManager.load().errors).toBeNull();
    sessionManager = new SessionManager({
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker,
      hostAdapterFactory: async () => mockHost,
      onePasswordResolver: new OnePasswordResolver(),
    });

    await expect(
      sessionManager.createSession({
        serverId: 'secure-host',
        projectId: 'secure-host:cred-proj',
        agentId: 'secure-host:claude',
        task: 'Adopt in credential-backed project',
        worktreePath: '/workspace/custom-wt',
      })
    ).rejects.toThrow('Existing worktree adoption is not supported for credential-backed projects.');
  });

  it('resolves catalog worktree path locator using project worktrees_dir when configured', async () => {
    const catalogPath = join(tempDir, 'spawnea-custom-loc.yaml');
    const projectReference = 'op://vault/item/proj-path';
    const resolvedPath = '/srv/secure/repo';
    writeFileSync(catalogPath, `
version: 1
hosts:
  secure-host:
    name: Secure Host
    projects:
      app:
        name: App
        path: ${projectReference}
        worktrees_dir: .custom-wt-dir
        enabled: true
    harnesses:
      claude:
        name: Claude Code
        command: claude
`);
    catManager = new CatalogManager({ catalogPath });
    expect(catManager.load().errors).toBeNull();
    const resolver = new OnePasswordResolver();
    vi.spyOn(resolver, 'resolveString').mockResolvedValue({
      value: resolvedPath,
      sensitive: true,
      release: () => undefined,
    });

    sessionManager = new SessionManager({
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker,
      hostAdapterFactory: async () => mockHost,
      onePasswordResolver: resolver,
    });

    const locator = createCatalogWorktreePathLocator('secure-host', 'app', 'task-leaf-123');
    const resolved = await (sessionManager as any).resolveCatalogPathLocator(locator);
    expect(resolved.value).toBe('/srv/secure/repo/.custom-wt-dir/task-leaf-123');
  });

  it('resolves canonical git-common-dir paths using realpath to resist symlinks', async () => {
    mockHost.directories.add('/workspace/spawnea/.worktrees/symlink-wt');
    mockHost.customRules.unshift(
      {
        pattern: 'git rev-parse --show-toplevel',
        response: { stdout: '/workspace/spawnea/.worktrees/symlink-wt\n', stderr: '', exitCode: 0 },
      },
      {
        pattern: 'git rev-parse --git-common-dir',
        response: (cmd, opts) => {
          if (opts?.cwd?.includes('symlink-wt')) {
            return { stdout: '/symlink/to/spawnea/.git\n', stderr: '', exitCode: 0 };
          }
          return { stdout: '/workspace/spawnea/.git\n', stderr: '', exitCode: 0 };
        },
      },
      {
        pattern: 'realpath --',
        response: (cmd) => {
          if (cmd.includes('/symlink/to/spawnea/.git')) {
            return { stdout: '/canonical/spawnea/.git\n', stderr: '', exitCode: 0 };
          }
          if (cmd.includes('/workspace/spawnea/.git')) {
            return { stdout: '/canonical/spawnea/.git\n', stderr: '', exitCode: 0 };
          }
          return { stdout: '/other\n', stderr: '', exitCode: 0 };
        },
      },
      {
        pattern: 'git branch --show-current',
        response: { stdout: 'feat/symlink-branch\n', stderr: '', exitCode: 0 },
      }
    );

    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Symlinked worktree adoption',
      worktreePath: '/workspace/spawnea/.worktrees/symlink-wt',
    });

    expect(session.managedWorktree).toBe(false);
    expect(session.branch).toBe('feat/symlink-branch');
  });

  it('creates managed worktree using worktrees_dir configured in catalog', async () => {
    const customCatalog: OperationalCatalog = {
      version: 1,
      hosts: {
        'dev-workstation': {
          id: 'dev-workstation',
          name: 'Remote Dev',
          enabled: true,
          projects: {
            spawnea: {
              id: 'spawnea',
              name: 'Spawnea',
              path: '/workspace/spawnea',
              enabled: true,
              worktree: {
                enabled: true,
                copy_files: [],
                worktrees_dir: '.my-worktrees',
              },
            },
          },
          harnesses: {
            claude: {
              id: 'claude',
              name: 'Claude Code',
              command: 'claude',
              args: [],
              enabled: true,
            },
          },
        },
      },
    };
    await enableManagedWorktrees();
    (sessionManager as any).catalogManager.getState = vi.fn().mockReturnValue({ catalog: customCatalog, errors: null, filePath: '' });
    mockHost.customRules.unshift({
      pattern: 'git branch --show-current',
      response: (_command, options) => {
        const cwd = options?.cwd || '';
        const leaf = cwd.split('/').pop() || '';
        return {
          stdout: cwd.includes('.my-worktrees/') ? `spawnea/${leaf}\n` : 'main\n',
          stderr: '',
          exitCode: 0,
        };
      },
    });

    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Custom worktrees_dir task',
      baseBranch: 'main',
    });

    expect(session.managedWorktree).toBe(true);
    expect(session.worktreePath).toMatch(/\/workspace\/spawnea\/\.my-worktrees\/task-/);
  });

  it('discovers existing project worktrees via discoverProjectWorktrees', async () => {
    mockHost.customRules.unshift({
      pattern: 'git worktree list --porcelain',
      response: {
        stdout: [
          'worktree /workspace/spawnea',
          'HEAD 1111111111111111111111111111111111111111',
          'branch refs/heads/main',
          '',
          'worktree /workspace/spawnea/.worktrees/wt-one',
          'HEAD 2222222222222222222222222222222222222222',
          'branch refs/heads/feature-1',
          '',
          'worktree /workspace/spawnea/.worktrees/wt-two',
          'HEAD 3333333333333333333333333333333333333333',
          'branch refs/heads/feature-2',
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      },
    });

    const worktrees = await sessionManager.discoverProjectWorktrees(
      'dev-workstation',
      '/workspace/spawnea'
    );

    expect(worktrees).toEqual([
      { path: '/workspace/spawnea/.worktrees/wt-one', branch: 'feature-1' },
      { path: '/workspace/spawnea/.worktrees/wt-two', branch: 'feature-2' },
    ]);
  });

  it('honors an explicit control root base branch without changing UI precedence', async () => {
    await repos.projects.save({
      id: 'dev-workstation:spawnea',
      serverId: 'dev-workstation',
      name: 'Spawnea',
      rootPath: '/workspace/spawnea',
    });
    await enableManagedWorktrees();
    mockHost.customRules.unshift({
      pattern: "git show-ref --verify --quiet 'refs/heads/release'",
      response: { stdout: '', stderr: '', exitCode: 0 },
    });

    const controlSession = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'control release task',
      baseBranch: 'release',
    }, 'control');
    const uiSession = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'UI release task',
      baseBranch: 'release',
    });

    expect(controlSession.baseBranch).toBe('release');
    expect(uiSession.baseBranch).toBe('main');
  });

  it('keeps five isolated sessions active on distinct branches and worktrees', async () => {
    await enableManagedWorktrees();

    const sessions = [];
    for (let index = 0; index < 5; index += 1) {
      sessions.push(await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: `Parallel feature ${index}`,
        baseBranch: 'main',
      }));
    }

    expect(new Set(sessions.map((session) => session.worktreePath))).toHaveLength(5);
    expect(new Set(sessions.map((session) => session.branch))).toHaveLength(5);
    expect(new Set(sessions.map((session) => session.tmuxSessionName))).toHaveLength(5);
    expect(sessions.every((session) => mockHost.sessions.has(session.tmuxSessionName))).toBe(true);
    expect(sessions.every((session) => session.managedWorktree)).toBe(true);
  });

  it('restores the same live managed worktree after an application restart', async () => {
    await enableManagedWorktrees();
    const created = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Persistent isolated feature',
      baseBranch: 'main',
    });

    await sessionManager.dispose();
    sessionManager = new SessionManager({
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker: new PtyBroker(),
      hostAdapterFactory: async () => mockHost,
    });
    const restored = await sessionManager.restoreSessions();

    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      id: created.id,
      worktreePath: created.worktreePath,
      branch: created.branch,
      baseBranch: 'main',
      managedWorktree: true,
      status: 'disconnected',
    });
    expect(mockHost.sessions.has(created.tmuxSessionName)).toBe(true);
  });

  it('does not start tmux when the generated branch collides', async () => {
    await enableManagedWorktrees();
    mockHost.customRules.unshift({
      pattern: /git show-ref --verify --quiet 'refs\/heads\/spawnea\//,
      response: { stdout: '', stderr: '', exitCode: 0 },
    });

    await expect(sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Colliding isolated feature',
      baseBranch: 'main',
    })).rejects.toThrow(/already exists/);

    expect(mockHost.executedCommands.some(({ command }) => command.includes('tmux new-session'))).toBe(false);
    expect(await repos.sessions.findAll()).toEqual([]);
  });

  it('attempts normal worktree cleanup and preserves the branch when startup fails', async () => {
    await enableManagedWorktrees();
    mockHost.customRules.unshift({
      pattern: 'which tmux',
      response: { stdout: '', stderr: 'tmux unavailable', exitCode: 1 },
    });

    await expect(sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Failed isolated feature',
      baseBranch: 'main',
    })).rejects.toThrow(/tmux is not installed/);

    expect(mockHost.executedCommands.some(({ command }) => command.includes('git worktree remove --'))).toBe(true);
    expect(mockHost.executedCommands.some(({ command }) => /git branch .*-d/.test(command))).toBe(false);
    expect(await repos.sessions.findAll()).toEqual([]);
    expect(await contextStore.list()).toEqual([]);
    expect(dbConn.sqlite.prepare('SELECT count FROM dashboard_closed_sessions').get()).toEqual({ count: 0 });
  });

  it('does not count a creation rollback after the session row was saved', async () => {
    const save = vi.spyOn(repos.sessions, 'save');
    mockHost.customRules.unshift({ pattern: 'tmux new-session', response: { stdout: '', stderr: 'fixture failure', exitCode: 1 } });
    await expect(sessionManager.createSession({ serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea', agentId: 'dev-workstation:claude', task: 'Example' })).rejects.toThrow();
    expect(save).toHaveBeenCalled();
    expect(await repos.sessions.findAll()).toEqual([]);
    expect(dbConn.sqlite.prepare('SELECT count FROM dashboard_closed_sessions').get()).toEqual({ count: 0 });
  });

  it('fails truthfully if project folder preparation fails (FG-2.2.5)', async () => {
    mockHost.customRules.push({
      pattern: 'test -d',
      response: { stdout: '', stderr: '', exitCode: 1 },
    });
    mockHost.customRules.push({
      pattern: 'mkdir -p',
      response: { stdout: '', stderr: 'Permission denied', exitCode: 1 },
    });

    await expect(
      sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Failing Task',
      })
    ).rejects.toThrow(/Permission denied/);

    // Verify no session was saved to DB
    const allSessions = await repos.sessions.findAll();
    expect(allSessions.length).toBe(0);
  });

  it('queues concurrent duplicate session launches (FG-2.2.10)', async () => {
    let releaseFirstTmuxCheck!: () => void;
    let firstTmuxCheckReached!: () => void;
    const firstTmuxCheck = new Promise<void>((resolve) => { firstTmuxCheckReached = resolve; });
    const release = new Promise<void>((resolve) => { releaseFirstTmuxCheck = resolve; });
    let tmuxCheckCount = 0;
    mockHost.customRules.push({
      pattern: 'which tmux',
      response: async () => {
        tmuxCheckCount += 1;
        if (tmuxCheckCount === 1) {
          firstTmuxCheckReached();
          await release;
        }
        return { stdout: '/usr/bin/tmux', stderr: '', exitCode: 0 };
      },
    });

    const p1 = sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Duplicate Task',
    });
    await firstTmuxCheck;

    const p2 = sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Duplicate Task',
    });

    await Promise.resolve();
    expect(tmuxCheckCount).toBe(1);
    releaseFirstTmuxCheck();
    const sessions = await Promise.all([p1, p2]);
    expect(sessions).toHaveLength(2);
    expect(new Set(sessions.map((session) => session.id)).size).toBe(2);
  });

  it('detaches from session without stopping persistent execution (FG-2.3.1, FG-2.3.3)', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Detachable Task',
    });

    const mockWebContents = { send: () => {}, on: () => {}, removeListener: () => {} } as any;
    const { ptyChannelId } = await sessionManager.attachSession(session.id, mockWebContents);
    expect(ptyChannelId).toBe(`pty-${session.id}`);

    // Verify session is active
    let dbSession = await repos.sessions.findById(session.id);
    expect(dbSession?.status).toBe('working');

    // Detach from session
    await sessionManager.detachSession(session.id);

    // Verify status transitioned to disconnected in DB and contextStore
    dbSession = await repos.sessions.findById(session.id);
    expect(dbSession?.status).toBe('disconnected');

    const ctx = await contextStore.load(session.id);
    expect(ctx?.status).toBe('disconnected');

    // Verify persistent tmux session STILL exists on host
    expect(mockHost.sessions.has(session.tmuxSessionName)).toBe(true);

    // Verify operator can re-attach cleanly
    const reattached = await sessionManager.attachSession(session.id, mockWebContents);
    expect(reattached.ptyChannelId).toBe(`pty-${session.id}`);

    dbSession = await repos.sessions.findById(session.id);
    expect(dbSession?.status).toBe('idle');
  });

  it('restores remembered sessions and preserves session identity across close and reopen (FG-2.3.2, FG-2.4.1)', async () => {
    const s1 = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Task 1 — Build feature',
    });
    const s2 = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Task 2 — Refactor core',
    });

    // Simulate application close (dispose)
    await sessionManager.dispose();

    // Verify tmux sessions on host were NOT killed during dispose
    expect(mockHost.sessions.has(s1.tmuxSessionName)).toBe(true);
    expect(mockHost.sessions.has(s2.tmuxSessionName)).toBe(true);

    // Verify context files exist on disk
    const listFiles = await contextStore.list();
    expect(listFiles.length).toBe(2);

    // Simulate application restart: create a new SessionManager instance
    const newSessionManager = new SessionManager({
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker: new PtyBroker(),
      hostAdapterFactory: async (_serverId) => mockHost,
    });

    const restoredSessions = await newSessionManager.restoreSessions();
    expect(restoredSessions.length).toBe(2);

    // Verify identities preserved
    const restored1 = restoredSessions.find((s) => s.id === s1.id);
    const restored2 = restoredSessions.find((s) => s.id === s2.id);

    expect(restored1).toBeDefined();
    expect(restored1?.task).toBe('Task 1 — Build feature');
    expect(restored1?.tmuxSessionName).toBe(s1.tmuxSessionName);
    expect(restored1?.status).toBe('disconnected');

    expect(restored2).toBeDefined();
    expect(restored2?.task).toBe('Task 2 — Refactor core');
    expect(restored2?.tmuxSessionName).toBe(s2.tmuxSessionName);
    expect(restored2?.status).toBe('disconnected');

    // Verify no duplicate records in database
    const allDbSessions = await repos.sessions.findAll();
    expect(allDbSessions.length).toBe(2);

    await newSessionManager.dispose();
  });

  it('distinguishes explicit stop from detach by verifying termination before marking done (FG-2.7.1, FG-2.7.3, FG-2.7.4)', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Stoppable Task',
    });

    expect(mockHost.sessions.has(session.tmuxSessionName)).toBe(true);

    // Explicitly stop session
    await sessionManager.stopSession(session.id);

    // Verify tmux session was killed and verified dead on host
    expect(mockHost.sessions.has(session.tmuxSessionName)).toBe(false);

    // Verify status is done in DB and contextStore
    const dbSession = await repos.sessions.findById(session.id);
    expect(dbSession?.status).toBe('done');

    const ctx = await contextStore.load(session.id);
    expect(ctx?.status).toBe('done');
  });

  it('fails truthfully and preserves non-ended state when termination verification fails (FG-2.7.3)', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Unstoppable Task',
    });

    // Simulate failure to kill session (e.g. host rule prevents killing session)
    mockHost.customRules.push({
      pattern: 'tmux kill-session',
      response: {
        stdout: '',
        stderr: 'failed to kill session: permission denied',
        exitCode: 1,
      },
    });

    // Attempt stop -> should throw verification failure
    await expect(sessionManager.stopSession(session.id)).rejects.toThrow(
      /Failed to verify termination/
    );

    // Verify session was NOT falsely marked done
    const dbSession = await repos.sessions.findById(session.id);
    expect(dbSession?.status).toBe('working');

    const ctx = await contextStore.load(session.id);
    expect(ctx?.status).toBe('working');
  });

  it('ensures stopping an owned session leaves unrelated external tmux sessions untouched (FG-2.4.5, FG-2.7.3)', async () => {
    // Register an external unowned session on the host
    const externalSessionName = 'unrelated-tmux-session';
    mockHost.sessions.add(externalSessionName);

    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Owned Task',
    });

    expect(mockHost.sessions.has(session.tmuxSessionName)).toBe(true);
    expect(mockHost.sessions.has(externalSessionName)).toBe(true);

    // Stop owned session
    await sessionManager.stopSession(session.id);

    // Verify owned session is gone, but external session remains untouched
    expect(mockHost.sessions.has(session.tmuxSessionName)).toBe(false);
    expect(mockHost.sessions.has(externalSessionName)).toBe(true);
  });

  it('reconciles active sessions with remote reality and marks missing sessions as done (FG-2.4.2, FG-2.6.2)', async () => {
    const s1 = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Task 1 — Still Running',
    });
    const s2 = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Task 2 — Terminated Remotely',
    });

    // Simulate s2 terminating externally on the host (e.g. agent exited)
    mockHost.sessions.delete(s2.tmuxSessionName);

    // Reconcile sessions against remote host
    const reconciled = await sessionManager.reconcileSessions();
    expect(reconciled.length).toBe(2);

    const rec1 = reconciled.find((s) => s.id === s1.id);
    const rec2 = reconciled.find((s) => s.id === s2.id);

    expect(rec1?.status).toBe('disconnected');
    expect(rec2?.status).toBe('done');

    // Verify context files reflect the reconciled state
    const ctx1 = await contextStore.load(s1.id);
    const ctx2 = await contextStore.load(s2.id);
    expect(ctx1?.status).toBe('disconnected');
    expect(ctx2?.status).toBe('done');
  });

  it('preserves disconnected session state when host is temporarily unreachable (FG-2.4.3, FG-2.6.1)', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Task on unreachable host',
    });

    // Simulate host becoming unreachable / network failure
    mockHost.shouldFailConnection = true;
    mockHost.connectionErrorMessage = 'ssh: connect to host example-host port 22: Connection timed out';

    // Reconcile session
    const reconciled = await sessionManager.reconcileSessions();
    const recSession = reconciled.find((s) => s.id === session.id);

    // CRITICAL: Unreachable host MUST NOT mark the session as done or delete it! (FG-2.4.3)
    expect(recSession?.status).toBe('disconnected');
    const dbSession = await repos.sessions.findById(session.id);
    expect(dbSession?.status).toBe('disconnected');
    const ctx = await contextStore.load(session.id);
    expect(ctx?.status).toBe('disconnected');
  });

  it('reconnects to the exact same persistent tmux session without spawning replacement harnesses (FG-2.5.3)', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Continuous Work Session',
    });

    // Detach
    await sessionManager.detachSession(session.id);
    expect((await repos.sessions.findById(session.id))?.status).toBe('disconnected');

    // Track command execution on mockHost
    const initialSessionCount = mockHost.sessions.size;

    // Reconnect / Attach
    const mockWebContents = { send: () => {}, on: () => {}, removeListener: () => {} } as any;
    const { ptyChannelId } = await sessionManager.attachSession(session.id, mockWebContents);
    expect(ptyChannelId).toBe(`pty-${session.id}`);

    // Verify session status transitioned to idle
    expect((await repos.sessions.findById(session.id))?.status).toBe('idle');

    // Verify no second tmux session or duplicate record was created
    expect(mockHost.sessions.size).toBe(initialSessionCount);
    const allDb = await repos.sessions.findAll();
    expect(allDb.length).toBe(1);
  });

  it('leaves unrelated external tmux sessions unchanged (FG-2.4.5)', async () => {
    // Add external unrelated session on host
    mockHost.sessions.add('user-personal-tmux-session');

    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Spawnea Owned Session',
    });

    await sessionManager.reconcileSessions();

    // Verify external session was not adopted into database
    const allSessions = await repos.sessions.findAll();
    expect(allSessions.length).toBe(1);
    expect(allSessions[0].id).toBe(session.id);

    // Verify external session on host still exists untouched
    expect(mockHost.sessions.has('user-personal-tmux-session')).toBe(true);
  });

  it('deletes an active or concluded session record completely (FG-2.6.5, FG-2.7.4)', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Deletable Task',
    });

    expect(mockHost.sessions.has(session.tmuxSessionName)).toBe(true);

    const deleted = await sessionManager.deleteSession(session.id);
    expect(deleted).toBe(true);

    // Verify tmux session killed
    expect(mockHost.sessions.has(session.tmuxSessionName)).toBe(false);

    // Verify DB record deleted
    const dbSession = await repos.sessions.findById(session.id);
    expect(dbSession).toBeNull();
    expect(dbConn.sqlite.prepare('SELECT count FROM dashboard_closed_sessions').get()).toEqual({ count: 1 });
    await sessionManager.deleteSession(session.id);
    expect(dbConn.sqlite.prepare('SELECT count FROM dashboard_closed_sessions').get()).toEqual({ count: 1 });

    // Verify context file removed from disk
    const ctx = await contextStore.load(session.id);
    expect(ctx).toBeNull();
  });

  it('forgets local session metadata without stopping an unreachable remote tmux session', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Remote session to forget',
    });
    const kill = vi.spyOn(mockHost, 'execute');

    expect(await sessionManager.forgetSessionLocally(session.id)).toBe(true);
    expect(await repos.sessions.findById(session.id)).toBeNull();
    expect(await contextStore.load(session.id)).toBeNull();
    expect(mockHost.sessions.has(session.tmuxSessionName)).toBe(true);
    expect(kill).not.toHaveBeenCalled();
    expect(dbConn.sqlite.prepare('SELECT count FROM dashboard_closed_sessions').get()).toEqual({ count: 0 });
  });

  it('refuses to forget a child that shares a managed worktree with its parent', async () => {
    await enableManagedWorktrees();
    const parent = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Managed parent',
      useWorktree: true,
    });
    const child = await sessionManager.createChildSession({
      parentSessionId: parent.id,
      task: 'Shared child',
      workspace: 'same-project',
    });
    expect(child.worktreePath).toBe(parent.worktreePath);

    await expect(sessionManager.forgetSessionLocally(child.id)).rejects.toThrow('shares a worktree');
    expect(await repos.sessions.findById(child.id)).not.toBeNull();
    expect(await contextStore.load(child.id)).not.toBeNull();
    expect(mockHost.sessions.has(child.tmuxSessionName)).toBe(true);
  });

  it('restores the context if forgetting the local database record fails', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Local failure recovery',
    });
    const originalContext = await contextStore.load(session.id);
    vi.spyOn(repos.sessions, 'delete').mockRejectedValueOnce(new Error('SQLite unavailable'));

    await expect(sessionManager.forgetSessionLocally(session.id)).rejects.toThrow('SQLite unavailable');
    expect(await repos.sessions.findById(session.id)).not.toBeNull();
    expect(await contextStore.load(session.id)).toEqual(originalContext);
    expect(mockHost.sessions.has(session.tmuxSessionName)).toBe(true);
  });

  it('reports the database failure if context restoration also fails', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Double local failure',
    });
    vi.spyOn(repos.sessions, 'delete').mockRejectedValueOnce(new Error('SQLite unavailable'));
    vi.spyOn(contextStore, 'restoreDeleted').mockRejectedValueOnce(new Error('Context storage unavailable'));

    await expect(sessionManager.forgetSessionLocally(session.id)).rejects.toThrow('SQLite unavailable');
    expect(await repos.sessions.findById(session.id)).not.toBeNull();
  });

  it('returns false and logs when database deletion returns false and context restoration fails', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'False deletion with restore failure',
    });
    vi.spyOn(repos.sessions, 'delete').mockResolvedValueOnce(false);
    const restoreError = new Error('Context restore error');
    vi.spyOn(contextStore, 'restoreDeleted').mockRejectedValueOnce(restoreError);
    const logError = vi.spyOn(logger, 'error');

    await expect(sessionManager.forgetSessionLocally(session.id)).resolves.toBe(false);
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      'Failed to restore session context after local deletion failed',
      restoreError,
      { sessionId: session.id },
    );
  });

  it('probes host system telemetry and caches result in memory for subsequent tabs/sessions', async () => {
    mockHost.customRules.push({
      pattern: '===UNAME===',
      response: {
        stdout: `
===UNAME===
Linux 6.1.0-rpi4 aarch64
===OS===
PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
===CPU===
model name	: ARM Cortex-A72
===CORES===
4
===MEM===
MemTotal:        8192000 kB
===UPTIME===
up 1 day, 5 hours
===SHELL===
/bin/bash
`,
        stderr: '',
        exitCode: 0,
      },
    });

    const info1 = await sessionManager.getHostSystemInfo('dev-workstation');
    expect(info1).not.toBeNull();
    expect(info1?.osName).toBe('Debian GNU/Linux 12 (bookworm)');
    expect(info1?.arch).toBe('aarch64');
    expect(info1?.cpuModel).toBe('ARM Cortex-A72 (4 cores)');
    expect(info1?.totalMemory).toBe('7.8 GB');
    expect(info1?.uptime).toBe('1 day, 5 hours');

    // Mutate customRules to verify cache is used and does NOT re-execute
    mockHost.customRules = [];
    const info2 = await sessionManager.getHostSystemInfo('dev-workstation');
    expect(info2).toEqual(info1);

    const probeCount = mockHost.executedCommands.filter(({ command }) => command.includes('===UNAME===')).length;
    await sessionManager.getHostSystemInfo('dev-workstation', true);
    expect(mockHost.executedCommands.filter(({ command }) => command.includes('===UNAME==='))).toHaveLength(probeCount + 1);
  });

  it('lists files and reads file content for an active session (FG-5.1, FG-5.2)', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Files Test Session',
    });

    mockHost.directories.add('/workspace/spawnea/src');
    mockHost.mockFiles.set('/workspace/spawnea/package.json', {
      content: '{"name": "spawnea"}',
      mimeType: 'application/json',
      size: 21,
    });
    mockHost.mockFiles.set('/workspace/spawnea/src/index.ts', {
      content: 'console.log("hello");',
      mimeType: 'text/typescript',
      size: 21,
    });

    const files = await sessionManager.listFiles(session.id);
    expect(files.some((f) => f.name === 'src' && f.isDirectory)).toBe(true);
    expect(files.some((f) => f.name === 'package.json' && f.isFile)).toBe(true);

    const readResult = await sessionManager.readFile(session.id, 'package.json');
    expect(readResult.content).toBe('{"name": "spawnea"}');
    expect(readResult.mimeType).toBe('application/json');
    expect(readResult.isTruncated).toBe(false);
  });

  it('delegates Git status and diff queries through GitService for a session (FG-5.3, FG-5.4)', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Git Test Session',
    });

    mockHost.customRules.push(
      {
        pattern: 'git rev-parse --is-inside-work-tree',
        response: { stdout: 'true\n', stderr: '', exitCode: 0 },
      },
      {
        pattern: 'git branch --show-current',
        response: { stdout: 'feat/pilot3\n', stderr: '', exitCode: 0 },
      },
      {
        pattern: 'git rev-parse --abbrev-ref --symbolic-full-name @{upstream}',
        response: { stdout: '', stderr: 'fatal: no upstream', exitCode: 1 },
      },
      {
        pattern: 'git status --porcelain=v1 -uall',
        response: { stdout: 'M  src/index.ts\n?? notes.txt\n', stderr: '', exitCode: 0 },
      },
      {
        pattern: 'git diff HEAD',
        response: {
          stdout: 'diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1,2 @@\n-old\n+new\n+added\n',
          stderr: '',
          exitCode: 0,
        },
      }
    );

    const gitStatus = await sessionManager.getGitStatus(session.id);
    expect(gitStatus.isGitRepo).toBe(true);
    expect(gitStatus.branch).toBe('feat/pilot3');
    expect(gitStatus.staged.length).toBe(1);
    expect(gitStatus.untracked.length).toBe(1);
    expect(gitStatus.totalChanges).toBe(2);

    const gitDiff = await sessionManager.getGitDiff(session.id);
    expect(gitDiff.totalFilesChanged).toBe(1);
    expect(gitDiff.totalAdditions).toBe(2);
    expect(gitDiff.totalDeletions).toBe(1);
    expect(gitDiff.files[0].path).toBe('src/index.ts');
  });

  it('discovers unmanaged external tmux sessions on host (FG-7.2.1)', async () => {
    // 1. Create one managed session in Spawnea
    await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Managed Session 1',
    });

    const managedSessions = await repos.sessions.findAll();
    const managedTmuxName = managedSessions[0].tmuxSessionName;

    // 2. Mock tmux list-sessions output containing both managed and unmanaged sessions
    mockHost.customRules.push({
      pattern: 'tmux list-sessions',
      response: {
        stdout: [
          `${managedTmuxName}:::1:::1710000000:::1001:::claude:::/workspace/spawnea`,
          `external-work-session:::2:::1710000500:::1002:::bash:::/workspace/demo`,
          `custom-dev-shell:::1:::1710001000:::1003:::python:::/var/data/worker`,
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      },
    });

    const discovered = await sessionManager.discoverExternalSessions('dev-workstation');
    expect(discovered.length).toBe(2);
    expect(discovered[0].sessionName).toBe('external-work-session');
    expect(discovered[0].currentPath).toBe('/workspace/demo');
    expect(discovered[1].sessionName).toBe('custom-dev-shell');
  });

  it('adopts an external tmux session and writes context file with isExternal flag (FG-7.2.2)', async () => {
    mockHost.customRules.push({
      pattern: 'tmux has-session -t \'external-work-session\'',
      response: { stdout: '', stderr: '', exitCode: 0 },
    });

    const adopted = await sessionManager.adoptSession({
      serverId: 'dev-workstation',
      tmuxSessionName: 'external-work-session',
      sessionName: 'Adopted Work Session',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Investigate production bug',
    });

    expect(adopted.id).toMatch(/^sess-/);
    expect(adopted.name).toBe('Adopted Work Session');
    expect(adopted.isExternal).toBe(true);
    expect(adopted.tmuxSessionName).toBe('external-work-session');
    expect(adopted.status).toBe('working');

    // Verify stored in DB
    const dbRecord = await repos.sessions.findById(adopted.id);
    expect(dbRecord?.isExternal).toBe(true);

    // Verify context file written
    const ctx = await contextStore.load(adopted.id);
    expect(ctx).toBeDefined();
    expect(ctx?.isExternal).toBe(true);
    expect(ctx?.persistentSession.name).toBe('external-work-session');
  });

  it('retains task references when adopting an external tmux session', async () => {
    mockHost.customRules.push({
      pattern: "tmux has-session -t 'external-link-session'",
      response: { stdout: '', stderr: '', exitCode: 0 },
    });
    const adopted = await sessionManager.adoptSession({
      serverId: 'dev-workstation', tmuxSessionName: 'external-link-session',
      projectId: 'dev-workstation:spawnea', agentId: 'dev-workstation:claude',
      task: 'Inspect https://github.com/Example/Repo/issues/7',
    });
    const expected = [{ url: 'https://github.com/example/repo/issues/7', kind: 'issue', source: 'task' }];
    expect((await repos.github!.links(adopted.id)).map(({ url, kind, source }) => ({ url, kind, source }))).toEqual(expected);
    expect((await contextStore.load(adopted.id))?.retainedLinks).toEqual(expected);
    expect(adopted.originIssueUrl).toBeUndefined();
  });

  it('releases an adopted session non-destructively without killing tmux (FG-7.2.3)', async () => {
    mockHost.customRules.push({
      pattern: 'tmux has-session -t \'external-shell-session\'',
      response: { stdout: '', stderr: '', exitCode: 0 },
    });

    const adopted = await sessionManager.adoptSession({
      serverId: 'dev-workstation',
      tmuxSessionName: 'external-shell-session',
      sessionName: 'Terminal Shell',
      task: 'Ad-hoc terminal work',
    });

    expect(await repos.sessions.findById(adopted.id)).toBeDefined();
    expect(await contextStore.load(adopted.id)).toBeDefined();

    // Release / Un-adopt
    const unadopted = await sessionManager.unadoptSession(adopted.id);
    expect(unadopted).toBe(true);

    // DB record and context file removed
    expect(await repos.sessions.findById(adopted.id)).toBeNull();
    expect(await contextStore.load(adopted.id)).toBeNull();

    // Verify tmux kill-session was NOT called
    const killCommands = mockHost.executedCommands.filter((c) => c.command.includes('kill-session'));
    expect(killCommands.length).toBe(0);
  });

  it('serializes unadopt with a concurrent managed child creation', async () => {
    mockHost.customRules.push({
      pattern: "tmux has-session -t 'external-parent-session'",
      response: { stdout: '', stderr: '', exitCode: 0 },
    });
    const adopted = await sessionManager.adoptSession({
      serverId: 'dev-workstation',
      tmuxSessionName: 'external-parent-session',
      sessionName: 'External Parent',
      task: 'Parent task',
    });
    let rejectCreation!: (error: Error) => void;
    const createCore = vi.spyOn(sessionManager as any, 'createSessionCore').mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectCreation = reject; })
    );
    const creation = sessionManager.createChildSession({
      parentSessionId: adopted.id,
      task: 'Managed child',
      workspace: 'new-worktree',
    }).catch((error: Error) => error);
    await vi.waitFor(() => expect(createCore).toHaveBeenCalledOnce());

    let unadoptSettled = false;
    const unadopt = sessionManager.unadoptSession(adopted.id).finally(() => { unadoptSettled = true; });
    await vi.waitFor(() => expect((sessionManager as any).finalizingParents.has(adopted.id)).toBe(true));
    expect(unadoptSettled).toBe(false);
    expect(await repos.sessions.findById(adopted.id)).not.toBeNull();
    await expect(sessionManager.createChildSession({
      parentSessionId: adopted.id,
      task: 'Late child',
      workspace: 'same-project',
    })).rejects.toThrow('being finalized');

    rejectCreation(new Error('child creation rolled back'));
    await expect(creation).resolves.toBeInstanceOf(Error);
    await expect(unadopt).resolves.toBe(true);
    expect(await repos.sessions.findById(adopted.id)).toBeNull();
    expect((sessionManager as any).finalizingParents.has(adopted.id)).toBe(false);
  });

  it('tracks host connection state and triggers retryHostConnection on demand (FG-P5.2)', async () => {
    const initialState = await sessionManager.getHostConnectionState('dev-workstation');
    expect(initialState.status).toBe('connected');
    expect(initialState.serverId).toBe('dev-workstation');

    // Simulate drop
    mockHost.simulateDrop('Network unreachable');
    const droppedState = await sessionManager.getHostConnectionState('dev-workstation');
    expect(droppedState.status).toBe('reconnecting');
    expect(droppedState.attempt).toBe(1);

    // Operator requests Retry Now
    const retriedState = await sessionManager.retryHostConnection('dev-workstation');
    expect(retriedState.status).toBe('connected');
    expect(retriedState.attempt).toBe(0);
  });

  it('routes loopback profiles with SSH settings through the SSH adapter', async () => {
    await repos.servers.save({
      id: 'loopback-ssh',
      name: 'Loopback SSH Host',
      host: '::1',
      sshUser: 'remote-user',
      sshPort: 2222,
      enabled: true,
    });
    const fallbackManager = new SessionManager({
      repositories: repos,
      catalogManager: catManager,
      contextStore,
      ptyBroker,
    });

    try {
      await expect(fallbackManager.getHostConnectionEndpoint('loopback-ssh')).resolves.toEqual({
        transport: 'ssh',
        hostname: '::1',
        port: 2222,
      });
    } finally {
      await fallbackManager.dispose();
    }
  });

  it('transparently re-attaches PTY stream and notifies renderer when host connection recovers', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Task with network drop',
    });

    const mockWebContents = {
      send: vi.fn(),
      isDestroyed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      removeListener: vi.fn(),
    } as unknown as import('electron').WebContents;

    sessionManager.setWebContentsGetter(() => mockWebContents);

    // Attach to session
    await sessionManager.attachSession(session.id, mockWebContents, 100, 30);

    // Simulate connection drop
    mockHost.simulateDrop('WiFi disconnected');

    expect(mockWebContents.send).toHaveBeenCalledWith('host:connectionStateChanged', expect.objectContaining({
      status: 'reconnecting',
      serverId: 'dev-workstation',
    }));

    // Trigger recovery
    await sessionManager.retryHostConnection('dev-workstation');

    expect(mockWebContents.send).toHaveBeenCalledWith('host:connectionStateChanged', expect.objectContaining({
      status: 'connected',
      serverId: 'dev-workstation',
    }));

    // Verify session:reconnected event was broadcast to renderer
    expect(mockWebContents.send).toHaveBeenCalledWith('session:reconnected', expect.objectContaining({
      sessionId: session.id,
      ptyChannelId: `pty-${session.id}`,
    }));
  });

  it('runs parallel host health and latency checks across all hosts (FG-7.1.1, FG-1.2.2)', async () => {
    const health = await sessionManager.checkHostHealth('dev-workstation');
    expect(health).toBeDefined();
    expect(health.hostId).toBe('dev-workstation');
    expect(health.status).toBe('healthy');
    expect(health.latencyMs).toBeDefined();

    const allHealth = await sessionManager.checkAllHostsHealth();
    expect(allHealth['dev-workstation']).toBeDefined();
    expect(allHealth['dev-workstation'].status).toBe('healthy');

    const cached = sessionManager.getAllCachedHostHealth();
    expect(cached['dev-workstation']).toBeDefined();
  });

  describe('finishSession (Task 6.2.1)', () => {
    it('retains a stopped session and context after a lock block and completes a recovered retry', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude', task: 'Recoverable lock block', baseBranch: 'main',
      });
      let blocked = true;
      mockHost.customRules.unshift({
        pattern: 'common=$(git',
        response: () => ({ stdout: blocked ? '' : 'CLEAR', stderr: '', exitCode: blocked ? 1 : 0 }),
      });
      const start = mockHost.executedCommands.length;
      await expect(sessionManager.finishSession(session.id, 'close')).rejects.toThrow('finalization is not complete');
      expect((await repos.sessions.findById(session.id))?.status).toBe('done');
      expect(await contextStore.load(session.id)).not.toBeNull();
      expect(mockHost.executedCommands.slice(start).some(({ command }) =>
        command.startsWith('git reset') || command.startsWith('git clean') || command.startsWith('git worktree remove')
      )).toBe(false);
      blocked = false;
      await expect(sessionManager.finishSession(session.id, 'close')).resolves.toEqual({ action: 'close', removed: true });
      expect(await repos.sessions.findById(session.id)).toBeNull();
      expect(mockHost.executedCommands.slice(start).some(({ command }) => command.startsWith('git branch -d'))).toBe(false);
    });

    it('backs up and releases Git locks only after stop, for confirmed UI closes', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude', task: 'Lock release', baseBranch: 'main',
      });
      let locked = true;
      mockHost.customRules.unshift(
        {
          pattern: 'spawnea-lock-backups',
          response: () => {
            locked = false;
            return { stdout: '/repo/.git/spawnea-lock-backups/task-x\nindex.lock\n', stderr: '', exitCode: 0 };
          },
        },
        {
          pattern: 'common=$(git',
          response: () => ({ stdout: locked ? '' : 'CLEAR', stderr: '', exitCode: locked ? 1 : 0 }),
        },
      );
      const start = mockHost.executedCommands.length;
      await expect(sessionManager.finishSession(session.id, 'close')).rejects.toThrow('[git-lock-blocked]');
      await expect(sessionManager.finishSession(session.id, 'close', { releaseGitLocks: true }, 'agent-validated'))
        .rejects.toThrow('[git-lock-blocked]');
      expect(mockHost.executedCommands.slice(start).some(({ command }) => command.includes('spawnea-lock-backups'))).toBe(false);

      const retryStart = mockHost.executedCommands.length;
      await expect(sessionManager.finishSession(session.id, 'close', { releaseGitLocks: true })).resolves.toEqual({
        action: 'close', removed: true, lockBackupPath: '/repo/.git/spawnea-lock-backups/task-x',
      });
      const commands = mockHost.executedCommands.slice(retryStart).map(({ command }) => command);
      const releaseIndex = commands.findIndex((command) => command.includes('spawnea-lock-backups'));
      expect(releaseIndex).toBeGreaterThan(0);
      expect(commands.slice(0, releaseIndex).some((command) => command.includes('tmux kill-session'))).toBe(true);
      expect(commands.some((command) => command.startsWith('git branch -d'))).toBe(false);
      expect(await repos.sessions.findById(session.id)).toBeNull();
    });

    it('accepts the agent-validated origin only for close requests', async () => {
      await expect(sessionManager.finishSession(
        'missing-session',
        'integrate',
        {},
        'agent-validated'
      )).rejects.toThrow("'agent-validated' finalization origin is only valid for close requests");
    });

    it('allows agent-validated close with stashChanges: true on a dirty worktree', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Stash close test',
        baseBranch: 'main',
      });

      const worktree = await sessionManager.resolveSessionWorktreePath(session);
      await mockHost.writeFile(join(worktree.value, 'dirty-file.txt'), 'dirty content');
      worktree.release();

      const result = await sessionManager.finishSession(
        session.id,
        'close',
        { stashChanges: true },
        'agent-validated'
      );
      expect(result).toEqual({ action: 'close', removed: true });
      expect(dbConn.sqlite.prepare('SELECT count FROM dashboard_closed_sessions').get()).toEqual({ count: 1 });
    });

    it('rejects agent-validated close with stashChanges: false on a dirty worktree', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Discard close test on dirty worktree',
        baseBranch: 'main',
      });

      mockHost.customRules.push(
        {
          pattern: 'git rev-parse --is-inside-work-tree',
          response: { stdout: 'true\n', stderr: '', exitCode: 0 },
        },
        {
          pattern: 'git status --porcelain=v1 -uall',
          response: { stdout: '?? dirty-file.txt\n', stderr: '', exitCode: 0 },
        }
      );

      await expect(
        sessionManager.finishSession(
          session.id,
          'close',
          { stashChanges: false },
          'agent-validated'
        )
      ).rejects.toThrow(
        `Session '${session.id}' has uncommitted changes in managed worktree; finalize or stash changes before closing`
      );

      expect(await repos.sessions.findById(session.id)).toBeDefined();
    });

    it('rejects agent-validated close with stashChanges: false when worktree contains ignored files', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Discard close test on ignored file worktree',
        baseBranch: 'main',
      });

      mockHost.customRules.push(
        {
          pattern: 'git rev-parse --is-inside-work-tree',
          response: { stdout: 'true\n', stderr: '', exitCode: 0 },
        },
        {
          pattern: 'git status --porcelain=v1 -uall',
          response: { stdout: '', stderr: '', exitCode: 0 },
        },
        {
          pattern: 'git status --porcelain=v1 --ignored --untracked-files=all',
          response: { stdout: '!! .env\n', stderr: '', exitCode: 0 },
        }
      );

      await expect(
        sessionManager.finishSession(
          session.id,
          'close',
          { stashChanges: false },
          'agent-validated'
        )
      ).rejects.toThrow(
        `Session '${session.id}' has ignored files in managed worktree; finalize or stash changes before closing`
      );

      expect(await repos.sessions.findById(session.id)).toBeDefined();
    });

    it('rejects finishing an unmanaged session', async () => {
      const regularSession = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Regular unmanaged task',
      });

      await expect(sessionManager.finishSession(regularSession.id, 'integrate')).rejects.toThrow(
        /not a managed worktree session/i
      );
      await expect(sessionManager.finishSession(regularSession.id, 'close')).rejects.toThrow(
        /not a managed worktree session/i
      );
    });

    it('returns without mutations when action is ignore', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Ignore task test',
        baseBranch: 'main',
      });

      const result = await sessionManager.finishSession(session.id, 'ignore');
      expect(result).toEqual({ action: 'ignore', removed: false });

      // Session record and context still exist
      expect(await repos.sessions.findById(session.id)).toBeDefined();
      expect(await contextStore.load(session.id)).toBeDefined();
    });

    it('finalizes a managed worktree session with action close while preserving branch', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Close task test',
        baseBranch: 'main',
      });

      const result = await sessionManager.finishSession(session.id, 'close');
      expect(result).toEqual({ action: 'close', removed: true });

      // Session record and context removed
      expect(await repos.sessions.findById(session.id)).toBeNull();
      expect(await contextStore.load(session.id)).toBeNull();
    });

    it('finalizes a managed worktree session with action close when worktree is already missing on disk', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Missing worktree close test',
        baseBranch: 'main',
      });

      const inspectSpy = vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree')
        .mockResolvedValueOnce({ state: 'missing', message: 'The recorded worktree path is missing.' });
      const verifySpy = vi.spyOn((sessionManager as any).gitService, 'verifyManagedWorktreeForFinalization');

      const result = await sessionManager.finishSession(session.id, 'close');
      expect(result).toEqual({ action: 'close', removed: true });

      // verifyManagedWorktreeForFinalization should NOT be called when worktree is missing
      expect(verifySpy).not.toHaveBeenCalled();

      // Session record and context removed
      expect(await repos.sessions.findById(session.id)).toBeNull();
      expect(await contextStore.load(session.id)).toBeNull();

      inspectSpy.mockRestore();
      verifySpy.mockRestore();
    });

    it('rejects preservation of a missing worktree before stopping or deleting anything', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Missing worktree preservation test',
        baseBranch: 'main',
      });
      vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree')
        .mockResolvedValueOnce({ state: 'missing', message: 'The recorded worktree path is missing.' });
      const absentSpy = vi.spyOn((sessionManager as any).gitService, 'isWorktreeAbsent').mockResolvedValueOnce(true);
      const stopSpy = vi.spyOn(sessionManager, 'stopSession');
      const removeSpy = vi.spyOn((sessionManager as any).gitService, 'removeManagedWorktree');
      const deleteContextSpy = vi.spyOn(contextStore, 'delete');
      const deleteSessionSpy = vi.spyOn(repos.sessions, 'delete');

      await expect(sessionManager.finishSession(session.id, 'close', { preserveWorktree: true }))
        .rejects.toThrow("is not in a branch mismatch state (current state: 'missing')");

      expect(absentSpy).not.toHaveBeenCalled();
      expect(stopSpy).not.toHaveBeenCalled();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(deleteContextSpy).not.toHaveBeenCalled();
      expect(deleteSessionSpy).not.toHaveBeenCalled();
      expect(await repos.sessions.findById(session.id)).not.toBeNull();
      expect(await contextStore.load(session.id)).not.toBeNull();
    });

    it('does not bypass safeguards if inspectManagedWorktree reports missing but the directory is present on disk', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Present directory mismatch check',
        baseBranch: 'main',
      });

      const inspectSpy = vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree')
        .mockResolvedValueOnce({ state: 'missing', message: 'The recorded worktree path is missing.' });
      const absentSpy = vi.spyOn((sessionManager as any).gitService, 'isWorktreeAbsent')
        .mockResolvedValueOnce(false);
      const verifySpy = vi.spyOn((sessionManager as any).gitService, 'verifyManagedWorktreeForFinalization')
        .mockRejectedValueOnce(new Error('Mismatched worktree directory'));

      await expect(sessionManager.finishSession(session.id, 'close')).rejects.toThrow('Mismatched worktree directory');
      expect(verifySpy).toHaveBeenCalledOnce();

      inspectSpy.mockRestore();
      absentSpy.mockRestore();
      verifySpy.mockRestore();
    });

    it('rejects finishSession with action close when worktree is missing and stashChanges is requested', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Missing worktree stash test',
        baseBranch: 'main',
      });

      const inspectSpy = vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree')
        .mockResolvedValueOnce({ state: 'missing', message: 'The recorded worktree path is missing.' });

      await expect(
        sessionManager.finishSession(session.id, 'close', { stashChanges: true })
      ).rejects.toThrow('Cannot stash changes');

      // Session record and context preserved
      expect(await repos.sessions.findById(session.id)).not.toBeNull();
      expect(await contextStore.load(session.id)).not.toBeNull();

      inspectSpy.mockRestore();
    });

    it('reconciles and closes parent session with close-all when a child worktree is missing on disk', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Missing worktree parent test',
        baseBranch: 'main',
      });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Missing worktree child test',
        workspace: 'new-worktree',
      });

      const inspectSpy = vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree')
        .mockImplementation(async (_host: unknown, identity: any) => {
          if (identity.worktreePath === child.worktreePath) {
            return { state: 'missing', message: 'The recorded worktree path is missing.' };
          }
          return { state: 'ready', isClean: true };
        });

      const result = await sessionManager.deleteSession(parent.id, 'close-all');
      expect(result).toBe(true);

      // Both child and parent removed
      expect(await repos.sessions.findById(child.id)).toBeNull();
      expect(await repos.sessions.findById(parent.id)).toBeNull();

      inspectSpy.mockRestore();
    });

    it('reports whether worktree removal was recorded in session context', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Recorded removal check',
        baseBranch: 'main',
      });

      expect(await sessionManager.isWorktreeRemovalRecorded(session.id, 'close')).toBe(false);

      const existingContext = await contextStore.load(session.id);
      expect(existingContext).toBeDefined();
      if (existingContext) {
        await contextStore.update(session.id, (current) => ({
          ...current,
          finalization: { action: 'close', worktreeRemoved: true },
        }));
      }

      expect(await sessionManager.isWorktreeRemovalRecorded(session.id, 'close')).toBe(true);
      expect(await sessionManager.isWorktreeRemovalRecorded(session.id, 'integrate')).toBe(false);
    });

    it('finalizes a managed worktree session with action integrate', async () => {
      await enableManagedWorktrees();
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Integrate task test',
        baseBranch: 'main',
      });

      const result = await sessionManager.finishSession(session.id, 'integrate');
      expect(result).toEqual({ action: 'integrate', removed: true });
      expect(dbConn.sqlite.prepare('SELECT count FROM dashboard_closed_sessions').get()).toEqual({ count: 1 });

      // Session record and context removed
      expect(await repos.sessions.findById(session.id)).toBeNull();
      expect(await contextStore.load(session.id)).toBeNull();
    });
  });

  describe('finalization safety', () => {
    async function parentSession() {
      await enableManagedWorktrees();
      return sessionManager.createSession({
        serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude', task: 'Safety parent',
      });
    }

    function destructiveCalls() {
      return mockHost.executedCommands.filter(({ command }) =>
        /git (merge --no-ff|stash push|reset --hard|clean |worktree remove|branch -d)/.test(command)
      );
    }

    it.each(['close', 'integrate'] as const)('blocks %s while a surviving child uses the worktree, including retries', async (action) => {
      const parent = await parentSession();
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id, task: 'Shared child', workspace: 'same-project',
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(sessionManager.finishSession(parent.id, action)).rejects.toThrow('worktree is still in use');
      }
      expect(destructiveCalls()).toEqual([]);
      expect(mockHost.sessions.has(parent.tmuxSessionName)).toBe(true);
      expect(mockHost.sessions.has(child.tmuxSessionName)).toBe(true);
      expect((await repos.sessions.findById(child.id))?.parentSessionId).toBe(parent.id);
      expect(await contextStore.load(parent.id)).not.toBeNull();
    });

    it.each(['close', 'integrate'] as const)('preserves and promotes an independent child after %s', async (action) => {
      const parent = await parentSession();
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id, task: 'Independent child', workspace: 'new-worktree',
      });
      await expect(sessionManager.finishSession(parent.id, action)).resolves.toEqual({ action, removed: true });
      expect((await repos.sessions.findById(child.id))?.parentSessionId).toBeUndefined();
      expect((await contextStore.load(child.id))?.parentSessionId).toBeUndefined();
      expect(mockHost.sessions.has(child.tmuxSessionName)).toBe(true);
      expect(destructiveCalls().some(({ command }) => command.includes(child.worktreePath))).toBe(false);
    });

    it.each(['integrate', 'discard', 'stash', 'delete'] as const)('prevents destructive operations when stopping fails during %s', async (operation) => {
      const parent = await parentSession();
      mockHost.customRules.push({ pattern: 'tmux kill-session', response: { stdout: '', stderr: 'permission denied', exitCode: 1 } });
      const result = operation === 'delete' ? sessionManager.deleteSession(parent.id)
        : sessionManager.finishSession(parent.id, operation === 'integrate' ? 'integrate' : 'close', { stashChanges: operation === 'stash' });
      await expect(result).rejects.toThrow('Failed to verify termination');
      expect(destructiveCalls()).toEqual([]);
      expect(mockHost.sessions.has(parent.tmuxSessionName)).toBe(true);
      expect(await repos.sessions.findById(parent.id)).not.toBeNull();
      expect(await contextStore.load(parent.id)).not.toBeNull();
      expect((sessionManager as any).finalizingParents.size).toBe(0);
    });

    it('accepts an explicitly verified absent tmux session', async () => {
      const parent = await parentSession();
      mockHost.sessions.delete(parent.tmuxSessionName);
      await expect(sessionManager.finishSession(parent.id, 'close')).resolves.toEqual({ action: 'close', removed: true });
      expect(mockHost.executedCommands.some(({ command }) => command === `LC_ALL=C tmux has-session -t '${parent.tmuxSessionName}'`)).toBe(true);
    });

    it.each(['close', 'delete', 'creation-failure'] as const)('waits for deferred child creation and releases guards: %s', async (operation) => {
      const parent = await parentSession();
      const original = (sessionManager as any).createSessionCore.bind(sessionManager);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const core = vi.spyOn(sessionManager as any, 'createSessionCore').mockImplementationOnce(async (input) => {
        await gate;
        if (operation === 'creation-failure') throw new Error('creation rolled back');
        return original(input);
      });
      const creation = sessionManager.createChildSession({ parentSessionId: parent.id, task: 'Deferred child', workspace: 'same-project' });
      const creationResult = creation.catch((err: Error) => err);
      await vi.waitFor(() => expect(core).toHaveBeenCalled());
      expect((sessionManager as any).childCreationsInProgress.get(parent.id)?.count).toBe(1);
      let settled = false;
      const finalization = (operation === 'delete' ? sessionManager.deleteSession(parent.id)
        : sessionManager.finishSession(parent.id, 'close')).catch((err: Error) => err).finally(() => { settled = true; });
      await vi.waitFor(() => expect((sessionManager as any).finalizingParents.has(parent.id)).toBe(true));
      expect(settled).toBe(false);
      expect(destructiveCalls()).toEqual([]);
      await expect(sessionManager.finishSession(parent.id, 'close')).rejects.toThrow('already being finalized');
      await expect(sessionManager.createChildSession({ parentSessionId: parent.id, task: 'Late child', workspace: 'same-project' })).rejects.toThrow('being finalized');
      release();
      const child = await creationResult;
      const result = await finalization;
      if (operation === 'close') {
        expect(result).toBeInstanceOf(Error);
        expect((result as Error).message).toContain('worktree is still in use');
      } else if (operation === 'delete') {
        expect(result).toBe(true);
        expect(child).not.toBeInstanceOf(Error);
        expect((await repos.sessions.findById((child as any).id))?.managedWorktree).toBe(true);
        expect(destructiveCalls()).toEqual([]);
      } else {
        expect(child).toBeInstanceOf(Error);
        expect(result).toEqual({ action: 'close', removed: true });
      }
      expect((sessionManager as any).childCreationsInProgress.size).toBe(0);
      expect((sessionManager as any).finalizingParents.size).toBe(0);
    });

    it.each(['close', 'delete'] as const)('bounds stalled child creation before %s without releasing protection early', async (operation) => {
      const parent = await parentSession();
      let failFirst!: (error: Error) => void;
      let failLast!: (error: Error) => void;
      const core = vi.spyOn(sessionManager as any, 'createSessionCore')
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirst = reject; }))
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { failLast = reject; }));
      const childInput = { parentSessionId: parent.id, task: 'Stalled child', workspace: 'same-project' as const };
      const first = sessionManager.createChildSession(childInput).catch((err: Error) => err);
      const last = sessionManager.createChildSession(childInput).catch((err: Error) => err);
      await vi.waitFor(() => expect(core).toHaveBeenCalledTimes(2));
      vi.useFakeTimers();
      try {
        let settled = false;
        const removal = (operation === 'delete' ? sessionManager.deleteSession(parent.id)
          : sessionManager.finishSession(parent.id, 'close')).catch((err: Error) => err).finally(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(29_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect((await removal as Error).message).toContain('Timed out after 30 seconds');
        expect(vi.getTimerCount()).toBe(0);
        expect(destructiveCalls()).toEqual([]);
        expect(mockHost.sessions.has(parent.tmuxSessionName)).toBe(true);
        expect(await repos.sessions.findById(parent.id)).not.toBeNull();
        expect(await contextStore.load(parent.id)).not.toBeNull();
        await expect(sessionManager.finishSession(parent.id, 'close')).rejects.toThrow('already being finalized');
        await expect(sessionManager.createChildSession(childInput)).rejects.toThrow('being finalized');
        failFirst(new Error('first child rolled back'));
        await first;
        expect((sessionManager as any).finalizingParents.has(parent.id)).toBe(true);
        failLast(new Error('last child rolled back'));
        await last;
        expect((sessionManager as any).finalizingParents.has(parent.id)).toBe(false);
        expect((sessionManager as any).childCreationsInProgress.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      await expect(sessionManager.finishSession(parent.id, 'close')).resolves.toEqual({ action: 'close', removed: true });
    });

    it('cancels the creation drain on shutdown and keeps the parent until rollback completes', async () => {
      const parent = await parentSession();
      let fail!: (error: Error) => void;
      const core = vi.spyOn(sessionManager as any, 'createSessionCore')
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
      const creation = sessionManager.createChildSession({ parentSessionId: parent.id, task: 'Pending child', workspace: 'same-project' })
        .catch((err: Error) => err);
      await vi.waitFor(() => expect(core).toHaveBeenCalledOnce());
      const removal = sessionManager.finishSession(parent.id, 'close').catch((err: Error) => err);
      await vi.waitFor(() => expect((sessionManager as any).finalizingParents.has(parent.id)).toBe(true));
      await sessionManager.dispose();
      expect((await removal as Error).message).toContain('cancelled during shutdown');
      expect(destructiveCalls()).toEqual([]);
      expect(await repos.sessions.findById(parent.id)).not.toBeNull();
      expect(await contextStore.load(parent.id)).not.toBeNull();
      expect((sessionManager as any).finalizingParents.has(parent.id)).toBe(true);
      fail(new Error('child rolled back'));
      await creation;
      expect((sessionManager as any).finalizingParents.has(parent.id)).toBe(false);
    });

    it.each(['snapshot', 'host', 'repository', 'worktree'] as const)('releases early guards and acquired path leases after %s failure', async (stage) => {
      const parent = await parentSession();
      const release = vi.fn();
      if (stage === 'snapshot') vi.spyOn(repos.sessions, 'findAll').mockRejectedValueOnce(new Error('early failure'));
      if (stage === 'host') vi.spyOn(sessionManager as any, 'getHostAdapter').mockRejectedValueOnce(new Error('early failure'));
      if (stage === 'repository') vi.spyOn(sessionManager as any, 'resolveProjectRepositoryPath').mockRejectedValueOnce(new Error('early failure'));
      if (stage === 'worktree') {
        vi.spyOn(sessionManager as any, 'resolveProjectRepositoryPath').mockResolvedValueOnce({ value: '/workspace/spawnea', release });
        vi.spyOn(sessionManager as any, 'resolveSessionWorktreePath').mockRejectedValueOnce(new Error('early failure'));
      }
      await expect(sessionManager.finishSession(parent.id, 'close')).rejects.toThrow('early failure');
      expect((sessionManager as any).finalizingParents.size).toBe(0);
      if (stage === 'worktree') expect(release).toHaveBeenCalledOnce();
      expect(destructiveCalls()).toEqual([]);
      await expect(sessionManager.finishSession(parent.id, 'close')).resolves.toEqual({ action: 'close', removed: true });
    });

    it.each(['close', 'integrate'] as const)('retries partial %s cleanup without repeating confirmed worktree removal', async (action) => {
      const parent = await parentSession();
      const remove = vi.spyOn((sessionManager as any).gitService, 'removeManagedWorktree');
      const merge = vi.spyOn((sessionManager as any).gitService, 'mergeManagedBranch');
      const contextDelete = vi.spyOn(contextStore, 'delete').mockResolvedValueOnce(false);
      await expect(sessionManager.finishSession(parent.id, action)).rejects.toThrow('Failed to delete context');
      expect(await repos.sessions.findById(parent.id)).not.toBeNull();
      expect((await contextStore.load(parent.id))?.finalization?.worktreeRemoved).toBe(true);
      await expect(sessionManager.finishSession(parent.id, action)).resolves.toEqual({ action, removed: true });
      expect(remove).toHaveBeenCalledOnce();
      expect(merge).toHaveBeenCalledTimes(action === 'integrate' ? 1 : 0);
      contextDelete.mockRestore();
    });

    it('preserves retry state when branch cleanup fails and rechecks a restarted process', async () => {
      const parent = await parentSession();
      const branchDelete = vi.spyOn((sessionManager as any).gitService, 'deleteIntegratedBranch')
        .mockRejectedValueOnce(new Error('branch cleanup failed'));
      const remove = vi.spyOn((sessionManager as any).gitService, 'removeManagedWorktree');
      await expect(sessionManager.finishSession(parent.id, 'integrate')).rejects.toThrow('branch cleanup failed');
      expect((await contextStore.load(parent.id))?.finalization).toMatchObject({ worktreeRemoved: true, branchRemoved: false });
      mockHost.sessions.add(parent.tmuxSessionName);
      mockHost.customRules.push({ pattern: 'tmux kill-session', response: { stdout: '', stderr: 'permission denied', exitCode: 1 } });
      await expect(sessionManager.finishSession(parent.id, 'integrate')).rejects.toThrow('Failed to verify termination');
      expect(branchDelete).toHaveBeenCalledOnce();
      expect(await repos.sessions.findById(parent.id)).not.toBeNull();
      mockHost.sessions.delete(parent.tmuxSessionName);
      await expect(sessionManager.finishSession(parent.id, 'integrate')).resolves.toEqual({ action: 'integrate', removed: true });
      expect(branchDelete).toHaveBeenCalledTimes(2);
      expect(remove).toHaveBeenCalledOnce();
    });

    it('keeps records and retries when worktree removal was not confirmed', async () => {
      const parent = await parentSession();
      const remove = vi.spyOn((sessionManager as any).gitService, 'removeManagedWorktree').mockResolvedValueOnce(false);
      await expect(sessionManager.finishSession(parent.id, 'close')).rejects.toThrow('Failed to remove managed worktree');
      expect((await contextStore.load(parent.id))?.finalization?.worktreeRemoved).toBe(false);
      expect(await repos.sessions.findById(parent.id)).not.toBeNull();
      await expect(sessionManager.finishSession(parent.id, 'close')).resolves.toEqual({ action: 'close', removed: true });
      expect(remove).toHaveBeenCalledTimes(2);
    });

    it.each(['close', 'integrate'] as const)('preserves a real Git worktree and child file when %s is refused', async (action) => {
      const parent = await parentSession();
      const child = await sessionManager.createChildSession({ parentSessionId: parent.id, task: 'Real shared child', workspace: 'same-project' });
      const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      const repo = join(tempDir, 'repository');
      const worktree = join(tempDir, 'shared-worktree');
      git(tempDir, 'init', '-b', 'main', repo);
      git(repo, 'config', 'user.name', 'Spawnea Test');
      git(repo, 'config', 'user.email', 'spawnea@example.test');
      git(repo, 'commit', '--allow-empty', '-m', 'initial');
      git(repo, 'worktree', 'add', '-b', parent.branch!, worktree);
      writeFileSync(join(worktree, 'child-work.txt'), 'preserve child work');
      await repos.projects.save({
        id: parent.projectId, serverId: parent.serverId, name: 'Disposable repository', rootPath: repo,
      });
      await repos.sessions.update(parent.id, { worktreePath: worktree, baseCommit: git(repo, 'rev-parse', 'HEAD') });
      await repos.sessions.update(child.id, { worktreePath: worktree + '/' });
      // Use real Git and filesystem operations; only the tmux boundary stays simulated.
      const localHost = new LocalHostAdapter();
      const tmux = (sessionManager as any).tmuxManager;
      const kill = tmux.killSession.bind(tmux);
      vi.spyOn(tmux, 'killSession').mockImplementation((_host, name) => kill(mockHost, name));
      vi.spyOn(sessionManager as any, 'getHostAdapter').mockResolvedValue(localHost);
      const stop = vi.spyOn(sessionManager, 'stopSession');
      const remove = vi.spyOn((sessionManager as any).gitService, 'removeManagedWorktree');
      const before = git(repo, 'worktree', 'list', '--porcelain');
      await expect(sessionManager.finishSession(parent.id, action)).rejects.toThrow('worktree is still in use');
      expect(existsSync(join(worktree, 'child-work.txt'))).toBe(true);
      expect(git(worktree, 'status', '--porcelain')).toContain('child-work.txt');
      expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before);
      expect(stop).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      await localHost.disconnect();
      expect(destructiveCalls()).toEqual([]);
      expect(mockHost.sessions.has(child.tmuxSessionName)).toBe(true);
    });
  });

  describe('Session Hierarchy and Child Sessions', () => {
    it('creates a child session inheriting parent server, project, and agent with alias child-1', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent root task',
      });

      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child subtask 1',
        workspace: 'same-project',
      });

      expect(child.parentSessionId).toBe(parent.id);
      expect(child.childAlias).toBe('child-1');
      expect(child.serverId).toBe(parent.serverId);
      expect(child.projectId).toBe(parent.projectId);
      expect(child.agentId).toBe(parent.agentId);
      expect(child.worktreePath).toBe(parent.worktreePath);
      expect(child.managedWorktree).toBe(false);

      // Verify second child receives child-2
      const child2 = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child subtask 2',
        workspace: 'same-project',
      });
      expect(child2.childAlias).toBe('child-2');
    });

    it('enforces 2-level hierarchy and rejects creating a child of a child', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent root task',
      });

      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child subtask',
        workspace: 'same-project',
      });

      await expect(
        sessionManager.createChildSession({
          parentSessionId: child.id,
          task: 'Grandchild task',
          workspace: 'same-project',
        })
      ).rejects.toThrow(/2-level cap/);
    });

    it('deletes parent with leave-children and promotes children to standalone root sessions', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent root task',
      });

      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child subtask',
        workspace: 'same-project',
      });

      await sessionManager.deleteSession(parent.id, 'leave-children');

      // Parent is deleted
      expect(await repos.sessions.findById(parent.id)).toBeNull();

      // Child is promoted
      const promoted = await repos.sessions.findById(child.id);
      expect(promoted).not.toBeNull();
      expect(promoted!.parentSessionId).toBeUndefined();
      expect(promoted!.childAlias).toBeUndefined();
    });

    it('announces child promotion after parent persistence failure', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude', task: 'Parent persistence failure',
      });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id, task: 'Child promotion check', workspace: 'same-project',
      });
      const send = vi.fn();
      sessionManager.setWebContentsGetter(() => ({ send, isDestroyed: () => false }) as any);
      const remove = vi.spyOn(repos.sessions, 'delete').mockImplementation(async (id) => {
        if (id === parent.id) throw new Error('Database unavailable');
        return true;
      });
      await expect(sessionManager.deleteSession(parent.id, 'leave-children')).rejects.toThrow('Persistence failure');
      expect(await repos.sessions.findById(parent.id)).not.toBeNull();
      expect((await repos.sessions.findById(child.id))!.parentSessionId).toBeUndefined();
      expect(send).toHaveBeenCalledWith('control:dataChanged');
      remove.mockRestore();
    });

    it.each(['false', 'throws', 'true-with-row'])('rejects unpersisted deletion when repository returns %s and allows retry', async (mode) => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude', task: 'Persistence verification',
      });
      const remove = vi.spyOn(repos.sessions, 'delete');
      if (mode === 'throws') remove.mockRejectedValueOnce(new Error('Database unavailable'));
      else remove.mockResolvedValueOnce(mode === 'true-with-row');
      await expect(sessionManager.deleteSession(session.id)).rejects.toThrow('Persistence failure');
      expect(await repos.sessions.findById(session.id)).not.toBeNull();
      expect(await contextStore.load(session.id)).not.toBeNull();
      remove.mockRestore();
      await expect(sessionManager.deleteSession(session.id)).resolves.toBe(true);
      expect(await repos.sessions.findById(session.id)).toBeNull();
      expect(await contextStore.load(session.id)).toBeNull();
    });

    it('notifies partial child deletion before rethrowing and retries only surviving children', async () => {
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude', task: 'Partial child closure',
      });
      const first = await sessionManager.createChildSession({ parentSessionId: parent.id, task: 'First', workspace: 'same-project' });
      const second = await sessionManager.createChildSession({ parentSessionId: parent.id, task: 'Second', workspace: 'same-project' });
      const send = vi.fn();
      sessionManager.setWebContentsGetter(() => ({ send, isDestroyed: () => false }) as any);
      const originalDelete = repos.sessions.delete.bind(repos.sessions);
      const remove = vi.spyOn(repos.sessions, 'delete').mockImplementation(async (id) => {
        if (id === second.id) {
          send.mockClear();
          throw new Error('Database unavailable');
        }
        return originalDelete(id);
      });
      await expect(sessionManager.deleteSession(parent.id, 'close-all')).rejects.toThrow('Child-finalization failed: Persistence failure');
      expect(send.mock.calls.filter(([channel]) => channel === 'control:dataChanged')).toHaveLength(2);
      expect(await repos.sessions.findById(first.id)).toBeNull();
      expect(await repos.sessions.findById(second.id)).not.toBeNull();
      expect(await repos.sessions.findById(parent.id)).not.toBeNull();
      remove.mockRestore();
      await expect(sessionManager.deleteSession(parent.id, 'close-all')).resolves.toBe(true);
      expect(await repos.sessions.findById(second.id)).toBeNull();
      expect(await repos.sessions.findById(parent.id)).toBeNull();
    });

    it('deletes parent with close-all and closes both parent and child sessions', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent root task',
      });

      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child subtask',
        workspace: 'same-project',
      });

      await sessionManager.deleteSession(parent.id, 'close-all');

      // Both are deleted
      expect(await repos.sessions.findById(parent.id)).toBeNull();
      expect(await repos.sessions.findById(child.id)).toBeNull();
    });
    it('deletes parent and managed worktree child with close-all', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent root task',
      });

      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child with independent worktree',
        workspace: 'new-worktree',
      });

      expect(child.managedWorktree).toBe(true);
      expect(child.worktreePath).not.toBe(parent.worktreePath);

      await sessionManager.deleteSession(parent.id, 'close-all');

      expect(await repos.sessions.findById(parent.id)).toBeNull();
      expect(await repos.sessions.findById(child.id)).toBeNull();
    });

    it('releases a blocked child worktree lock during close-all only when confirmed', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude', task: 'Parent with locked child',
      });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id, task: 'Locked child', workspace: 'new-worktree',
      });
      let locked = true;
      mockHost.customRules.unshift(
        {
          pattern: 'spawnea-lock-backups',
          response: () => {
            locked = false;
            return { stdout: '/repo/.git/spawnea-lock-backups/child-x\nindex.lock\n', stderr: '', exitCode: 0 };
          },
        },
        {
          pattern: 'common=$(git',
          response: (command: string) => {
            const blocked = locked && command.includes(child.worktreePath!);
            return { stdout: blocked ? '' : 'CLEAR', stderr: '', exitCode: blocked ? 1 : 0 };
          },
        },
      );

      await expect(sessionManager.deleteSession(parent.id, 'close-all')).rejects.toThrow('[git-lock-blocked]');
      expect(await repos.sessions.findById(child.id)).not.toBeNull();
      expect(mockHost.executedCommands.some(({ command }) => command.includes('spawnea-lock-backups'))).toBe(false);

      await expect(sessionManager.deleteSession(parent.id, 'close-all', { releaseGitLocks: true })).resolves.toBe(true);
      expect(mockHost.executedCommands.some(({ command }) => command.includes('spawnea-lock-backups'))).toBe(true);
      expect(await repos.sessions.findById(parent.id)).toBeNull();
      expect(await repos.sessions.findById(child.id)).toBeNull();
    });

    it('keeps independent children when integrate preflight fails', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent preflight task',
      });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child preserved on failure',
        workspace: 'new-worktree',
      });
      const verify = vi.spyOn((sessionManager as any).gitService, 'verifyManagedWorktreeForFinalization')
        .mockRejectedValueOnce(new Error('worktree is dirty'));

      await expect(sessionManager.finishSession(parent.id, 'integrate')).rejects.toThrow('worktree is dirty');
      expect(await repos.sessions.findById(child.id)).not.toBeNull();
      verify.mockRestore();
    });

    it('keeps independent children when integration fails after preflight', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent merge task',
      });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child preserved after merge failure',
        workspace: 'new-worktree',
      });
      const merge = vi.spyOn((sessionManager as any).gitService, 'mergeManagedBranch')
        .mockRejectedValueOnce(new Error('merge failed'));

      await expect(sessionManager.finishSession(parent.id, 'integrate')).rejects.toThrow('merge failed');
      expect(await repos.sessions.findById(child.id)).not.toBeNull();
      expect(await (sessionManager as any).tmuxManager.hasSession(mockHost, child.tmuxSessionName)).toBe(true);
      merge.mockRestore();
    });

    it('blocks close-all on child branch mismatch with actionable feedback and visible survivors, then succeeds on retry with preservation', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent session with mismatch children',
      });

      const child1 = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child 1 normal',
        workspace: 'new-worktree',
      });

      const child2 = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child 2 divergent branch',
        workspace: 'new-worktree',
      });

      const removeSpy = vi.spyOn((sessionManager as any).gitService, 'removeManagedWorktree').mockResolvedValue(true);
      const inspectSpy = vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree')
        .mockImplementation(async (_host: any, identity: any) => {
          if (identity.branch === child2.branch) {
            return {
              state: 'mismatch',
              currentBranch: 'feature/divergent-branch',
              isClean: true,
              message: `Worktree is on 'feature/divergent-branch', not recorded branch '${identity.branch}'.`,
            };
          }
          return {
            state: 'active',
            currentBranch: identity.branch,
            isClean: true,
            message: 'Worktree is on its recorded task branch.',
          };
        });

      // Attempting close-all fails on child2 due to mismatch
      await expect(sessionManager.deleteSession(parent.id, 'close-all')).rejects.toThrow(
        /Child-finalization failed: Managed worktree for child '.*' is checked out on 'feature\/divergent-branch', not recorded branch/
      );

      // Child 1 was deleted
      expect(await repos.sessions.findById(child1.id)).toBeNull();
      // Child 2 survived
      expect(await repos.sessions.findById(child2.id)).not.toBeNull();
      // Parent survived
      expect(await repos.sessions.findById(parent.id)).not.toBeNull();

      // Reset spy call count
      removeSpy.mockClear();

      // User confirms close with preservation for mismatched worktree
      const retryResult = await sessionManager.deleteSession(parent.id, 'close-all-preserve-mismatched');
      expect(retryResult).toBe(true);

      // Child 2 is now deleted from DB
      expect(await repos.sessions.findById(child2.id)).toBeNull();
      // Parent is now deleted from DB
      expect(await repos.sessions.findById(parent.id)).toBeNull();
      // Worktree removal was NOT called for child 2 because it was preserved
      expect(removeSpy).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), child2.worktreePath);

      inspectSpy.mockRestore();
      removeSpy.mockRestore();
    });

    it('finishSession with preserveWorktree: true verifies termination and deletes metadata without deleting worktree', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent session',
      });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child to preserve',
        workspace: 'new-worktree',
      });

      const inspectSpy = vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree').mockResolvedValue({
        state: 'mismatch',
        currentBranch: 'feature/divergent-branch',
        isClean: true,
        message: 'The worktree is checked out on a branch different from the recorded task branch.',
      });
      const removeSpy = vi.spyOn((sessionManager as any).gitService, 'removeManagedWorktree').mockResolvedValue(true);
      const stopSpy = vi.spyOn(sessionManager as any, 'stopSession');

      const result = await sessionManager.finishSession(child.id, 'close', { preserveWorktree: true });
      expect(result).toEqual({ action: 'close', removed: true, workspacePreserved: true });

      // stopSession was called to verify runtime termination
      expect(stopSpy).toHaveBeenCalledWith(child.id);
      // removeManagedWorktree was NOT called
      expect(removeSpy).not.toHaveBeenCalled();
      // Session context and record were deleted
      expect(await repos.sessions.findById(child.id)).toBeNull();
      expect(await contextStore.load(child.id)).toBeNull();

      inspectSpy.mockRestore();
      removeSpy.mockRestore();
      stopSpy.mockRestore();
    });

    it('finishSession rejects preserveWorktree: true for non-mismatch states (active, integrated, unavailable)', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent session',
      });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child to check states',
        workspace: 'new-worktree',
      });

      const inspectSpy = vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree');

      // 1. Active state (recorded branch matches current branch)
      inspectSpy.mockResolvedValueOnce({
        state: 'active',
        currentBranch: child.branch,
        isClean: true,
        message: 'Worktree is on its recorded task branch.',
      });
      await expect(sessionManager.finishSession(child.id, 'close', { preserveWorktree: true })).rejects.toThrow(
        /is not in a branch mismatch state \(current state: 'active'\)/
      );
      expect(await repos.sessions.findById(child.id)).not.toBeNull();

      // 2. Integrated state
      inspectSpy.mockResolvedValueOnce({
        state: 'integrated',
        currentBranch: 'main',
        isClean: true,
        message: 'Worktree was already integrated.',
      });
      await expect(sessionManager.finishSession(child.id, 'close', { preserveWorktree: true })).rejects.toThrow(
        /is not in a branch mismatch state \(current state: 'integrated'\)/
      );
      expect(await repos.sessions.findById(child.id)).not.toBeNull();

      // 3. Unavailable state
      inspectSpy.mockResolvedValueOnce({
        state: 'unavailable',
        currentBranch: undefined,
        message: 'Primary checkout is unavailable.',
      });
      await expect(sessionManager.finishSession(child.id, 'close', { preserveWorktree: true })).rejects.toThrow(
        /is not in a branch mismatch state \(current state: 'unavailable'\)/
      );
      expect(await repos.sessions.findById(child.id)).not.toBeNull();

      inspectSpy.mockRestore();
    });

    it('finishSession fails closed when termination or persistence fails during preserveWorktree', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent session',
      });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Child for fail-closed checks',
        workspace: 'new-worktree',
      });

      const inspectSpy = vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree').mockResolvedValue({
        state: 'mismatch',
        currentBranch: 'divergent-branch',
        isClean: true,
        message: 'Branch mismatch.',
      });

      // 1. Unverified runtime termination: stopSession fails
      const stopSpy = vi.spyOn(sessionManager as any, 'stopSession').mockRejectedValueOnce(new Error('Process termination failed'));
      await expect(sessionManager.finishSession(child.id, 'close', { preserveWorktree: true })).rejects.toThrow(
        'Process termination failed'
      );
      expect(await repos.sessions.findById(child.id)).not.toBeNull();

      // 2. Unverified persistence failure: contextStore.delete returns false
      const deleteContextSpy = vi.spyOn(contextStore, 'delete').mockResolvedValueOnce(false);
      await expect(sessionManager.finishSession(child.id, 'close', { preserveWorktree: true })).rejects.toThrow(
        /Failed to delete context file/
      );
      expect(await repos.sessions.findById(child.id)).not.toBeNull();

      inspectSpy.mockRestore();
      stopSpy.mockRestore();
      deleteContextSpy.mockRestore();
    });

    it.each(['rejected', 'unavailable', 'unknown-active', 'unknown-integrated'] as const)('rejects parent closure on %s inspection before a later dirty inspection can discard child work', async (failure) => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Inspection failure parent',
      });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Unverified dirty child',
        workspace: 'new-worktree',
      });
      const inspectionSpy = vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree');
      if (failure === 'rejected') {
        inspectionSpy.mockRejectedValueOnce(new Error('Temporary inspection failure'));
      } else if (failure === 'unavailable') {
        inspectionSpy.mockResolvedValueOnce({ state: 'unavailable', message: 'Temporary inspection failure' });
      } else {
        inspectionSpy.mockResolvedValueOnce({ state: failure === 'unknown-active' ? 'active' : 'integrated', currentBranch: child.branch });
      }
      inspectionSpy.mockResolvedValue({ state: 'active', currentBranch: child.branch, isClean: false });
      const finishSpy = vi.spyOn(sessionManager, 'finishSession');
      const discardSpy = vi.spyOn((sessionManager as any).gitService, 'discardManagedWorktreeChanges');
      const removeSpy = vi.spyOn((sessionManager as any).gitService, 'removeManagedWorktree');
      const deleteContextSpy = vi.spyOn(contextStore, 'delete');
      const deleteSessionSpy = vi.spyOn(repos.sessions, 'delete');

      await expect(sessionManager.deleteSession(parent.id, 'close-all-preserve-mismatched'))
        .rejects.toThrow(failure.startsWith('unknown-') ? 'require explicit finalization' : 'Temporary inspection failure');

      expect(inspectionSpy).toHaveBeenCalledOnce();
      expect(finishSpy).not.toHaveBeenCalled();
      expect(discardSpy).not.toHaveBeenCalled();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(deleteContextSpy).not.toHaveBeenCalled();
      expect(deleteSessionSpy).not.toHaveBeenCalled();
      expect(await repos.sessions.findById(parent.id)).not.toBeNull();
      expect(await repos.sessions.findById(child.id)).not.toBeNull();
      expect(await contextStore.load(parent.id)).not.toBeNull();
      expect(await contextStore.load(child.id)).not.toBeNull();
    });

    it.each(['late-before-stop', 'late-during-stop', 'unavailable', 'rejected'] as const)('blocks implicit child cleanup on %s post-stop changes or status failure', async (failure) => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude', task: 'Late write parent',
      });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id, task: 'Late write child', workspace: 'new-worktree',
      });
      const lateFile = join(child.worktreePath, 'late-write.txt');
      vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree')
        .mockResolvedValue({ state: 'active', currentBranch: child.branch, isClean: true });
      if (failure === 'late-before-stop') {
        vi.spyOn(sessionManager, 'inspectManagedWorktree').mockImplementationOnce(async () => {
          await mockHost.writeFile(lateFile, 'unconfirmed work');
          return { state: 'active', currentBranch: child.branch, isClean: true, message: 'Initial clean inspection' };
        });
      }
      const originalStop = sessionManager.stopSession.bind(sessionManager);
      const stopSpy = vi.spyOn(sessionManager, 'stopSession').mockImplementation(async (id) => {
        if (id === child.id && failure === 'late-during-stop') {
          await mockHost.writeFile(lateFile, 'unconfirmed work');
        }
        await originalStop(id);
      });
      const statusSpy = vi.spyOn(sessionManager, 'getGitStatus');
      if (failure === 'rejected') statusSpy.mockRejectedValue(new Error('Status read failed'));
      else statusSpy.mockResolvedValue({
        isClean: false, totalChanges: 1, unavailable: failure === 'unavailable',
      } as any);
      const discardSpy = vi.spyOn((sessionManager as any).gitService, 'discardManagedWorktreeChanges');
      const removeSpy = vi.spyOn((sessionManager as any).gitService, 'removeManagedWorktree');
      const deleteContextSpy = vi.spyOn(contextStore, 'delete');
      const deleteSessionSpy = vi.spyOn(repos.sessions, 'delete');

      await expect(sessionManager.deleteSession(parent.id, 'close-all-preserve-mismatched'))
        .rejects.toThrow(failure.startsWith('late-') ? 'has uncommitted changes' : 'could not be verified');

      expect(stopSpy).toHaveBeenCalledWith(child.id);
      expect(statusSpy).toHaveBeenCalledWith(child.id);
      const childStopCall = stopSpy.mock.calls.findIndex(([id]) => id === child.id);
      const childStatusCall = statusSpy.mock.calls.findIndex(([id]) => id === child.id);
      expect(statusSpy.mock.invocationCallOrder[childStatusCall])
        .toBeGreaterThan(stopSpy.mock.invocationCallOrder[childStopCall]);
      expect(discardSpy).not.toHaveBeenCalled();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(deleteContextSpy).not.toHaveBeenCalled();
      expect(deleteSessionSpy).not.toHaveBeenCalled();
      expect(await repos.sessions.findById(parent.id)).not.toBeNull();
      expect(await repos.sessions.findById(child.id)).not.toBeNull();
      expect(await contextStore.load(child.id)).not.toBeNull();
      if (failure.startsWith('late-')) {
        expect((await mockHost.readFileRaw(lateFile, 1024)).toString()).toBe('unconfirmed work');
      }
    });

    it.each(['implicit-clean', 'explicit-dirty'] as const)('allows %s child closure under its existing confirmation contract', async (mode) => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation', projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude', task: 'Confirmed close parent',
      });
      const child = await sessionManager.createChildSession({
        parentSessionId: parent.id, task: 'Confirmed close child', workspace: 'new-worktree',
      });
      vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree')
        .mockResolvedValue({ state: 'active', currentBranch: child.branch, isClean: mode === 'implicit-clean' });
      const statusSpy = vi.spyOn(sessionManager, 'getGitStatus')
        .mockResolvedValue({ isClean: mode === 'implicit-clean', totalChanges: mode === 'implicit-clean' ? 0 : 1 } as any);
      const discardSpy = vi.spyOn((sessionManager as any).gitService, 'discardManagedWorktreeChanges');
      if (mode === 'implicit-clean') {
        await expect(sessionManager.deleteSession(parent.id, 'close-all')).resolves.toBe(true);
        expect(statusSpy).toHaveBeenCalledWith(child.id);
      } else {
        await expect(sessionManager.finishSession(child.id, 'close', { stashChanges: false }, 'ui'))
          .resolves.toEqual({ action: 'close', removed: true });
        expect(statusSpy).not.toHaveBeenCalled();
      }
      expect(discardSpy).toHaveBeenCalledOnce();
      expect(await repos.sessions.findById(child.id)).toBeNull();
    });

    it('reconcileChildrenForParentRemoval rejects close-all-preserve-mismatched when an ordinary sibling is dirty', async () => {
      await enableManagedWorktrees();
      const parent = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Parent session',
      });
      const child1 = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Mismatched child',
        workspace: 'new-worktree',
      });
      const child2 = await sessionManager.createChildSession({
        parentSessionId: parent.id,
        task: 'Dirty sibling child',
        workspace: 'new-worktree',
      });

      const inspectSpy = vi.spyOn((sessionManager as any).gitService, 'inspectManagedWorktree').mockImplementation(async (_host, identity: any) => {
        if (identity.worktreePath === child1.worktreePath) {
          return {
            state: 'mismatch',
            currentBranch: 'divergent-feature',
            isClean: true,
            message: 'Branch mismatch',
          };
        }
        return {
          state: 'active',
          currentBranch: identity.branch,
          isClean: false, // ordinary child is dirty
          message: 'Worktree has uncommitted changes',
        };
      });

      await expect(sessionManager.deleteSession(parent.id, 'close-all-preserve-mismatched')).rejects.toThrow(
        /Ordinary dirty siblings require explicit finalization/
      );

      // Sibling and parent are NOT deleted
      expect(await repos.sessions.findById(child2.id)).not.toBeNull();
      expect(await repos.sessions.findById(parent.id)).not.toBeNull();

      inspectSpy.mockRestore();
    });
  });

  describe('Default shell harness support', () => {
    it('creates a session with the default interactive shell harness and falls back to host shell', async () => {
      // Save default shell agent for host
      await repos.agents.save({
        id: 'dev-workstation:shell',
        name: 'Interactive Shell (Development Workstation)',
        harness: 'shell',
        command: 'bash',
        argsTemplate: [],
      });

      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:shell',
        task: 'Interactive terminal session',
      });

      expect(session).toBeDefined();
      expect(session.agentId).toBe('dev-workstation:shell');
      expect(session.status).toBe('working');

      const context = await contextStore.load(session.id);
      expect(context).not.toBeNull();
      expect(context?.harness.id).toBe('dev-workstation:shell');
      expect(context?.harness.name).toBe('Interactive Shell (Development Workstation)');
      expect(context?.harness.command).toBe('bash');

      // Verify tmux persistent session was created
      const tmuxCommand = mockHost.executedCommands.find(({ command }) =>
        command.includes('tmux new-session') && command.includes(session.tmuxSessionName)
      );
      expect(tmuxCommand).toBeDefined();
    });

    it('falls back to POSIX sh for a remote SSH-backed server loaded only from repos.servers', async () => {
      // Create server in DB only (not in catalog)
      await repos.servers.save({
        id: 'remote-db-only',
        name: 'Remote DB-only Server',
        host: 'remote.example.test',
        sshPort: 22,
        enabled: true,
      });

      await repos.projects.save({
        id: 'remote-db-only:my-proj',
        serverId: 'remote-db-only',
        name: 'Remote Project',
        rootPath: '/remote/workspace/proj',
      });

      // Default shell agent in DB with no command specified or empty
      await repos.agents.save({
        id: 'remote-db-only:shell',
        name: 'Interactive Shell (Remote DB-only Server)',
        harness: 'shell',
        command: '',
      });

      const sshManager = new SessionManager({
        repositories: repos,
        catalogManager: catManager,
        contextStore,
        ptyBroker,
      });
      expect(await sshManager.getHostAdapter('remote-db-only')).toBeInstanceOf(SSHHostAdapter);
      await sshManager.dispose();

      const remoteMockHost = new MockHostAdapter('remote-db-only', ['/remote/workspace/proj']);
      // Point sessionManager to return remoteMockHost for remote-db-only
      const prevFactory = (sessionManager as any).customHostFactory;
      (sessionManager as any).customHostFactory = async (serverId: string) => {
        if (serverId === 'remote-db-only') return remoteMockHost;
        return prevFactory ? prevFactory(serverId) : mockHost;
      };

      const session = await sessionManager.createSession({
        serverId: 'remote-db-only',
        projectId: 'remote-db-only:my-proj',
        agentId: 'remote-db-only:shell',
        task: 'Remote terminal task',
      });

      expect(session).toBeDefined();
      const context = await contextStore.load(session.id);
      expect(context?.harness.command).toBe('sh');

      const tmuxCommand = remoteMockHost.executedCommands.find(({ command }) =>
        command.includes('tmux new-session')
      );
      expect(tmuxCommand).toBeDefined();
    });

    it('captures active session layout topology, detects agent session id, and persists it', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Layout capture test',
      });

      mockHost.customRules.push({
        pattern: 'tmux has-session',
        response: { stdout: '', stderr: '', exitCode: 0 },
      });
      mockHost.customRules.push({
        pattern: 'tmux list-windows',
        response: {
          stdout: '0:::1:::c625,260x56,0,0,8:::code\n',
          stderr: '',
          exitCode: 0,
        },
      });
      mockHost.customRules.push({
        pattern: 'tmux list-panes -s',
        response: {
          stdout: '0:::0:::1:::/workspace/spawnea/src:::editor\n0:::1:::0:::/workspace/spawnea/docs:::notes\n',
          stderr: '',
          exitCode: 0,
        },
      });
      mockHost.customRules.push({
        pattern: 'tmux capture-pane',
        response: {
          stdout: 'Claude Code Assistant\nclaude resume 0192-task20-resurrect\nReady for input.\n',
          stderr: '',
          exitCode: 0,
        },
      });

      const topology = await sessionManager.saveSessionLayout(session.id);
      expect(topology.sessionName).toBe(session.tmuxSessionName);
      expect(topology.windows).toHaveLength(1);
      expect(topology.windows[0].panes).toHaveLength(2);
      expect(topology.windows[0].panes[1].cwd).toBe('/workspace/spawnea/docs');
      expect(topology.agentSessionId).toBe('0192-task20-resurrect');

      const inDb = await repos.sessions.findById(session.id);
      expect(inDb?.agentSessionId).toBe('0192-task20-resurrect');
      expect(inDb?.savedTopology?.windows).toHaveLength(1);

      const inContext = await contextStore.load(session.id);
      expect(inContext?.agentSessionId).toBe('0192-task20-resurrect');
      expect(inContext?.savedTopology?.windows[0].panes[0].cwd).toBe('/workspace/spawnea/src');
    });

    it('sanitizes sensitive physical paths and preserves safe locators in window names and pane titles', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Sensitive sanitize test',
      });

      const physicalRoot = '/tmp/secrets/physical-root';
      const persistedRoot = 'catalog-project://dev-workstation/spawnea';
      await repos.sessions.update(session.id, {
        worktreePath: persistedRoot,
      });

      vi.spyOn(sessionManager as any, 'resolveSessionWorktreePath').mockResolvedValueOnce({
        value: physicalRoot,
        sensitive: true,
        release: vi.fn(),
      });

      vi.spyOn((sessionManager as any).tmuxManager, 'captureSessionTopology').mockResolvedValueOnce({
        savedAt: new Date(),
        sessionName: session.tmuxSessionName,
        windows: [
          {
            index: 0,
            name: `${physicalRoot}`,
            active: true,
            panes: [
              {
                windowIndex: 0,
                paneIndex: 0,
                cwd: `${physicalRoot}/packages/core`,
                title: `${physicalRoot}`,
                active: true,
              },
            ],
          },
          {
            index: 1,
            name: '/unrelated/secret/path',
            active: false,
            panes: [
              {
                windowIndex: 1,
                paneIndex: 0,
                cwd: physicalRoot,
                title: '/another/unrelated/path',
                active: true,
              },
            ],
          },
        ],
      });

      const topology = await sessionManager.saveSessionLayout(session.id);
      // Window 0 had name physicalRoot -> sanitized to persistedRoot
      expect(topology.windows[0].name).toBe(persistedRoot);
      // Pane cwd under physicalRoot -> sanitized with persistedRoot
      expect(topology.windows[0].panes[0].cwd).toBe(`${persistedRoot}/packages/core`);
      // Pane title in Window 0 had physicalRoot -> sanitized to persistedRoot
      expect(topology.windows[0].panes[0].title).toBe(persistedRoot);
      // Window 1 had unrelated path with slashes -> sanitized to fallback "1"
      expect(topology.windows[1].name).toBe('1');
      // Pane in Window 1 had unrelated title with slashes -> sanitized to undefined
      expect(topology.windows[1].panes[0].title).toBeUndefined();
    });

    it('reports a partial save when the context file cannot be updated', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Partial save test',
      });
      mockHost.customRules.push(
        { pattern: 'tmux has-session', response: { stdout: '', stderr: '', exitCode: 0 } },
        { pattern: 'tmux list-windows', response: { stdout: '0:::1:::c625,260x56,0,0,8:::code\n', stderr: '', exitCode: 0 } },
        { pattern: 'tmux list-panes -s', response: { stdout: '0:::0:::1:::/workspace/spawnea/src:::editor\n', stderr: '', exitCode: 0 } },
        { pattern: 'tmux capture-pane', response: { stdout: '', stderr: '', exitCode: 0 } }
      );
      vi.spyOn(contextStore, 'load').mockResolvedValue({ sessionId: session.id } as any);
      vi.spyOn(contextStore, 'update').mockRejectedValue(new Error('disk full'));

      await expect(sessionManager.saveSessionLayout(session.id)).rejects.toThrow('context file could not be updated');
    });

    it('rejects saveSessionLayout while session is creating, resurrecting, stopping, or already saving', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Save guards test',
      });

      (sessionManager as any).creatingSessionIds.add(session.id);
      await expect(sessionManager.saveSessionLayout(session.id)).rejects.toThrow('currently being created');
      (sessionManager as any).creatingSessionIds.delete(session.id);

      (sessionManager as any).resurrectingSessionIds.add(session.id);
      await expect(sessionManager.saveSessionLayout(session.id)).rejects.toThrow('currently being resurrected');
      (sessionManager as any).resurrectingSessionIds.delete(session.id);

      (sessionManager as any).finalizingParents.add(session.id);
      await expect(sessionManager.saveSessionLayout(session.id)).rejects.toThrow('currently being finalized');
      (sessionManager as any).finalizingParents.delete(session.id);

      (sessionManager as any).stoppingSessionIds.add(session.id);
      await expect(sessionManager.saveSessionLayout(session.id)).rejects.toThrow('currently being stopped');
      (sessionManager as any).stoppingSessionIds.delete(session.id);

      (sessionManager as any).savingLayoutSessionIds.add(session.id);
      await expect(sessionManager.saveSessionLayout(session.id)).rejects.toThrow('layout is already being saved');
      await expect(sessionManager.stopSession(session.id)).rejects.toThrow('layout is currently being saved');
      await expect(sessionManager.deleteSession(session.id)).rejects.toThrow('layout is currently being saved');
      await expect(sessionManager.resurrectSession(session.id)).rejects.toThrow('layout is currently being saved');
      (sessionManager as any).savingLayoutSessionIds.delete(session.id);
    });

    it('resurrects an absent tmux session at saved topology paths and transitions status to idle', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Resurrection test',
      });

      // Update session with saved topology and mark done/disconnected
      await repos.sessions.update(session.id, {
        status: 'done',
        savedTopology: {
          savedAt: new Date(),
          sessionName: session.tmuxSessionName,
          windows: [
            {
              index: 0,
              name: 'main',
              active: true,
              panes: [
                {
                  windowIndex: 0,
                  paneIndex: 0,
                  cwd: '/workspace/spawnea/feature',
                  active: true,
                },
              ],
            },
          ],
        },
      });
      await contextStore.updateStatus(session.id, 'done');

      // Tmux session has died on host
      mockHost.directories.add('/workspace/spawnea/feature');
      mockHost.customRules.push({
        pattern: 'tmux has-session',
        response: { stdout: '', stderr: 'session not found', exitCode: 1 },
      });

      const executedCommands: string[] = [];
      mockHost.customRules.push({
        pattern: 'tmux new-session',
        response: (cmd) => {
          executedCommands.push(cmd);
          return { stdout: '', stderr: '', exitCode: 0 };
        },
      });

      const resurrected = await sessionManager.resurrectSession(session.id);
      expect(resurrected.status).toBe('idle');

      const inDb = await repos.sessions.findById(session.id);
      expect(inDb?.status).toBe('idle');

      const inContext = await contextStore.load(session.id);
      expect(inContext?.status).toBe('idle');

      expect(executedCommands.some((c) => c.includes("tmux new-session -d -s") && c.includes("'/workspace/spawnea/feature'"))).toBe(true);
    });

    it('preserves window identities by positional mapping when multiple windows share the same name', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Duplicate window name test',
      });

      // Save topology with 2 windows having identical name 'shell'
      const originalTopology: SessionTopologySnapshot = {
        savedAt: new Date(),
        sessionName: session.tmuxSessionName,
        windows: [
          {
            index: 0,
            name: 'shell',
            active: true,
            panes: [{ windowIndex: 0, paneIndex: 0, cwd: '/workspace/spawnea', active: true }],
          },
          {
            index: 1,
            name: 'shell',
            active: false,
            panes: [{ windowIndex: 1, paneIndex: 0, cwd: '/workspace/spawnea', active: true }],
          },
        ],
      };
      await repos.sessions.update(session.id, {
        status: 'done',
        savedTopology: originalTopology,
      });

      // Mock tmux resurrection returning translated topology with shifted indices (e.g. 1 and 2)
      vi.spyOn((sessionManager as any).tmuxManager, 'resurrectSession').mockResolvedValueOnce({
        success: true,
        sessionName: session.tmuxSessionName,
        translatedTopology: {
          savedAt: new Date(),
          sessionName: session.tmuxSessionName,
          windows: [
            {
              index: 1,
              name: 'shell',
              active: true,
              panes: [{ windowIndex: 1, paneIndex: 1, cwd: '/workspace/spawnea', active: true }],
            },
            {
              index: 2,
              name: 'shell',
              active: false,
              panes: [{ windowIndex: 2, paneIndex: 2, cwd: '/workspace/spawnea', active: true }],
            },
          ],
        },
      });

      await sessionManager.resurrectSession(session.id);

      const updated = await repos.sessions.findById(session.id);
      expect(updated?.savedTopology?.windows[0].index).toBe(1);
      expect(updated?.savedTopology?.windows[0].panes[0].windowIndex).toBe(1);
      expect(updated?.savedTopology?.windows[0].panes[0].paneIndex).toBe(1);
      expect(updated?.savedTopology?.windows[1].index).toBe(2);
      expect(updated?.savedTopology?.windows[1].panes[0].windowIndex).toBe(2);
      expect(updated?.savedTopology?.windows[1].panes[0].paneIndex).toBe(2);
    });

    it('rejects resurrecting an active session with status working', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Active resurrect test',
      });
      await repos.sessions.updateStatus(session.id, 'working');
      await expect(sessionManager.resurrectSession(session.id)).rejects.toThrow('Cannot resurrect active');
    });

    it('rejects resurrecting a disconnected session', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Disconnected resurrect test',
      });
      await repos.sessions.updateStatus(session.id, 'disconnected');
      await expect(sessionManager.resurrectSession(session.id)).rejects.toThrow('Cannot resurrect active or disconnected session');
    });

    it('resurrects an error session and transitions status to idle', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Error resurrect test',
      });
      await repos.sessions.updateStatus(session.id, 'error');
      await contextStore.updateStatus(session.id, 'error');

      mockHost.customRules.push({
        pattern: 'tmux has-session',
        response: { stdout: '', stderr: 'session not found', exitCode: 1 },
      });
      mockHost.customRules.push({
        pattern: 'tmux new-session',
        response: { stdout: '', stderr: '', exitCode: 0 },
      });

      const resurrected = await sessionManager.resurrectSession(session.id);
      expect(resurrected.status).toBe('idle');

      const inDb = await repos.sessions.findById(session.id);
      expect(inDb?.status).toBe('idle');
    });

    it('recovers session to idle when tmux session already exists with no dead panes', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Already running resurrect test',
      });
      await repos.sessions.updateStatus(session.id, 'error');
      await contextStore.updateStatus(session.id, 'error');

      mockHost.customRules.push({
        pattern: 'tmux has-session',
        response: { stdout: '', stderr: '', exitCode: 0 },
      });
      mockHost.customRules.push({
        pattern: 'tmux list-panes',
        response: { stdout: '0:::0:::0\n', stderr: '', exitCode: 0 },
      });

      const res = await sessionManager.resurrectSession(session.id);
      expect(res.status).toBe('idle');

      const inDb = await repos.sessions.findById(session.id);
      expect(inDb?.status).toBe('idle');
    });

    it('prevents session removal while resurrection is in progress', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Removal guard test',
      });
      await repos.sessions.updateStatus(session.id, 'done');

      let resolveHost: () => void = () => {};
      const hostWait = new Promise<void>((r) => { resolveHost = r; });

      mockHost.customRules.push({
        pattern: 'tmux has-session',
        response: async () => {
          await hostWait;
          return { stdout: '', stderr: '', exitCode: 0 };
        },
      });

      const resurrectPromise = sessionManager.resurrectSession(session.id);

      // Attempt to delete session while resurrection is in flight
      await expect(sessionManager.deleteSession(session.id)).rejects.toThrow('currently being resurrected');

      resolveHost();
      await resurrectPromise;
    });

    it('skips reconciling a session while resurrection is in progress', async () => {
      const session = await sessionManager.createSession({
        serverId: 'dev-workstation',
        projectId: 'dev-workstation:spawnea',
        agentId: 'dev-workstation:claude',
        task: 'Reconciliation resurrection guard test',
      });
      await repos.sessions.updateStatus(session.id, 'done');

      let resolveHost: () => void = () => {};
      const hostWait = new Promise<void>((r) => { resolveHost = r; });

      mockHost.customRules.push({
        pattern: 'tmux has-session',
        response: async () => {
          await hostWait;
          return { stdout: '', stderr: '', exitCode: 0 };
        },
      });

      const resurrectPromise = sessionManager.resurrectSession(session.id);

      // Reconcile should skip because session is in resurrectingSessionIds
      const reconciled = await sessionManager.reconcileSession(session.id);
      expect(reconciled.id).toBe(session.id);

      resolveHost();
      await resurrectPromise;
    });
  });

  it('deletes persisted snapshot, turns, and turn request metadata when a session is deleted or forgotten locally', async () => {
    const session = await sessionManager.createSession({
      serverId: 'dev-workstation',
      projectId: 'dev-workstation:spawnea',
      agentId: 'dev-workstation:claude',
      task: 'Cascade delete persistence test',
    });

    await repos.sessionHistory!.upsertSnapshot({
      sessionId: session.id,
      output: 'saved screen',
      items: [{ id: 'item-1', role: 'agent', text: 'saved screen', source: 'screen' }],
    });
    await repos.sessionHistory!.saveTurn({
      id: 'turn-del-1',
      sessionId: session.id,
      harness: 'claude',
      prompt: 'hi',
      output: 'bye',
      outputGeneration: 1,
      baseOffset: 0,
      version: 1,
      status: 'completed',
      observedWorking: true,
      outputChanges: 1,
      promptDelimiterPairs: 0,
    });
    await repos.sessionHistory!.saveTurnRequest({
      sessionId: session.id,
      clientRequestId: 'req-del-1',
      turnId: 'turn-del-1',
      fingerprintHash: '0'.repeat(64),
      delivered: true,
      deliveryMethod: 'tmux',
      deliveryStatus: 'delivered',
    });

    await sessionManager.forgetSessionLocally(session.id);

    expect(await repos.sessionHistory!.findSnapshotBySessionId(session.id)).toBeNull();
    expect(await repos.sessionHistory!.findTurnById('turn-del-1')).toBeNull();
    expect(await repos.sessionHistory!.findTurnRequest(session.id, 'req-del-1')).toBeNull();
  });
});
