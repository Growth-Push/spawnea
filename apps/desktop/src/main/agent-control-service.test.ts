import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, createRepositories, type Repositories } from '@spawnea/db';
import { createLogger, type OperationalCatalog, type Session } from '@spawnea/domain';
import { AgentControlService, STABLE_SCREEN_COMPLETION_MS } from './agent-control-service.js';
import { createControlOperations } from './control-operations.js';
import { pollTurn } from '../cli/commands.js';
import type { ControlCliClient } from '../cli/client.js';
import type { SessionManager } from './session-manager.js';
import { PromptSubmissionError } from '@spawnea/hosts';

describe('AgentControlService', () => {
  let database: ReturnType<typeof createDatabase>;
  let repositories: Repositories;
  let createdCount: number;
  let sessionManager: {
    createSession: ReturnType<typeof vi.fn>;
    renameSession: ReturnType<typeof vi.fn>;
    inspectManagedWorktree: ReturnType<typeof vi.fn>;
    finishSession: ReturnType<typeof vi.fn>;
    closeSharedChildSession: ReturnType<typeof vi.fn>;
    createChildSession: ReturnType<typeof vi.fn>;
    sendPrompt: ReturnType<typeof vi.fn>;
    captureSessionTerminal: ReturnType<typeof vi.fn>;
    getGitStatus: ReturnType<typeof vi.fn>;
    deleteSession: ReturnType<typeof vi.fn>;
    stopSession: ReturnType<typeof vi.fn>;
    isWorktreeRemovalRecorded: ReturnType<typeof vi.fn>;
  };
  let service: AgentControlService;
  let terminalOutput: string;

  const session = (id: string, overrides: Partial<Session> = {}): Session => ({
    id,
    name: `Session ${id}`,
    serverId: 'host-1',
    projectId: 'project-1',
    agentId: 'agent-1',
    task: `Task ${id}`,
    worktreePath: `/repo/worktrees/${id}`,
    branch: `spawnea/${id}`,
    baseBranch: 'main',
    managedWorktree: true,
    tmuxSessionName: `spawnea-${id}`,
    status: 'working',
    createdAt: new Date('2026-08-27T10:00:00.000Z'),
    lastActivityAt: new Date('2026-08-27T10:01:00.000Z'),
    ...overrides,
  });

  const localCatalog = (): OperationalCatalog => ({
    version: 1,
    hosts: {
      'local-1': {
        id: 'local-1',
        name: 'Local',
        enabled: true,
        projects: {
          project: {
            id: 'project', name: 'Local project', path: '/repo', enabled: true,
          },
          disabled: {
            id: 'disabled', name: 'Disabled project', path: '/disabled', enabled: false,
          },
        },
        harnesses: {
          codex: {
            id: 'codex', name: 'Local Codex', command: 'codex', args: [], enabled: true,
          },
          disabled: {
            id: 'disabled', name: 'Disabled harness', command: 'disabled', args: [], enabled: false,
          },
        },
      },
    },
  });

  beforeEach(async () => {
    database = createDatabase({ path: ':memory:', migrate: true });
    repositories = createRepositories(database.db);
    await repositories.servers.save({
      id: 'host-1', name: 'Local host', host: 'user:secret@example.test', sshPort: 22, enabled: true,
    });
    await repositories.projects.save({
      id: 'project-1', serverId: 'host-1', name: 'Spawnea', rootPath: '/repo', baseBranch: 'main',
    });
    await repositories.agents.save({
      id: 'agent-1', name: 'Codex', harness: 'codex', command: 'codex',
    });
    await repositories.sessions.save(session('existing'));
    createdCount = 0;
    terminalOutput = 'Codex ready';
    sessionManager = {
      createSession: vi.fn(async (input) => {
        if (input.task === 'fail') throw new Error('Host unavailable');
        createdCount += 1;
        return session(`created-${createdCount}`, { task: input.task, name: input.task });
      }),
      renameSession: vi.fn(async (sessionId: string, title: string) => {
        const existing = await repositories.sessions.findById(sessionId);
        if (!existing) throw new Error(`Session '${sessionId}' not found`);
        return { ...existing, name: title.trim() };
      }),
      inspectManagedWorktree: vi.fn().mockResolvedValue({
        state: 'active', currentBranch: 'spawnea/existing', message: 'Ready',
      }),
      finishSession: vi.fn().mockResolvedValue({ action: 'close', removed: true }),
      closeSharedChildSession: vi.fn().mockResolvedValue({ action: 'close', removed: true, workspacePreserved: true }),
      createChildSession: vi.fn(async (input, source) => {
        createdCount += 1;
        const parent = input.parentSessionId ? await repositories.sessions.findById(input.parentSessionId) : null;
        const childSession = session(`child-${createdCount}`, {
          task: input.task,
          name: input.name || input.task,
          parentSessionId: input.parentSessionId,
          childAlias: `child-${createdCount}`,
          status: 'starting',
          creationSource: source,
          agentId: input.agentId || parent?.agentId || 'agent-1',
        });
        await repositories.sessions.save(childSession);
        return childSession;
      }),
      sendPrompt: vi.fn(async (_sessionId: string, _prompt: string) => ({
        delivered: true,
        deliveryMethod: 'pty' as const,
      })),
      captureSessionTerminal: vi.fn(async () => terminalOutput),
      getGitStatus: vi.fn().mockResolvedValue({ isClean: true }),
      deleteSession: vi.fn().mockResolvedValue(true),
      stopSession: vi.fn().mockResolvedValue(undefined),
      isWorktreeRemovalRecorded: vi.fn().mockResolvedValue(false),
    };
    service = new AgentControlService({
      repositories,
      sessionManager: sessionManager as unknown as SessionManager,
      logger: createLogger('AgentControlServiceTest'),
    });
  });

  afterEach(() => database.close());

  it('retains partial delivery and prevents both retry duplication and a new overlapping prompt', async () => {
    sessionManager.sendPrompt.mockRejectedValueOnce(new PromptSubmissionError('pty'));
    const input = { target: 'existing', clientRequestId: 'partial', prompt: 'Review' };
    const first = await service.sendPrompt(input);
    expect(first).toMatchObject({ delivered: false, status: 'unknown' });
    expect(first.message).toContain('do not resend');
    await expect(service.sendPrompt(input)).resolves.toMatchObject({ turnId: first.turnId, replayed: true, delivered: false });
    await repositories.sessions.updateStatus('existing', 'working');
    await expect(service.sendPrompt({ ...input, clientRequestId: 'new' })).rejects.toThrow('open turn');
    expect(sessionManager.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it('allows confirmed terminal evidence to resolve an uncertain submission', async () => {
    sessionManager.sendPrompt.mockRejectedValueOnce(new PromptSubmissionError('pty'));
    const sent = await service.sendPrompt({ target: 'existing', clientRequestId: 'uncertain-response', prompt: 'Review' });
    terminalOutput += '\n<<<SPAWNEA_RESPONSE_BEGIN>>>Done<<<SPAWNEA_RESPONSE_END>>>';
    await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({ status: 'completed', extraction: 'delimited' });
  });

  it('allows regular response output and idle status to resolve an uncertain submission without delimiters', async () => {
    sessionManager.sendPrompt.mockRejectedValueOnce(new PromptSubmissionError('pty'));
    const sent = await service.sendPrompt({ target: 'existing', clientRequestId: 'uncertain-regular', prompt: 'Review' });
    terminalOutput = 'Codex ready\n› Review\nHere are the review findings:\n- Finding 1\n› Ask Codex to do anything';
    await repositories.sessions.updateStatus('existing', 'idle');
    const result = await service.getTurn({ turnId: sent.turnId });
    expect(result.status).toBe('completed');
    expect(result.output).toContain('Here are the review findings:');
  });

  it('preserves authoritative session error even when pane retains working text', async () => {
    const sent = await service.sendPrompt({ target: 'existing', prompt: 'Run task' });
    terminalOutput = 'Codex ready\n› Run task\n• Working (5s • esc to interrupt)';
    await repositories.sessions.updateStatus('existing', 'error');
    const result = await service.getTurn({ turnId: sent.turnId });
    expect(result.status).toBe('failed');
  });

  it('fails a Grok turn on a current provider retry without reopening it after recovery', async () => {
    await repositories.agents.save({ id: 'agent-1', name: 'Grok', harness: 'grok', command: 'grok' });
    const sent = await service.sendPrompt({ target: 'existing', prompt: 'Run task' });
    terminalOutput = 'Server error (500) | Retrying (attempt 7)... 42s\n│ ⠋ │\nCtrl+c:cancel';
    await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({ status: 'failed' });

    terminalOutput = 'The response succeeded.\nWorked for 48s\n│ ❯ │';
    await repositories.sessions.updateStatus('existing', 'idle');
    await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({ status: 'failed' });
    expect(sessionManager.stopSession).not.toHaveBeenCalled();
  });

  it('reads Agent Context without refreshing live turn state', async () => {
    const sent = await service.sendPrompt({ target: 'existing', prompt: 'Review' });
    terminalOutput += '\nCaptured result';
    const captured = await service.getTurn({ turnId: sent.turnId, outputMode: 'raw' });
    sessionManager.captureSessionTerminal.mockClear();
    terminalOutput += '\nNot captured yet';
    const viewed = await service.getAgentContextTurn('existing', sent.turnId, 'raw');
    expect(viewed.output).toBe(captured.output);
    expect(viewed.version).toBe(captured.version);
    expect(sessionManager.captureSessionTerminal).not.toHaveBeenCalled();
  });

  it('delivers prompts to the authenticated root or a child alias and rejects unrelated sessions', async () => {
    await repositories.servers.save({ id: 'host-1', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
    await repositories.sessions.save(session('child', { parentSessionId: 'existing', childAlias: 'child-1' }));
    await repositories.sessions.save(session('unrelated'));
    const injectedIdentity = await service.createScopedControl('existing');
    const childTurn = await injectedIdentity.sendPrompt({ target: 'child-1', prompt: 'Review', clientRequestId: 'alias' });
    await expect(injectedIdentity.getTurn({ turnId: childTurn.turnId })).resolves.toMatchObject({ sessionId: 'child' });
    await expect(injectedIdentity.sendPrompt({ target: 'existing', prompt: 'Continue', clientRequestId: 'root' }))
      .rejects.toThrow('outside');
    await expect(injectedIdentity.sendPrompt({ target: 'unrelated', prompt: 'Review' })).rejects.toThrow('outside');
    await expect(injectedIdentity.sendPrompt({ target: 'child', parentSession: 'other', prompt: 'Review' })).rejects.toThrow('outside');

    const bootstrapBound = await service.createScopedControl('existing', { allowRootPrompts: true });
    const rootTurn = await bootstrapBound.sendPrompt({ target: 'existing', prompt: 'Continue', clientRequestId: 'root' });
    await expect(bootstrapBound.getTurn({ turnId: rootTurn.turnId })).resolves.toMatchObject({ sessionId: 'existing' });
    await expect(injectedIdentity.getTurn({ turnId: rootTurn.turnId })).rejects.toThrow('outside');

    const unrelatedTurn = await service.sendPrompt({ target: 'unrelated', prompt: 'Private work' });
    await expect(injectedIdentity.getTurn({ turnId: unrelatedTurn.turnId })).rejects.toThrow('outside');
    await expect(service.createScopedControl('child')).rejects.toThrow('not an active local root');
  });

  it('revokes an existing control connection when its root is no longer active', async () => {
    await repositories.servers.save({ id: 'host-1', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
    const scoped = await service.createScopedControl('existing');
    await repositories.sessions.save(session('existing', { status: 'done' }));
    await expect(scoped.getState()).rejects.toThrow('not an active local root');
    await expect(scoped.listSessions()).rejects.toThrow('not an active local root');
    await expect(scoped.inspectWorktree('existing')).rejects.toThrow('not an active local root');
  });

  it('keeps a successful close queryable after the child is removed', async () => {
    await repositories.servers.save({ id: 'host-1', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
    await repositories.sessions.save(session('child', { parentSessionId: 'existing', status: 'idle' }));
    sessionManager.finishSession.mockImplementationOnce(async () => {
      await repositories.sessions.delete('child');
      return { action: 'close', removed: true };
    });
    const scoped = await service.createScopedControl('existing');
    const result = await scoped.requestFinalization({ clientRequestId: 'close', sessionId: 'child', action: 'close', dirtyChanges: 'stash', confirmation: 'llm-validated' });
    await expect(scoped.getFinalizationRequest(result.id)).resolves.toMatchObject({ status: 'completed', result: { removed: true } });
  });

  it('requires human approval for scoped discard even with LLM validation', async () => {
    await repositories.servers.save({ id: 'host-1', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
    await repositories.sessions.save(session('child', { parentSessionId: 'existing', status: 'idle' }));
    const scoped = await service.createScopedControl('existing');
    await expect(scoped.requestFinalization({ clientRequestId: 'discard', sessionId: 'child', action: 'close', dirtyChanges: 'discard', confirmation: 'llm-validated' }))
      .resolves.toMatchObject({ mode: 'ui-confirmation', status: 'pending' });
    expect(sessionManager.finishSession).not.toHaveBeenCalled();
  });

  it('lists versioned state without exposing host connection targets or credentials', async () => {
    service.setUiState({ activeSessionId: 'existing', activeTab: 'diff' });
    const state = await service.getState();

    expect(state.apiVersion).toBe('v1');
    expect(state.sessions[0]).toMatchObject({
      id: 'existing',
      host: { id: 'host-1', name: 'Local host' },
      project: { id: 'project-1', name: 'Spawnea' },
      active: true,
      activeTab: 'diff',
      creationSource: 'ui',
    });
    expect(JSON.stringify(state)).not.toContain('example.test');
    expect(JSON.stringify(state)).not.toContain('secret');
  });

  it('exposes only local creation choices during bootstrap', async () => {
    await repositories.servers.save({ id: 'local-1', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
    await repositories.servers.save({
      id: 'ssh-loopback', name: 'SSH loopback', host: 'localhost', sshPort: 22,
      sshConfigAlias: 'local-through-ssh', enabled: true,
    });
    await repositories.projects.save({
      id: 'local-1:project', serverId: 'local-1', name: 'Local project', rootPath: '/private/local/path', baseBranch: 'main',
    });
    await repositories.projects.save({
      id: 'ssh-project', serverId: 'ssh-loopback', name: 'SSH project', rootPath: '/private/ssh/path', baseBranch: 'main',
    });
    await repositories.projects.save({
      id: 'local-1:disabled', serverId: 'local-1', name: 'Disabled project', rootPath: '/private/disabled', baseBranch: 'main',
    });
    await repositories.agents.save({
      id: 'local-1:codex', name: 'Local Codex', harness: 'codex', command: '/private/bin/codex',
    });
    await repositories.agents.save({
      id: 'local-1:disabled', name: 'Disabled harness', harness: 'disabled', command: '/private/bin/disabled',
    });
    service = new AgentControlService({
      repositories,
      sessionManager: sessionManager as unknown as SessionManager,
      logger: createLogger('AgentControlServiceTest'),
      getActiveCatalog: localCatalog,
    });
    const bootstrap = service.createBootstrapControl();

    const state = await bootstrap.getState();

    expect(state).toEqual({
      apiVersion: 'v1',
      mode: 'bootstrap',
      hosts: [{ id: 'local-1', name: 'Local' }],
      projects: [{ id: 'local-1:project', name: 'Local project', hostId: 'local-1', baseBranch: 'main' }],
      harnesses: [
        { id: 'agent-1', name: 'Codex' },
        { id: 'local-1:codex', name: 'Local Codex' },
      ],
    });
    expect(JSON.stringify(state)).not.toContain('/private/');
    expect(JSON.stringify(state)).not.toContain('existing');
    expect(JSON.stringify(state)).not.toContain('example.test');
    expect(JSON.stringify(state)).not.toContain('ssh-loopback');
    expect(JSON.stringify(state)).not.toContain('SSH project');
    expect(JSON.stringify(state)).not.toContain('Disabled harness');
    expect(JSON.stringify(state)).not.toContain('Disabled project');
  });

  it('rejects root creation with a disabled catalog project without starting a session', async () => {
    await repositories.servers.save({ id: 'local-1', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
    await repositories.projects.save({
      id: 'local-1:disabled', serverId: 'local-1', name: 'Disabled project', rootPath: '/repo', baseBranch: 'main',
    });
    service = new AgentControlService({
      repositories,
      sessionManager: sessionManager as unknown as SessionManager,
      logger: createLogger('AgentControlServiceTest'),
      getActiveCatalog: localCatalog,
    });

    await expect(service.createBootstrapControl().createSession({
      clientRequestId: 'disabled-project-root',
      serverId: 'local-1',
      projectId: 'local-1:disabled',
      agentId: 'agent-1',
      task: 'Must not start',
    })).rejects.toThrow("Project 'local-1:disabled' is not available on bootstrap host 'local-1'");
    expect(sessionManager.createSession).not.toHaveBeenCalled();
  });

  it('rejects root creation with a disabled catalog harness', async () => {
    await repositories.servers.save({ id: 'local-1', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
    await repositories.projects.save({
      id: 'local-project', serverId: 'local-1', name: 'Local project', rootPath: '/repo', baseBranch: 'main',
    });
    await repositories.agents.save({
      id: 'local-1:disabled', name: 'Disabled harness', harness: 'disabled', command: 'disabled',
    });
    service = new AgentControlService({
      repositories,
      sessionManager: sessionManager as unknown as SessionManager,
      logger: createLogger('AgentControlServiceTest'),
      getActiveCatalog: localCatalog,
    });

    await expect(service.createBootstrapControl().createSession({
      clientRequestId: 'disabled-root',
      serverId: 'local-1',
      projectId: 'local-project',
      agentId: 'local-1:disabled',
      task: 'Must not start',
    })).rejects.toThrow("Harness 'local-1:disabled' is not available on bootstrap host 'local-1'");
    expect(sessionManager.createSession).not.toHaveBeenCalled();
  });

  it('exposes and accepts generated default shell on enabled local host in bootstrap mode', async () => {
    await repositories.servers.save({ id: 'local-1', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
    await repositories.projects.save({
      id: 'local-project', serverId: 'local-1', name: 'Local project', rootPath: '/repo', baseBranch: 'main',
    });
    // Generated shell harness for local host
    await repositories.agents.save({
      id: 'local-1:shell', name: 'Interactive Shell (Local)', harness: 'shell', command: 'bash',
    });
    service = new AgentControlService({
      repositories,
      sessionManager: sessionManager as unknown as SessionManager,
      logger: createLogger('AgentControlServiceTest'),
      getActiveCatalog: localCatalog,
    });

    const bootstrap = service.createBootstrapControl();
    const state = await bootstrap.getState();
    expect(state.harnesses).toContainEqual({ id: 'local-1:shell', name: 'Interactive Shell (Local)' });

    await expect(bootstrap.createSession({
      clientRequestId: 'bootstrap-shell-root',
      serverId: 'local-1',
      projectId: 'local-project',
      agentId: 'local-1:shell',
      task: 'Start local shell',
    })).resolves.toMatchObject({
      sessionId: 'created-1',
      sessionCreated: true,
      session: expect.objectContaining({ status: 'working' }),
    });
  });

  it('creates one local root idempotently and rejects remote bootstrap targets', async () => {
    await repositories.servers.save({ id: 'local-1', name: 'Local', host: '127.0.0.1', sshPort: 22, enabled: true });
    await repositories.projects.save({
      id: 'local-project', serverId: 'local-1', name: 'Local project', rootPath: '/repo', baseBranch: 'main',
    });
    const bootstrap = service.createBootstrapControl();
    const request = {
      clientRequestId: 'root-1',
      serverId: 'local-1',
      projectId: 'local-project',
      agentId: 'agent-1',
      task: 'Independent task',
      useWorktree: true,
    };

    const [first, concurrentReplay] = await Promise.all([
      bootstrap.createSession(request),
      bootstrap.createSession(request),
    ]);
    const replay = await bootstrap.createSession(request);

    expect(first).toMatchObject({ sessionCreated: true, rootSessionId: 'created-1', sessionId: 'created-1', replayed: false });
    expect(concurrentReplay).toMatchObject({ rootSessionId: 'created-1', replayed: true });
    expect(replay).toMatchObject({ rootSessionId: 'created-1', replayed: true });
    expect(sessionManager.createSession).toHaveBeenCalledOnce();
    expect(sessionManager.createSession).toHaveBeenCalledWith({
      serverId: 'local-1', projectId: 'local-project', agentId: 'agent-1', task: 'Independent task',
      baseBranch: undefined, useWorktree: true,
    }, 'control');
    await expect(bootstrap.createSession({ ...request, task: 'Different task' })).rejects.toThrow('different root request');
    const independentBootstrap = service.createBootstrapControl();
    await expect(independentBootstrap.createSession(request)).resolves.toMatchObject({
      rootSessionId: 'created-1', replayed: true,
    });
    expect(sessionManager.createSession).toHaveBeenCalledOnce();
    await expect(bootstrap.createSession({
      ...request, clientRequestId: 'remote-root', serverId: 'host-1', projectId: 'project-1',
    })).rejects.toThrow('enabled local host');
    await repositories.servers.save({
      id: 'ssh-loopback', name: 'SSH loopback', host: '[::1]', sshPort: 22,
      sshUser: 'operator', enabled: true,
    });
    await repositories.projects.save({
      id: 'ssh-project', serverId: 'ssh-loopback', name: 'SSH project', rootPath: '/repo', baseBranch: 'main',
    });
    await expect(independentBootstrap.createSession({
      ...request, clientRequestId: 'ssh-root', serverId: 'ssh-loopback', projectId: 'ssh-project',
    })).rejects.toThrow('enabled local host');
  });

  it.each([
    { label: 'equal explicit choice', initialModel: 'Literal.v1:Org/Exact_ID', retryModel: 'Literal.v1:Org/Exact_ID', equal: true },
    { label: 'equal omitted/default choice', initialModel: undefined, retryModel: undefined, equal: true },
    { label: 'different explicit IDs', initialModel: 'model-a', retryModel: 'model-b', equal: false },
    { label: 'explicit-to-default', initialModel: 'model-a', retryModel: undefined, equal: false },
    { label: 'default-to-explicit', initialModel: undefined, retryModel: 'model-a', equal: false },
  ])('enforces $label in-flight and completed with one actual creation', async ({ initialModel, retryModel, equal }) => {
    await repositories.servers.save({ id: 'local-1', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
    await repositories.projects.save({
      id: 'local-project', serverId: 'local-1', name: 'Local project', rootPath: '/repo', baseBranch: 'main',
    });
    let releaseCreation!: () => void;
    let creationReached!: () => void;
    const reachedCreation = new Promise<void>((resolve) => { creationReached = resolve; });
    const creationGate = new Promise<void>((resolve) => { releaseCreation = resolve; });
    sessionManager.createSession.mockImplementationOnce(async (input) => {
      createdCount += 1;
      creationReached();
      await creationGate;
      return session(`model-root-${createdCount}`, { task: input.task, requestedModel: input.model });
    });
    const bootstrap = service.createBootstrapControl();
    const request = {
      clientRequestId: 'model-root', serverId: 'local-1', projectId: 'local-project', agentId: 'agent-1',
      task: 'Model-aware root', useWorktree: true,
      ...(initialModel === undefined ? {} : { model: initialModel }),
    };
    const retryRequest = { ...request, model: retryModel };
    const firstPromise = bootstrap.createSession(request);
    await reachedCreation;
    expect(sessionManager.createSession).toHaveBeenCalledOnce();
    expect(createdCount).toBe(1);
    let concurrentReplay: ReturnType<typeof bootstrap.createSession> | undefined;
    if (equal) {
      concurrentReplay = bootstrap.createSession(retryRequest);
    } else {
      await expect(bootstrap.createSession(retryRequest)).rejects.toThrow('different root request');
    }
    expect(sessionManager.createSession).toHaveBeenCalledOnce();
    expect(createdCount).toBe(1);
    releaseCreation();
    const first = await firstPromise;
    expect(first).toMatchObject({ replayed: false, rootSessionId: 'model-root-1', sessionId: 'model-root-1' });
    expect(first.session.id).toBe('model-root-1');
    expect(first.session.requestedModel).toBe(initialModel);
    if (concurrentReplay) {
      const replay = await concurrentReplay;
      expect(replay).toMatchObject({ replayed: true, rootSessionId: first.rootSessionId, sessionId: first.sessionId });
      expect(replay.session).toEqual(first.session);
    }
    if (equal) {
      const replay = await bootstrap.createSession(retryRequest);
      expect(replay).toMatchObject({ replayed: true, rootSessionId: first.rootSessionId, sessionId: first.sessionId });
      expect(replay.session).toEqual(first.session);
    } else {
      await expect(bootstrap.createSession(retryRequest)).rejects.toThrow('different root request');
      await expect(bootstrap.createSession(request)).resolves.toMatchObject({
        replayed: true, rootSessionId: first.rootSessionId, sessionId: first.sessionId,
      });
    }
    expect(sessionManager.createSession).toHaveBeenCalledOnce();
    expect(sessionManager.createSession).toHaveBeenCalledWith(expect.objectContaining({ model: initialModel }), 'control');
    expect(createdCount).toBe(1);
  });

  it('replays the same root effort and rejects a changed effort for the same ID', async () => {
    const request = {
      clientRequestId: 'root-effort', serverId: 'host-1', projectId: 'project-1', agentId: 'agent-1',
      task: 'Root effort', effort: 'medium',
    };
    const first = await service.createRootSession(request, { allowRemoteHost: true });
    await expect(service.createRootSession(request, { allowRemoteHost: true }))
      .resolves.toMatchObject({ sessionId: first.sessionId, replayed: true });
    await expect(service.createRootSession({ ...request, effort: 'high' }, { allowRemoteHost: true }))
      .rejects.toThrow('different root request');
    expect(sessionManager.createSession).toHaveBeenCalledOnce();
    expect(sessionManager.createSession).toHaveBeenCalledWith(expect.objectContaining({ effort: 'medium' }), 'control');
  });

  it.each([
    { agentId: 'local-1:agy', configured: true, expectedEffort: 'high', conflictingEffort: 'medium' },
    { agentId: 'agy', configured: false, expectedEffort: 'medium', conflictingEffort: 'high' },
  ])('validates agy root overrides using catalog precedence for $agentId', async ({
    agentId, configured, expectedEffort, conflictingEffort,
  }) => {
    await repositories.servers.save({ id: 'local-1', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
    await repositories.projects.save({
      id: 'local-project', serverId: 'local-1', name: 'Local project', rootPath: '/repo', baseBranch: 'main',
    });
    await repositories.agents.save({
      id: agentId, name: 'agy', harness: 'agy', command: 'agy', argsTemplate: ['--model', 'example-medium'],
    });
    const catalog = localCatalog();
    if (configured) {
      catalog.hosts['local-1'].harnesses.agy = {
        id: 'agy', name: 'agy', command: 'agy', args: ['--model', 'example-high'], enabled: true,
      };
    }
    service = new AgentControlService({
      repositories, sessionManager: sessionManager as unknown as SessionManager,
      logger: createLogger('AgentControlServiceTest'), getActiveCatalog: () => catalog,
    });
    const request = {
      clientRequestId: 'agy-root', serverId: 'local-1', projectId: 'local-project', agentId, task: 'Root effort',
    };
    await expect(service.createRootSession({ ...request, effort: conflictingEffort }))
      .rejects.toThrow(`model ID fixes effort to '${expectedEffort}'`);
    expect(sessionManager.createSession).not.toHaveBeenCalled();
    await expect(service.createRootSession({ ...request, effort: expectedEffort }))
      .resolves.toMatchObject({ sessionCreated: true });
    expect(sessionManager.createSession).toHaveBeenCalledWith(expect.objectContaining({ effort: expectedEffort }), 'control');
  });

  it('rejects invalid and unsupported root models before calling the session manager', async () => {
    await expect(service.createRootSession({
      clientRequestId: 'invalid-model-root', serverId: 'host-1', projectId: 'project-1', agentId: 'agent-1',
      task: 'Reject invalid model', model: ' bad-model',
    }, { allowRemoteHost: true })).rejects.toThrow('safe model identifier');
    expect(sessionManager.createSession).not.toHaveBeenCalled();

    await repositories.agents.save({ id: 'unsupported-root', name: 'OpenCode', harness: 'opencode', command: 'opencode' });
    await expect(service.createRootSession({
      clientRequestId: 'unsupported-model-root', serverId: 'host-1', projectId: 'project-1', agentId: 'unsupported-root',
      task: 'Reject unsupported model', model: 'valid-model',
    }, { allowRemoteHost: true })).rejects.toThrow("Harness 'opencode' does not support explicit model selection");
    expect(sessionManager.createSession).not.toHaveBeenCalled();
  });

  it.each([
    { harness: 'codex', command: 'agy', supported: true },
    { harness: 'claude', command: 'example-wrapper', supported: false },
    { harness: 'review-profile', command: '/opt/agents/claude.exe', supported: true },
  ])('validates root capability from $command rather than $harness', async ({ harness, command, supported }) => {
    await repositories.agents.save({ id: 'model-profile', name: 'Example Review', harness, command });
    const request = {
      clientRequestId: 'executable-root', serverId: 'host-1', projectId: 'project-1', agentId: 'model-profile',
      task: 'Executable capability', model: 'Literal.v1:Exact_ID',
    };
    const creation = service.createRootSession(request, { allowRemoteHost: true });
    if (supported) {
      await expect(creation).resolves.toMatchObject({ sessionCreated: true });
      expect(sessionManager.createSession).toHaveBeenCalledWith(expect.objectContaining({ model: request.model }), 'control');
    } else {
      await expect(creation).rejects.toThrow('does not support explicit model selection');
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    }
  });

  it('preserves root creation idempotency after more than 200 successful requests', async () => {
    await repositories.servers.save({ id: 'local-1', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
    await repositories.projects.save({
      id: 'local-project', serverId: 'local-1', name: 'Local project', rootPath: '/repo', baseBranch: 'main',
    });
    const bootstrap = service.createBootstrapControl();
    const firstRequest = {
      clientRequestId: 'root-0',
      serverId: 'local-1',
      projectId: 'local-project',
      agentId: 'agent-1',
      task: 'Root 0',
    };

    const first = await bootstrap.createSession(firstRequest);
    for (let index = 1; index <= 200; index += 1) {
      await bootstrap.createSession({
        ...firstRequest,
        clientRequestId: `root-${index}`,
        task: `Root ${index}`,
      });
    }
    const replay = await bootstrap.createSession(firstRequest);

    expect(first).toMatchObject({ rootSessionId: 'created-1', replayed: false });
    expect(replay).toMatchObject({ rootSessionId: 'created-1', replayed: true });
    expect(sessionManager.createSession).toHaveBeenCalledTimes(201);
  });

  it('returns per-item partial results and makes exact correlation retries idempotent', async () => {
    const request = {
      correlationId: 'batch-1',
      sessions: [
        { clientRequestId: 'one', serverId: 'host-1', projectId: 'project-1', agentId: 'agent-1', task: 'works' },
        { clientRequestId: 'two', serverId: 'host-1', projectId: 'project-1', agentId: 'agent-1', task: 'fail' },
      ],
    };

    const first = await service.createSessions(request);
    const replay = await service.createSessions(request);

    expect(first.replayed).toBe(false);
    expect(first.results).toEqual([
      expect.objectContaining({ clientRequestId: 'one', success: true }),
      expect.objectContaining({ clientRequestId: 'two', success: false }),
    ]);
    expect(replay.replayed).toBe(true);
    expect(sessionManager.createSession).toHaveBeenCalledTimes(2);
    expect(sessionManager.createSession.mock.calls[0][1]).toBe('control');
    expect(sessionManager.createSession.mock.calls[1][1]).toBe('control');
    await expect(service.createSessions({ ...request, sessions: [request.sessions[0]] }))
      .rejects.toThrow('different payload');
  });

  it('preflights every batch selection before launching any valid item', async () => {
    await repositories.agents.save({
      id: 'agy', name: 'agy', harness: 'agy', command: 'agy', argsTemplate: ['--model', 'example-high'],
    });
    const getActiveCatalog = vi.fn(() => null);
    service = new AgentControlService({
      repositories, sessionManager: sessionManager as unknown as SessionManager,
      logger: createLogger('AgentControlServiceTest'), getActiveCatalog,
    });
    const item = { serverId: 'host-1', projectId: 'project-1', agentId: 'agy', task: 'Root effort' };
    const result = await service.createSessions({
      correlationId: 'batch-efforts',
      sessions: [
        { ...item, clientRequestId: 'valid', effort: 'high' },
        { ...item, clientRequestId: 'conflicting', effort: 'medium' },
      ],
    });
    expect(result.results).toEqual([
      expect.objectContaining({ clientRequestId: 'valid', success: true }),
      expect.objectContaining({
        clientRequestId: 'conflicting', success: false,
        error: expect.objectContaining({ message: expect.stringContaining("model ID fixes effort to 'high'") }),
      }),
    ]);
    expect(getActiveCatalog.mock.invocationCallOrder[1])
      .toBeLessThan(sessionManager.createSession.mock.invocationCallOrder[0]);
    expect(sessionManager.createSession).toHaveBeenCalledOnce();
  });

  it('renames through SessionManager and reports whether the renderer was notified', async () => {
    const notifyDataChanged = vi.fn().mockReturnValue(true);
    service = new AgentControlService({
      repositories,
      sessionManager: sessionManager as unknown as SessionManager,
      logger: createLogger('AgentControlServiceTest'),
      notifyDataChanged,
    });

    const result = await service.renameSession({ sessionId: 'existing', title: '  Clear title  ' });

    expect(sessionManager.renameSession).toHaveBeenCalledWith('existing', '  Clear title  ');
    expect(result).toMatchObject({
      apiVersion: 'v1',
      deliveredToRenderer: true,
      session: {
        id: 'existing',
        name: 'Clear title',
        task: 'Task existing',
        tmuxSessionName: 'spawnea-existing',
        worktree: {
          path: '/repo/worktrees/existing',
          branch: 'spawnea/existing',
          baseBranch: 'main',
        },
      },
    });
    expect(notifyDataChanged).toHaveBeenCalledOnce();
  });

  it('returns an unequivocal missing-session error and does not notify the renderer', async () => {
    const notifyDataChanged = vi.fn();
    service = new AgentControlService({
      repositories,
      sessionManager: sessionManager as unknown as SessionManager,
      logger: createLogger('AgentControlServiceTest'),
      notifyDataChanged,
    });

    await expect(service.renameSession({ sessionId: 'missing', title: 'Title' }))
      .rejects.toThrow("Session 'missing' not found");
    expect(notifyDataChanged).not.toHaveBeenCalled();
    expect((await service.getState()).recentErrors[0]).toMatchObject({
      operation: 'rename_session',
      message: "Session 'missing' not found",
    });
  });

  it('never finalizes until the renderer explicitly approves the pending request', async () => {
    const pending = await service.requestFinalization({
      clientRequestId: 'finalize-1', sessionId: 'existing', action: 'integrate',
    });

    expect(pending.status).toBe('pending');
    expect(pending.mode).toBe('ui-confirmation');
    expect(sessionManager.finishSession).not.toHaveBeenCalled();

    const completed = await service.resolveFinalizationRequest(pending.id, 'approve');
    expect(completed.status).toBe('completed');
    expect(sessionManager.finishSession).toHaveBeenCalledWith('existing', 'integrate', undefined);
    await expect(service.resolveFinalizationRequest(pending.id, 'approve')).rejects.toThrow('already completed');
  });

  it('executes an explicitly LLM-validated close without notifying the renderer', async () => {
    const notifyFinalizationRequested = vi.fn();
    const notifyDataChanged = vi.fn();
    sessionManager.finishSession.mockResolvedValueOnce({ action: 'close', removed: true });
    service = new AgentControlService({
      repositories,
      sessionManager: sessionManager as unknown as SessionManager,
      logger: createLogger('AgentControlServiceTest'),
      notifyFinalizationRequested,
      notifyDataChanged,
    });

    const result = await service.requestFinalization({
      clientRequestId: 'validated-close',
      sessionId: 'existing',
      action: 'close',
      dirtyChanges: 'stash',
      confirmation: 'llm-validated',
    });

    expect(result).toMatchObject({
      mode: 'agent-validated',
      status: 'completed',
      result: { action: 'close', removed: true },
    });
    expect(sessionManager.finishSession).toHaveBeenCalledWith(
      'existing',
      'close',
      { stashChanges: true },
      'agent-validated'
    );
    expect(notifyFinalizationRequested).not.toHaveBeenCalled();
    expect(notifyDataChanged).toHaveBeenCalledOnce();
  });

  it.each([
    'Managed worktree is not checked out on recorded branch',
    'Cannot finalize session: worktree is still in use by another session. Close that session first.',
    'Failed to verify termination of persistent session. Execution may still be active.',
  ])('keeps control validation failures truthful: %s', async (message) => {
    const guardError = new Error(message);
    sessionManager.finishSession.mockRejectedValueOnce(guardError);
    service = new AgentControlService({
      repositories,
      sessionManager: sessionManager as unknown as SessionManager,
      logger: createLogger('AgentControlServiceTest'),
    });

    const result = await service.requestFinalization({
      clientRequestId: 'guarded-close',
      sessionId: 'existing',
      action: 'close',
      dirtyChanges: 'discard',
      confirmation: 'llm-validated',
    });

    expect(result).toMatchObject({
      mode: 'agent-validated',
      status: 'failed',
      error: guardError.message,
    });
    expect((await service.getState()).recentErrors[0]).toMatchObject({
      operation: `finalize_session:${result.id}`,
      message: guardError.message,
    });
  });

  it('rejects without mutations and requires an explicit dirty-change policy for close', async () => {
    await expect(service.requestFinalization({
      clientRequestId: 'unsafe-close', sessionId: 'existing', action: 'close',
    })).rejects.toThrow("dirtyChanges 'stash' or 'discard'");

    const pending = await service.requestFinalization({
      clientRequestId: 'safe-close', sessionId: 'existing', action: 'close', dirtyChanges: 'discard',
    });
    expect(pending.mode).toBe('ui-confirmation');
    const rejected = await service.resolveFinalizationRequest(pending.id, 'reject');
    expect(rejected.status).toBe('rejected');
    expect(sessionManager.finishSession).not.toHaveBeenCalled();
  });

  describe('Session Hierarchy and Child Sessions via Control API', () => {
    it('creates a child session and returns ControlCreateChildSessionResult with starting status and alias', async () => {
      const result = await service.createChildSession({
        parentSession: 'existing',
        task: 'Refactor child subtask',
        name: 'Child Task',
        workspace: 'same-project',
      });

      expect(result.sessionId).toBe('child-1');
      expect(result.childAlias).toBe('child-1');
      expect(result.parentSessionId).toBe('existing');
      expect(result.status).toBe('starting');
      expect(result).toMatchObject({ startupStatus: 'starting', promptStatus: 'not_requested', replayed: false });
      expect(sessionManager.createChildSession).toHaveBeenCalledWith(
        {
          parentSessionId: 'existing',
          task: 'Refactor child subtask',
          name: 'Child Task',
          workspace: 'same-project',
          agentId: undefined,
          serverId: undefined,
          projectId: undefined,
          model: undefined,
          baseBranch: undefined,
        },
        'control'
      );
    });

    it('creates a child session with explicit baseBranch and forwards to session manager', async () => {
      await service.createChildSession({
        parentSession: 'existing',
        task: 'New worktree subtask',
        name: 'Child Worktree',
        workspace: 'new-worktree',
        baseBranch: 'develop',
      });

      expect(sessionManager.createChildSession).toHaveBeenCalledWith(
        {
          parentSessionId: 'existing',
          task: 'New worktree subtask',
          name: 'Child Worktree',
          workspace: 'new-worktree',
          agentId: undefined,
          serverId: undefined,
          projectId: undefined,
          model: undefined,
          baseBranch: 'develop',
        },
        'control'
      );
    });

    it('makes child creation idempotent by client request ID', async () => {
      const request = {
        clientRequestId: 'child-review-1',
        parentSession: 'existing',
        task: 'Review changes',
        workspace: 'same-project' as const,
        effort: 'medium',
      };
      const first = await service.createChildSession(request);
      const replay = await service.createChildSession(request);

      expect(replay).toMatchObject({ sessionId: first.sessionId, replayed: true });
      await expect(service.createChildSession({ ...request, effort: 'high' })).rejects.toThrow('different child request');
      expect(sessionManager.createChildSession).toHaveBeenCalledOnce();
      expect(sessionManager.createChildSession).toHaveBeenCalledWith(expect.objectContaining({ effort: 'medium' }), 'control');
    });

    it('lists sessions including parentSessionId and childAlias metadata', async () => {
      await repositories.sessions.save(
        session('child-1', {
          parentSessionId: 'existing',
          childAlias: 'child-1',
          name: 'Child One',
        })
      );

      const listResult = await service.listSessions();
      expect(listResult.sessions).toHaveLength(2);

      const parentView = listResult.sessions.find((s) => s.id === 'existing');
      const childView = listResult.sessions.find((s) => s.id === 'child-1');

      expect(parentView?.parentSessionId).toBeUndefined();
      expect(childView?.parentSessionId).toBe('existing');
      expect(childView?.childAlias).toBe('child-1');
    });

    it('sends prompt to session via sendPrompt', async () => {
      const result = await service.sendPrompt({
        target: 'existing',
        prompt: 'Run tests',
      });

      expect(result).toMatchObject({
        apiVersion: 'v1',
        sessionId: 'existing',
        delivered: true,
        deliveryMethod: 'pty',
        status: 'working',
        replayed: false,
      });
      expect(sessionManager.sendPrompt).toHaveBeenCalledWith('existing', 'Run tests');
    });

    it('reads only terminal output produced after the prompt cursor', async () => {
      const sent = await service.sendPrompt({
        target: 'existing',
        clientRequestId: 'review-1',
        prompt: '/review',
      });
      terminalOutput = 'Codex ready\nReview finding one';

      const first = await service.getTurn({ turnId: sent.turnId });
      const unchanged = await service.getTurn({
        turnId: sent.turnId,
        cursor: first.cursor,
        afterVersion: first.version,
      });

      expect(first).toMatchObject({ output: '\nReview finding one', cursorExpired: false });
      expect(unchanged).toMatchObject({ status: 'unchanged', output: '' });
    });

    it('does not append repeated TUI redraws to the retained turn output', async () => {
      const sent = await service.sendPrompt({ target: 'existing', prompt: '/review' });
      terminalOutput = 'Codex ready\nReviewing files…';

      const first = await service.getTurn({ turnId: sent.turnId, outputMode: 'raw' });
      const redraw = await service.getTurn({ turnId: sent.turnId, outputMode: 'raw' });

      expect(first.output).toBe('\nReviewing files…');
      expect(redraw.output).toBe('\nReviewing files…');
      expect(redraw.version).toBe(first.version);
    });

    it('replays identical prompt request IDs without writing twice', async () => {
      const request = { target: 'existing', clientRequestId: 'review-retry', prompt: '/review' };
      const first = await service.sendPrompt(request);
      const replay = await service.sendPrompt(request);

      expect(replay).toMatchObject({ turnId: first.turnId, replayed: true });
      expect(sessionManager.sendPrompt).toHaveBeenCalledTimes(1);
    });

    it('blocks a second prompt while the child turn is working', async () => {
      await service.sendPrompt({ target: 'existing', clientRequestId: 'turn-one', prompt: '/review' });
      await expect(service.sendPrompt({
        target: 'existing', clientRequestId: 'turn-two', prompt: 'Another request',
      })).rejects.toThrow('already has an open turn');
      expect(sessionManager.sendPrompt).toHaveBeenCalledTimes(1);
    });

    it('accepts an answer when the tracked turn needs input', async () => {
      const first = await service.sendPrompt({ target: 'existing', clientRequestId: 'turn-question', prompt: '/review' });
      await repositories.sessions.updateStatus('existing', 'needs_input');
      terminalOutput = 'Codex ready\nShould I include docs?';
      await expect(service.getTurn({ turnId: first.turnId })).resolves.toMatchObject({ status: 'needs_input' });

      const answer = await service.sendPrompt({
        target: 'existing', clientRequestId: 'turn-answer', prompt: 'Yes, include docs.',
      });
      expect(answer).toMatchObject({ turnId: first.turnId, status: 'working' });
      expect(sessionManager.sendPrompt).toHaveBeenCalledTimes(2);
    });

    it('discloses expired cursor context when the terminal snapshot no longer overlaps', async () => {
      const sent = await service.sendPrompt({ target: 'existing', prompt: '/review' });
      terminalOutput = 'x'.repeat(300_000);

      const result = await service.getTurn({
        turnId: sent.turnId,
        cursor: `${sent.turnId}:0`,
        outputMode: 'raw',
      });
      expect(result.cursorExpired).toBe(true);
      expect(result.output.length).toBeLessThanOrEqual(131_072);
      const next = await service.getTurn({ turnId: sent.turnId, cursor: result.cursor, outputMode: 'raw' });
      expect(next.cursorExpired).toBe(false);
      expect(next.version).toBe(result.version);
    });

    it('freezes a completed turn before later terminal activity', async () => {
      const sent = await service.sendPrompt({ target: 'existing', prompt: 'Review' });
      terminalOutput += '\n<<<SPAWNEA_RESPONSE_BEGIN>>>Done<<<SPAWNEA_RESPONSE_END>>>';
      const first = await service.getTurn({ turnId: sent.turnId });
      terminalOutput += '\nLater unrelated activity';
      const later = await service.getTurn({ turnId: sent.turnId });
      expect(first.status).toBe('completed');
      expect(later).toEqual(first);
    });

    it('does not infer completion from an idle prompt echo', async () => {
      await repositories.sessions.updateStatus('existing', 'idle');
      const sent = await service.sendPrompt({ target: 'existing', prompt: 'Review' });
      terminalOutput += '\nReview';
      await service.getTurn({ turnId: sent.turnId });
      await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({ status: 'unknown' });
    });

    it('does not complete a quiet fallback-idle turn until its screen stays unchanged for 30 seconds', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const start = new Date('2026-01-05T10:00:00Z').getTime();
        vi.setSystemTime(start);
        await repositories.sessions.updateStatus('existing', 'idle');
        const sent = await service.sendPrompt({ target: 'existing', prompt: 'Review' });
        terminalOutput += '\nReview\nCompleted response';

        // No rule matches this screen, so idle comes from the fallback.
        await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({ status: 'unknown' });
        vi.setSystemTime(start + STABLE_SCREEN_COMPLETION_MS - 1);
        await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({ status: 'unknown' });
        vi.setSystemTime(start + STABLE_SCREEN_COMPLETION_MS);
        await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({
          status: 'completed',
          output: '\nReview\nCompleted response',
        });
        await expect(service.sendPrompt({ target: 'existing', prompt: 'Follow-up' })).resolves.toMatchObject({
          status: 'working',
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('restarts the stable-screen time when the evaluated window changes', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const start = new Date('2026-01-05T11:00:00Z').getTime();
        vi.setSystemTime(start);
        await repositories.sessions.updateStatus('existing', 'idle');
        const sent = await service.sendPrompt({ target: 'existing', prompt: 'Review' });
        terminalOutput += '\nReview\nPartial response';
        await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({ status: 'unknown' });

        vi.setSystemTime(start + 20_000);
        terminalOutput += '\nMore response';
        await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({ status: 'unknown' });
        vi.setSystemTime(start + 20_000 + STABLE_SCREEN_COMPLETION_MS - 1);
        await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({ status: 'unknown' });
        vi.setSystemTime(start + 20_000 + STABLE_SCREEN_COMPLETION_MS);
        await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({ status: 'completed' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('completes a turn with output as soon as an idle rule matches', async () => {
      await repositories.sessions.updateStatus('existing', 'idle');
      const sent = await service.sendPrompt({ target: 'existing', prompt: 'Review' });
      terminalOutput += '\n› Review\n• Completed response\n  Worked for 4s • 10:00 AM\n› Ask Codex to do anything';

      await expect(service.getTurn({ turnId: sent.turnId })).resolves.toMatchObject({ status: 'completed' });
    });

    it('does not mistake response markers echoed from the prompt for child completion', async () => {
      const prompt = 'Use this format:\n<<<SPAWNEA_RESPONSE_BEGIN>>>\nexample\n<<<SPAWNEA_RESPONSE_END>>>';
      const sent = await service.sendPrompt({ target: 'existing', prompt });
      terminalOutput = `Codex ready\n${prompt}`;

      const echoed = await service.getTurn({ turnId: sent.turnId });
      expect(echoed).toMatchObject({ status: 'working', extraction: 'none' });

      terminalOutput += '\n<<<SPAWNEA_RESPONSE_BEGIN>>>\nactual result\n<<<SPAWNEA_RESPONSE_END>>>';
      const response = await service.getTurn({ turnId: sent.turnId, cursor: echoed.cursor });
      expect(response).toMatchObject({ output: 'actual result', extraction: 'delimited', confidence: 'high' });
    });

    it('does not prematurely complete a turn when terminal echoes prompt with prompt symbol', async () => {
      await repositories.sessions.updateStatus('existing', 'idle');
      const sent = await service.sendPrompt({ target: 'existing', prompt: 'Review the changes' });
      terminalOutput = 'Codex ready\n› Review the changes';

      const read = await service.getTurn({ turnId: sent.turnId });
      expect(read.status).toBe('unknown');
      expect(read.status).not.toBe('completed');
    });

    it('preserves answers that repeat prompt text without delimiters', async () => {
      await repositories.sessions.updateStatus('existing', 'idle');
      const sent = await service.sendPrompt({ target: 'existing', prompt: 'Reply with only:\nOK' });
      terminalOutput = 'Codex ready\n› Reply with only:\n› OK\nOK\n› Ask Codex to do anything';

      const read = await service.getTurn({ turnId: sent.turnId });
      expect(read.status).toBe('completed');
      expect(read.output).toContain('OK');
    });

    it('captures full multiline findings after intermediate working states and in-place TUI redraws', async () => {
      await repositories.sessions.updateStatus('existing', 'idle');
      const sent = await service.sendPrompt({ target: 'existing', prompt: 'Review the changes' });

      // Step 1: Child agent starts working, showing spinner/working line
      terminalOutput = 'Codex ready\n› Review the changes\n• Working (1s • esc to interrupt)';
      const step1 = await service.getTurn({ turnId: sent.turnId });
      expect(step1.status).toBe('working');
      expect(step1.cursorExpired).toBe(false);

      // Step 2: Child agent in-place redraws progress line (detects generation change without corrupting buffer)
      terminalOutput = 'Codex ready\n› Review the changes\n• Working (2s • esc to interrupt)';
      const step2 = await service.getTurn({ turnId: sent.turnId, cursor: step1.cursor });
      expect(step2.status).toBe('working');

      // Step 3: Child agent completes findings and returns to idle prompt
      terminalOutput = [
        'Codex ready',
        '› Review the changes',
        '─ Worked for 5s ─────────────────────────────────────────────────────────────',
        'Finding 1: packages/hosts/src/git-service.ts timeout cleanup',
        'Finding 2: apps/desktop/src/main/session-supervisor.ts post-shutdown publication',
        'Finding 3: apps/desktop/src/renderer/src/App.tsx overlapping polling work',
        '─────────────────────────────────────────────────────────────────────────────',
        '› Ask Codex to do anything',
      ].join('\n');

      // Polling with cursor from intermediate working state must cleanly deliver all findings without UTF-8 corruption
      const step3WithWorkingCursor = await service.getTurn({ turnId: sent.turnId, cursor: step2.cursor });
      expect(step3WithWorkingCursor.status).toBe('completed');
      expect(step3WithWorkingCursor.output).toContain('Finding 1: packages/hosts/src/git-service.ts timeout cleanup');
      expect(step3WithWorkingCursor.output).toContain('Finding 2: apps/desktop/src/main/session-supervisor.ts post-shutdown publication');
      expect(step3WithWorkingCursor.output).toContain('Finding 3: apps/desktop/src/renderer/src/App.tsx overlapping polling work');
      expect(step3WithWorkingCursor.cursorExpired).toBe(true);

      const step3 = await service.getTurn({ turnId: sent.turnId });
      expect(step3.status).toBe('completed');
      expect(step3.output).toBe(step3WithWorkingCursor.output);
      expect(step3.cursorExpired).toBe(false);

      // Step 4: Re-reading completed turn is stable and preserves full result
      const stableRead = await service.getTurn({ turnId: sent.turnId });
      expect(stableRead.status).toBe('completed');
      expect(stableRead.output).toBe(step3.output);

      // Step 5: Reading with cursor at end of completed turn reports unchanged
      const unchanged = await service.getTurn({
        turnId: sent.turnId,
        cursor: step3.cursor,
        afterVersion: step3.version,
      });
      expect(unchanged.status).toBe('unchanged');
      expect(unchanged.output).toBe('');

      // Step 6: Raw read returns uncompacted output including status decorations
      const rawRead = await service.getTurn({ turnId: sent.turnId, outputMode: 'raw' });
      expect(rawRead.status).toBe('completed');
      expect(rawRead.output).toContain('─ Worked for 5s ─');
      expect(rawRead.output).toContain('Finding 1: packages/hosts/src/git-service.ts timeout cleanup');
    });

    it('does not advance baseOffset across repeated in-place TUI redraws', async () => {
      const sent = await service.sendPrompt({ target: 'existing', prompt: 'Compute' });

      let cursor: string | undefined;
      const expectedOffset = Buffer.byteLength('\n› Compute\n• Working (1s • esc to interrupt)', 'utf8');
      for (let i = 1; i <= 8; i++) {
        terminalOutput = `Codex ready\n› Compute\n• Working (${i}s • esc to interrupt)`;
        const result = await service.getTurn({ turnId: sent.turnId, cursor });
        expect(result.status).toBe('working');
        expect(result.cursorExpired).toBe(i > 1);
        expect(result.cursor).toBe(`${sent.turnId}:${i}:${expectedOffset}`);
        cursor = result.cursor;
      }
    });

    it('handles in-place redraw after output exceeds MAX_RETAINED_TURN_BYTES', async () => {
      const sent = await service.sendPrompt({ target: 'existing', prompt: 'Big log' });
      const bigPrefix = 'A'.repeat(270_000);
      terminalOutput = `Codex ready\n› Big log\n${bigPrefix}\n• Working (1s)`;
      const initialRead = await service.getTurn({ turnId: sent.turnId });
      expect(initialRead.status).toBe('working');
      expect(initialRead.cursorExpired).toBe(true);

      // Now an in-place redraw occurs
      terminalOutput = `Codex ready\n› Big log\n${bigPrefix}\n• Working (2s)`;
      const redrawRead = await service.getTurn({ turnId: sent.turnId, cursor: initialRead.cursor });
      expect(redrawRead.status).toBe('working');
      expect(redrawRead.cursorExpired).toBe(true);
      expect(redrawRead.cursor).toBeDefined();
    });

    it('navigates to session by child alias when parentSessionId is provided', async () => {
      await repositories.sessions.save(
        session('child-sess-id', {
          parentSessionId: 'existing',
          childAlias: 'child-1',
        })
      );

      const navResult = await service.navigate({
        sessionId: 'child-1',
        parentSessionId: 'existing',
        tab: 'terminal',
      });

      expect(navResult.activeSessionId).toBe('child-sess-id');
      expect(navResult.activeTab).toBe('terminal');
    });

    describe('Scoped Harness Discovery and Selection', () => {
      it('discovers authorized AGY, Hermes profiles, and configured shell from a Codex-only root', async () => {
        await repositories.servers.save({
          id: 'local-test',
          name: 'Local Test Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });
        await repositories.projects.save({
          id: 'local-test:proj',
          serverId: 'local-test',
          name: 'Project',
          rootPath: '/repo',
          baseBranch: 'main',
        });
        await repositories.agents.save({
          id: 'local-test:codex',
          name: 'Codex CLI',
          harness: 'codex',
          command: 'codex',
          argsTemplate: ['--private-arg'],
          envVars: { SECRET_TOKEN: 'hidden' },
        });
        await repositories.agents.save({
          id: 'local-test:agy',
          name: 'Antigravity Reviewer',
          harness: 'agy',
          command: 'agy',
        });
        await repositories.agents.save({
          id: 'local-test:hermes-profile',
          name: 'Hermes Profile',
          harness: 'hermes',
          command: 'hermes',
        });
        await repositories.agents.save({
          id: 'local-test:shell',
          name: 'Interactive Shell (Local Test)',
          harness: 'shell',
          command: 'bash',
        });
        await repositories.agents.save({
          id: 'local-test:disabled-harness',
          name: 'Disabled Agent',
          harness: 'disabled',
          command: 'disabled',
        });
        await repositories.agents.save({
          id: 'remote-host:agent-foo',
          name: 'Remote Foo',
          harness: 'codex',
          command: 'codex',
        });

        const testCatalog = (): OperationalCatalog => ({
          version: 1,
          hosts: {
            'local-test': {
              id: 'local-test',
              name: 'Local Test Host',
              enabled: true,
              projects: { proj: { id: 'proj', name: 'Project', path: '/repo', enabled: true } },
              harnesses: {
                codex: { id: 'codex', name: 'Codex CLI', command: 'codex', args: [], enabled: true },
                agy: { id: 'agy', name: 'Antigravity Reviewer', command: 'agy', args: [], enabled: true },
                'hermes-profile': { id: 'hermes-profile', name: 'Hermes Profile', command: 'hermes', args: [], enabled: true },
                'disabled-harness': { id: 'disabled-harness', name: 'Disabled Agent', command: 'disabled', args: [], enabled: false },
              },
            },
          },
        });

        const testService = new AgentControlService({
          repositories,
          sessionManager: sessionManager as unknown as SessionManager,
          logger: createLogger('ScopedHarnessTest'),
          getActiveCatalog: testCatalog,
        });

        await repositories.sessions.save(
          session('codex-root', {
            serverId: 'local-test',
            projectId: 'local-test:proj',
            agentId: 'local-test:codex',
            status: 'working',
          })
        );

        const scoped = await testService.createScopedControl('codex-root');
        const state = await scoped.getState();

        const harnessIds = state.harnesses.map((h) => h.id);
        expect(harnessIds).toContain('local-test:codex');
        expect(harnessIds).toContain('local-test:agy');
        expect(harnessIds).toContain('local-test:hermes-profile');
        expect(harnessIds).toContain('local-test:shell');

        expect(harnessIds).not.toContain('local-test:disabled-harness');
        expect(harnessIds).not.toContain('remote-host:agent-foo');

        const shellHarness = state.harnesses.find((h) => h.id === 'local-test:shell');
        expect(shellHarness).toMatchObject({
          id: 'local-test:shell',
          agentId: 'local-test:shell',
          name: 'Interactive Shell (Local Test)',
          harness: 'shell',
          kind: 'shell',
          command: 'bash',
        });

        const agyHarness = state.harnesses.find((h) => h.id === 'local-test:agy');
        expect(agyHarness).toMatchObject({
          id: 'local-test:agy',
          agentId: 'local-test:agy',
          name: 'Antigravity Reviewer',
          harness: 'agy',
          kind: 'agy',
          command: 'agy',
        });

        expect(state.availableHarnesses).toEqual(state.harnesses);

        const rawJson = JSON.stringify(state);
        expect(rawJson).not.toContain('SECRET_TOKEN');
        expect(rawJson).not.toContain('hidden');
        expect(rawJson).not.toContain('--private-arg');
      });

      it('keeps available choices stable across child session creation and removal', async () => {
        await repositories.servers.save({
          id: 'local-stable',
          name: 'Local Stable Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });
        await repositories.projects.save({
          id: 'local-stable:proj',
          serverId: 'local-stable',
          name: 'Project',
          rootPath: '/repo',
        });
        await repositories.agents.save({
          id: 'local-stable:codex',
          name: 'Codex',
          harness: 'codex',
          command: 'codex',
        });
        await repositories.agents.save({
          id: 'local-stable:agy',
          name: 'AGY',
          harness: 'agy',
          command: 'agy',
        });
        await repositories.agents.save({
          id: 'local-stable:shell',
          name: 'Shell',
          harness: 'shell',
          command: 'sh',
        });

        await repositories.sessions.save(
          session('stable-root', {
            serverId: 'local-stable',
            projectId: 'local-stable:proj',
            agentId: 'local-stable:codex',
            status: 'working',
          })
        );

        const scoped = await service.createScopedControl('stable-root');
        const initial = await scoped.getState();
        const initialHarnessIds = initial.harnesses.map((h) => h.id).sort();

        const childResult = await scoped.createChildSession({
          parentSession: 'stable-root',
          task: 'Review task',
          agentId: 'local-stable:agy',
          workspace: 'same-project',
        });

        const whileActive = await scoped.getState();
        expect(whileActive.harnesses.map((h) => h.id).sort()).toEqual(initialHarnessIds);

        await scoped.closeSharedChildSession(childResult.sessionId);
        await repositories.sessions.delete(childResult.sessionId);

        const afterClose = await scoped.getState();
        expect(afterClose.harnesses.map((h) => h.id).sort()).toEqual(initialHarnessIds);
      });

      it('reports actual selected harness identity in creation response', async () => {
        await repositories.servers.save({
          id: 'local-ident',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });
        await repositories.projects.save({
          id: 'local-ident:proj',
          serverId: 'local-ident',
          name: 'Project',
          rootPath: '/repo',
        });
        await repositories.agents.save({
          id: 'local-ident:codex',
          name: 'Codex CLI',
          harness: 'codex',
          command: 'codex',
        });
        await repositories.agents.save({
          id: 'local-ident:shell',
          name: 'Interactive Shell',
          harness: 'shell',
          command: 'bash',
        });
        await repositories.agents.save({
          id: 'local-ident:agy',
          name: 'AGY Reviewer',
          harness: 'agy',
          command: 'agy',
        });

        await repositories.sessions.save(
          session('ident-root', {
            serverId: 'local-ident',
            projectId: 'local-ident:proj',
            agentId: 'local-ident:codex',
            status: 'working',
          })
        );

        const scoped = await service.createScopedControl('ident-root');

        const shellChild = await scoped.createChildSession({
          parentSession: 'ident-root',
          task: 'Run unit tests in shell',
          agentId: 'local-ident:shell',
          workspace: 'same-project',
        });

        expect(shellChild.agentId).toBe('local-ident:shell');
        expect(shellChild.harness).toEqual({
          id: 'local-ident:shell',
          name: 'Interactive Shell',
          command: 'bash',
          kind: 'shell',
        });

        const agyChild = await scoped.createChildSession({
          parentSession: 'ident-root',
          task: 'Code review',
          agentId: 'local-ident:agy',
          workspace: 'same-project',
        });

        expect(agyChild.agentId).toBe('local-ident:agy');
        expect(agyChild.harness).toEqual({
          id: 'local-ident:agy',
          name: 'AGY Reviewer',
          command: 'agy',
          kind: 'agy',
        });

        const defaultChild = await scoped.createChildSession({
          parentSession: 'ident-root',
          task: 'Default task',
          workspace: 'same-project',
        });

        expect(defaultChild.agentId).toBe('local-ident:codex');
        expect(defaultChild.harness).toEqual({
          id: 'local-ident:codex',
          name: 'Codex CLI',
          command: 'codex',
          kind: 'codex',
        });
      });

      it('rejects unavailable or disabled harness creation requests explicitly without fallback', async () => {
        await repositories.servers.save({
          id: 'local-val',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });
        await repositories.projects.save({
          id: 'local-val:proj',
          serverId: 'local-val',
          name: 'Project',
          rootPath: '/repo',
        });
        await repositories.agents.save({
          id: 'local-val:codex',
          name: 'Codex',
          harness: 'codex',
          command: 'codex',
        });
        await repositories.agents.save({
          id: 'local-val:disabled-agent',
          name: 'Disabled Agent',
          harness: 'disabled',
          command: 'disabled',
        });

        const catalogWithDisabled = (): OperationalCatalog => ({
          version: 1,
          hosts: {
            'local-val': {
              id: 'local-val',
              name: 'Local Host',
              enabled: true,
              projects: { proj: { id: 'proj', name: 'Project', path: '/repo', enabled: true } },
              harnesses: {
                codex: { id: 'codex', name: 'Codex', command: 'codex', args: [], enabled: true },
                'disabled-agent': { id: 'disabled-agent', name: 'Disabled Agent', command: 'disabled', args: [], enabled: false },
              },
            },
          },
        });

        const testService = new AgentControlService({
          repositories,
          sessionManager: sessionManager as unknown as SessionManager,
          logger: createLogger('HarnessValidationTest'),
          getActiveCatalog: catalogWithDisabled,
        });

        await repositories.sessions.save(
          session('val-root', {
            serverId: 'local-val',
            projectId: 'local-val:proj',
            agentId: 'local-val:codex',
            status: 'working',
          })
        );

        const scoped = await testService.createScopedControl('val-root');

        await expect(
          scoped.createChildSession({
            parentSession: 'val-root',
            task: 'Must fail',
            agentId: 'local-val:disabled-agent',
            workspace: 'same-project',
          })
        ).rejects.toThrow("Harness 'local-val:disabled-agent' is not available on host 'local-val'");

        await expect(
          scoped.createChildSession({
            parentSession: 'val-root',
            task: 'Must fail',
            agentId: 'local-val:nonexistent',
            workspace: 'same-project',
          })
        ).rejects.toThrow("Harness 'local-val:nonexistent' is not available on host 'local-val'");

        await repositories.sessions.save(
          session('val-disabled-root', {
            serverId: 'local-val',
            projectId: 'local-val:proj',
            agentId: 'local-val:disabled-agent',
            status: 'working',
          })
        );
        const scopedDisabled = await testService.createScopedControl('val-disabled-root');
        await expect(
          scopedDisabled.createChildSession({
            parentSession: 'val-disabled-root',
            task: 'Must fail inheriting disabled harness',
            workspace: 'same-project',
          })
        ).rejects.toThrow("Harness 'local-val:disabled-agent' is not available on host 'local-val'");

        await repositories.servers.save({
          id: 'remote-val',
          name: 'Remote Host',
          host: 'remote',
          sshPort: 22,
          enabled: true,
        });
        await repositories.projects.save({
          id: 'remote-val:proj',
          serverId: 'remote-val',
          name: 'Remote Project',
          rootPath: '/remote-repo',
        });
        await expect(
          scoped.createChildSession({
            parentSession: 'val-root',
            serverId: 'remote-val',
            projectId: 'remote-val:proj',
            task: 'Must fail cross-host inheritance',
            workspace: 'new-worktree',
          })
        ).rejects.toThrow("Harness 'local-val:codex' is not available on host 'remote-val'");

        await repositories.agents.save({
          id: 'ghost-host:codex',
          name: 'Codex',
          harness: 'codex',
          command: 'codex',
        });
        await expect(
          scoped.createChildSession({
            parentSession: 'val-root',
            serverId: 'ghost-host',
            projectId: 'ghost-host:proj',
            agentId: 'ghost-host:codex',
            task: 'Must fail on uncataloged host',
            workspace: 'new-worktree',
          })
        ).rejects.toThrow("Harness 'ghost-host:codex' is not available on host 'ghost-host'");
      });

      it('allows unqualified seed agent fallback when catalog host omits it', async () => {
        const catalogWithoutSeed = vi.fn().mockReturnValue({
          hosts: {
            'local-val': {
              id: 'local-val',
              name: 'Local Host',
              enabled: true,
              projects: { proj: { id: 'proj', name: 'Project', path: '/repo', enabled: true } },
              harnesses: {
                codex: { id: 'codex', name: 'Codex', command: 'codex', args: [], enabled: true },
              },
            },
          },
        });

        const testService = new AgentControlService({
          repositories,
          sessionManager: sessionManager as unknown as SessionManager,
          logger: createLogger('HarnessValidationTest'),
          getActiveCatalog: catalogWithoutSeed,
        });

        await repositories.servers.save({
          id: 'local-val',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.projects.save({
          id: 'local-val:proj',
          serverId: 'local-val',
          name: 'Project',
          rootPath: '/repo',
        });

        await repositories.agents.save({
          id: 'local-val:codex',
          name: 'Codex',
          harness: 'codex',
          command: 'codex',
        });

        await repositories.sessions.save(
          session('val-root', {
            serverId: 'local-val',
            projectId: 'local-val:proj',
            agentId: 'local-val:codex',
            status: 'working',
          })
        );

        await repositories.agents.save({
          id: 'seed-agent',
          name: 'Seed Agent',
          harness: 'codex',
          command: 'codex',
        });

        const scoped = await testService.createScopedControl('val-root');

        const result = await scoped.createChildSession({
          parentSession: 'val-root',
          agentId: 'seed-agent',
          task: 'Seed fallback subtask',
          workspace: 'same-project',
        });

        expect(result.sessionCreated).toBe(true);
        expect(result.agentId).toBe('seed-agent');
      });
    });

    describe('Scoped child session closing', () => {
      it('allows closing a clean managed worktree child from scoped control', async () => {
        await repositories.servers.save({
          id: 'local-close',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.sessions.save(
          session('close-root', {
            serverId: 'local-close',
            status: 'working',
          })
        );

        await repositories.sessions.save(
          session('close-child', {
            serverId: 'local-close',
            parentSessionId: 'close-root',
            managedWorktree: true,
            status: 'idle',
          })
        );

        sessionManager.getGitStatus.mockResolvedValueOnce({
          isClean: true,
          totalChanges: 0,
        });

        const scoped = await service.createScopedControl('close-root');
        const result = await scoped.closeChildSession('close-child');

        expect(result).toEqual({
          apiVersion: 'v1',
          sessionId: 'close-child',
          removed: true,
        });
        expect(sessionManager.finishSession).toHaveBeenCalledWith(
          'close-child',
          'close',
          { stashChanges: false },
          'agent-validated'
        );
        expect(sessionManager.deleteSession).not.toHaveBeenCalledWith('close-child', expect.anything());
      });

      it('rejects closing a dirty managed worktree child even with force', async () => {
        await repositories.servers.save({
          id: 'local-close-2',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.sessions.save(
          session('close-root-2', {
            serverId: 'local-close-2',
            status: 'working',
          })
        );

        await repositories.sessions.save(
          session('dirty-child', {
            serverId: 'local-close-2',
            parentSessionId: 'close-root-2',
            managedWorktree: true,
            status: 'idle',
          })
        );

        sessionManager.finishSession.mockRejectedValueOnce(
          new Error("Session 'dirty-child' has uncommitted changes in managed worktree; finalize or stash changes before closing")
        );

        const scoped = await service.createScopedControl('close-root-2');
        await expect(scoped.closeChildSession('dirty-child', true)).rejects.toThrow(
          "Session 'dirty-child' has uncommitted changes in managed worktree; finalize or stash changes before closing"
        );
        expect(sessionManager.finishSession).toHaveBeenCalledWith(
          'dirty-child',
          'close',
          { stashChanges: false },
          'agent-validated'
        );
        expect(sessionManager.stopSession).not.toHaveBeenCalledWith('dirty-child');
      });

      it('rejects closing root session from scoped control', async () => {
        await repositories.servers.save({
          id: 'local-close-3',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.sessions.save(
          session('close-root-3', {
            serverId: 'local-close-3',
            status: 'working',
          })
        );

        const scoped = await service.createScopedControl('close-root-3');
        await expect(scoped.closeChildSession('close-root-3')).rejects.toThrow(
          'Root session cannot be closed from within scoped session control'
        );
      });

      it('supports scoped control for child session when allowChildSession is true', async () => {
        await repositories.servers.save({
          id: 'local-child-scope',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.sessions.save(
          session('root-parent', {
            serverId: 'local-child-scope',
            status: 'idle',
          })
        );

        await repositories.sessions.save(
          session('child-terminal', {
            serverId: 'local-child-scope',
            parentSessionId: 'root-parent',
            status: 'idle',
          })
        );

        // Without allowChildSession, it must reject child session identity
        await expect(service.createScopedControl('child-terminal')).rejects.toThrow(
          'Session identity is not an active local root'
        );

        // With allowChildSession, it succeeds and scopes to the child's family
        const childScoped = await service.createScopedControl('child-terminal', { allowChildSession: true });
        const state = await childScoped.getState();
        expect(state.sessions.map((s) => s.id)).toContain('child-terminal');
        expect(state.sessions.map((s) => s.id)).toContain('root-parent');

        const list = await childScoped.listSessions();
        expect(list.sessions.map((s) => s.id)).toContain('child-terminal');

        // Cannot close the root from the child's scope
        await expect(childScoped.closeChildSession('root-parent')).rejects.toThrow(
          'Root session cannot be closed from within scoped session control'
        );

        // Creating a child from the child's scope resolves effective parent to root-parent
        const createdSubChild = await childScoped.createChildSession({
          parentSession: 'child-terminal',
          task: 'Subtask from child terminal',
          workspace: 'same-project',
        });
        expect(createdSubChild.sessionId).toBeDefined();
        expect(sessionManager.createChildSession).toHaveBeenCalledWith(
          expect.objectContaining({ parentSessionId: 'root-parent' }),
          'control'
        );

        // Cannot prompt itself (reentrant self-prompt)
        await expect(
          childScoped.sendPrompt({ target: 'child-terminal', prompt: 'Self hello', clientRequestId: 'self-1' })
        ).rejects.toThrow('outside the authenticated control scope');

        // Cannot prompt root
        await expect(
          childScoped.sendPrompt({ target: 'root-parent', prompt: 'Root hello', clientRequestId: 'root-1' })
        ).rejects.toThrow('outside the authenticated control scope');

        // Can prompt sibling
        await repositories.sessions.save(
          session('sibling-terminal', {
            serverId: 'local-child-scope',
            parentSessionId: 'root-parent',
            status: 'idle',
          })
        );
        const siblingTurn = await childScoped.sendPrompt({
          target: 'sibling-terminal',
          prompt: 'Sibling review',
          clientRequestId: 'sibling-1',
        });
        expect(siblingTurn.turnId).toBeDefined();
      });

      it('rejects closing a dirty managed worktree session via unscoped closeSession even with force', async () => {
        await repositories.servers.save({
          id: 'local-unscoped-close',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.sessions.save(
          session('dirty-unscoped-sess', {
            serverId: 'local-unscoped-close',
            managedWorktree: true,
            status: 'idle',
          })
        );

        sessionManager.finishSession.mockRejectedValueOnce(
          new Error("Session 'dirty-unscoped-sess' has uncommitted changes in managed worktree; finalize or stash changes before closing")
        );

        await expect(service.closeSession('dirty-unscoped-sess', true)).rejects.toThrow(
          "Session 'dirty-unscoped-sess' has uncommitted changes in managed worktree; finalize or stash changes before closing"
        );
        expect(sessionManager.deleteSession).not.toHaveBeenCalledWith('dirty-unscoped-sess', expect.anything());
        expect(sessionManager.finishSession).toHaveBeenCalledWith(
          'dirty-unscoped-sess',
          'close',
          { stashChanges: false },
          'agent-validated'
        );
        expect(sessionManager.stopSession).not.toHaveBeenCalledWith('dirty-unscoped-sess');
      });

      it('fails closed when managed worktree git status cannot be verified even with force', async () => {
        await repositories.servers.save({
          id: 'local-unscoped-unverified',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.sessions.save(
          session('unverified-sess', {
            serverId: 'local-unscoped-unverified',
            managedWorktree: true,
            status: 'idle',
          })
        );

        sessionManager.finishSession.mockRejectedValueOnce(
          new Error("Session 'unverified-sess' worktree status could not be verified; aborting close to prevent data loss")
        );

        await expect(service.closeSession('unverified-sess', true)).rejects.toThrow(
          "Session 'unverified-sess' worktree status could not be verified; aborting close to prevent data loss"
        );
        expect(sessionManager.finishSession).toHaveBeenCalledWith(
          'unverified-sess',
          'close',
          { stashChanges: false },
          'agent-validated'
        );
        expect(sessionManager.stopSession).not.toHaveBeenCalledWith('unverified-sess');
      });

      it('delegates managed worktree closing directly to finishSession with agent-validated origin', async () => {
        await repositories.servers.save({
          id: 'local-unscoped-working',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.sessions.save(
          session('working-clean-sess', {
            serverId: 'local-unscoped-working',
            managedWorktree: true,
            status: 'working',
          })
        );

        const result = await service.closeSession('working-clean-sess', true);
        expect(result.removed).toBe(true);
        expect(sessionManager.finishSession).toHaveBeenCalledWith(
          'working-clean-sess',
          'close',
          { stashChanges: false },
          'agent-validated'
        );
      });

      it('closes a clean managed worktree session via unscoped closeSession using guarded finalization', async () => {
        await repositories.servers.save({
          id: 'local-unscoped-clean',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.sessions.save(
          session('clean-unscoped-sess', {
            serverId: 'local-unscoped-clean',
            managedWorktree: true,
            status: 'idle',
          })
        );

        const result = await service.closeSession('clean-unscoped-sess');
        expect(result).toEqual({
          apiVersion: 'v1',
          sessionId: 'clean-unscoped-sess',
          removed: true,
        });
        expect(sessionManager.finishSession).toHaveBeenCalledWith(
          'clean-unscoped-sess',
          'close',
          { stashChanges: false },
          'agent-validated'
        );
        expect(sessionManager.deleteSession).not.toHaveBeenCalledWith('clean-unscoped-sess', expect.anything());
      });

      it('allows close retry delegating to finishSession without preliminary git checks', async () => {
        await repositories.servers.save({
          id: 'local-unscoped-retry',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.sessions.save(
          session('retry-sess', {
            serverId: 'local-unscoped-retry',
            managedWorktree: true,
            status: 'idle',
          })
        );

        const result = await service.closeSession('retry-sess');
        expect(result.removed).toBe(true);
        expect(sessionManager.getGitStatus).not.toHaveBeenCalledWith('retry-sess');
        expect(sessionManager.finishSession).toHaveBeenCalledWith(
          'retry-sess',
          'close',
          { stashChanges: false },
          'agent-validated'
        );
      });

      it('closes a non-managed session and deletes it from repositories', async () => {
        await repositories.servers.save({
          id: 'local-non-managed-server',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.sessions.save(
          session('non-managed-sess', {
            serverId: 'local-non-managed-server',
            managedWorktree: false,
            status: 'idle',
          })
        );

        sessionManager.deleteSession.mockImplementationOnce(async (id: string) => {
          await repositories.sessions.delete(id);
          return true;
        });

        const result = await service.closeSession('non-managed-sess');
        expect(result).toEqual({
          apiVersion: 'v1',
          sessionId: 'non-managed-sess',
          removed: true,
        });
        expect(sessionManager.deleteSession).toHaveBeenCalledWith('non-managed-sess', 'leave-children');
        expect(await repositories.sessions.findById('non-managed-sess')).toBeNull();
      });

      it('throws when non-managed session record remains after deleteSession', async () => {
        await repositories.servers.save({
          id: 'local-failing-delete-server',
          name: 'Local Host',
          host: 'localhost',
          sshPort: 22,
          enabled: true,
        });

        await repositories.sessions.save(
          session('failing-delete-sess', {
            serverId: 'local-failing-delete-server',
            managedWorktree: false,
            status: 'idle',
          })
        );

        // deleteSession returns true or doesn't throw, but record is still in repos
        sessionManager.deleteSession.mockResolvedValueOnce(true);

        await expect(service.closeSession('failing-delete-sess')).rejects.toThrow(
          "Session 'failing-delete-sess' runtime stopped but session record could not be removed"
        );
      });
    });

    describe('persisted turn recovery across restart', () => {
      it('marks active persisted turns interrupted on restart, preserves completed turns, keeps replay and Agent Context volatile, and enforces scoped auth', async () => {
        await repositories.servers.save({ id: 'host-local', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
        await repositories.sessions.save(session('existing', { serverId: 'host-local', status: 'idle' }));
        await repositories.sessions.save(session('child-1', { serverId: 'host-local', parentSessionId: 'existing', childAlias: 'child-1', status: 'idle' }));
        await repositories.sessions.save(session('other-root', { serverId: 'host-local', status: 'idle' }));

        const activeSent = await service.sendPrompt({
          target: 'child-1',
          prompt: 'Run long analysis 🚀',
          clientRequestId: 'req-before-restart',
        });
        terminalOutput = 'Codex ready\n› Run long analysis 🚀\n• Working 🚀 output line';
        // Read through scoped control so Agent Context records the call while the turn is active
        const preRestartScope = await service.createScopedControl('existing');
        const preRestartActive = await preRestartScope.getTurn({ turnId: activeSent.turnId });
        expect(preRestartActive.status).toBe('working');
        expect(preRestartActive.cursorStatus).toBe('initial');
        const preContext = await service.getAgentContext('existing');
        expect(preContext.available).toBe(true);
        expect(preContext.calls.length).toBeGreaterThanOrEqual(1);
        await expect(service.getAgentContextTurn('existing', activeSent.turnId, 'raw')).resolves.toBeDefined();

        // Also record a completed turn before restart
        const doneSent = await service.sendPrompt({
          target: 'existing',
          prompt: 'Quick reply',
          clientRequestId: 'req-done-turn',
        });
        terminalOutput = 'Codex ready\n› Quick reply\n<<<SPAWNEA_RESPONSE_BEGIN>>>\nfinished ok\n<<<SPAWNEA_RESPONSE_END>>>';
        const doneTurn = await service.getTurn({ turnId: doneSent.turnId });
        expect(doneTurn.status).toBe('completed');

        // Simulate restart with a brand new AgentControlService backed by the same SQLite repositories
        const restartedService = new AgentControlService({
          repositories,
          sessionManager: sessionManager as unknown as SessionManager,
          logger: createLogger('ControlRestartTest'),
        });
        await restartedService.restorePersistedHistory();

        // Terminal shows idle/done now — restored active turn must stay interrupted & archived, never completed/auto-resumed
        terminalOutput = 'Codex ready\n› Ask Codex to do anything';
        const archivedActive = await restartedService.getTurn({ turnId: activeSent.turnId });
        expect(archivedActive).toMatchObject({
          turnId: activeSent.turnId,
          status: 'interrupted',
          archived: true,
          interrupted: true,
          cursorStatus: 'initial',
          cursorExpired: false,
        });
        expect(archivedActive.output).toContain('Working 🚀 output line');

        // Pre-restart cursor now explicitly reports 'restarted' and cursorExpired: true
        const restartedCursorRead = await restartedService.getTurn({
          turnId: activeSent.turnId,
          cursor: preRestartActive.cursor,
        });
        expect(restartedCursorRead).toMatchObject({
          cursorStatus: 'restarted',
          cursorExpired: true,
          archived: true,
          interrupted: true,
        });

        // Completed turn remains completed and archived
        const archivedDone = await restartedService.getTurn({ turnId: doneSent.turnId });
        expect(archivedDone).toMatchObject({
          status: 'completed',
          archived: true,
          interrupted: false,
          output: 'finished ok',
        });

        // EOF vs invalid vs mismatched cursors
        const eofRead = await restartedService.getTurn({
          turnId: activeSent.turnId,
          cursor: archivedActive.cursor,
          afterVersion: archivedActive.version,
        });
        expect(eofRead).toMatchObject({
          status: 'unchanged',
          output: '',
          cursorStatus: 'eof',
          cursorExpired: false,
        });

        const invalidCursorRead = await restartedService.getTurn({
          turnId: activeSent.turnId,
          cursor: 'not-a-valid-cursor',
        });
        expect(invalidCursorRead).toMatchObject({
          output: '',
          cursorStatus: 'invalid',
          cursorExpired: true,
        });

        const mismatchedCursorRead = await restartedService.getTurn({
          turnId: activeSent.turnId,
          cursor: `${doneSent.turnId}:1:0`,
        });
        expect(mismatchedCursorRead).toMatchObject({
          output: '',
          cursorStatus: 'mismatched',
          cursorExpired: true,
        });

        // Agent Context call records and turn lookup remain volatile across restart
        await expect(restartedService.getAgentContext('existing')).resolves.toMatchObject({
          available: false,
          calls: [],
        });
        await expect(restartedService.getAgentContextTurn('existing', activeSent.turnId, 'raw')).rejects.toThrow(
          'Turn context is unavailable for this session'
        );

        // Request metadata was saved with hashed fingerprint, yet volatile deduplication does NOT activate after restart
        const savedRequest = await repositories.sessionHistory?.findTurnRequest('child-1', 'req-before-restart');
        expect(savedRequest).toMatchObject({
          sessionId: 'child-1',
          clientRequestId: 'req-before-restart',
          turnId: activeSent.turnId,
          delivered: true,
          deliveryStatus: 'delivered',
        });
        expect(savedRequest?.fingerprintHash).toMatch(/^[0-9a-f]{64}$/);

        const postRestartSend = await restartedService.sendPrompt({
          target: 'child-1',
          prompt: 'Different prompt with same ID after restart',
          clientRequestId: 'req-before-restart',
        });
        expect(postRestartSend.replayed).toBe(false);
        expect(postRestartSend.turnId).not.toBe(activeSent.turnId);

        // Scoped authorization validates owning session BEFORE returning persisted turns
        const childOnlyScope = await restartedService.createScopedControl('existing');
        await expect(childOnlyScope.getTurn({ turnId: activeSent.turnId })).resolves.toMatchObject({
          sessionId: 'child-1',
          archived: true,
        });
        await expect(childOnlyScope.getTurn({ turnId: doneSent.turnId })).rejects.toThrow('outside');

        const otherRootScope = await restartedService.createScopedControl('other-root', { allowRootPrompts: true });
        await expect(otherRootScope.getTurn({ turnId: activeSent.turnId })).rejects.toThrow('outside');
        await expect(otherRootScope.getTurn({ turnId: doneSent.turnId })).rejects.toThrow('outside');

        const rootAllowedScope = await restartedService.createScopedControl('existing', { allowRootPrompts: true });
        await expect(rootAllowedScope.getTurn({ turnId: doneSent.turnId })).resolves.toMatchObject({
          sessionId: 'existing',
          archived: true,
        });
      });

      it('truncates live turn tail output at valid UTF-8 boundaries when exceeding 256 KiB', async () => {
        const sent = await service.sendPrompt({ target: 'existing', prompt: 'Emit UTF-8' });
        terminalOutput = 'Codex ready\n' + '🚀'.repeat(70_000); // ~280 KB
        const read = await service.getTurn({ turnId: sent.turnId, outputMode: 'raw' });
        expect(read.output.includes('\uFFFD')).toBe(false);
        expect(read.cursorExpired).toBe(true);
      });

      it('separates page truncation from retainedTruncated and lets CLI pollTurn drain >256 KiB completed turns and interrupted archived turns', async () => {
        await repositories.servers.save({ id: 'host-local', name: 'Local', host: 'localhost', sshPort: 22, enabled: true });
        await repositories.sessions.save(session('existing', { serverId: 'host-local', status: 'idle' }));

        // 1. Completed turn > 256 KiB saved cleanly across restart
        const largeOutput = 'A'.repeat(280 * 1024);
        const largeTurnId = '11111111-1111-4111-8111-111111111111';
        await repositories.sessionHistory?.saveTurn({
          id: largeTurnId,
          sessionId: 'existing',
          harness: 'codex',
          prompt: 'Emit large response',
          output: largeOutput,
          outputGeneration: 1,
          baseOffset: 0,
          version: 2,
          status: 'completed',
          observedWorking: true,
          outputChanges: 2,
          promptDelimiterPairs: 0,
        });

        // 2. Active turn transitions to interrupted on restart
        const interruptedTurnId = '22222222-2222-4222-8222-222222222222';
        await repositories.sessionHistory?.saveTurn({
          id: interruptedTurnId,
          sessionId: 'existing',
          harness: 'codex',
          prompt: 'Interrupted prompt',
          output: 'Working chunk before restart',
          outputGeneration: 1,
          baseOffset: 0,
          version: 1,
          status: 'working',
          observedWorking: true,
          outputChanges: 1,
          promptDelimiterPairs: 0,
        });

        const restartedService = new AgentControlService({
          repositories,
          sessionManager: sessionManager as unknown as SessionManager,
          logger: createLogger('test:control-pagination'),
        });
        await restartedService.restorePersistedHistory();
        const ops = createControlOperations(restartedService);
        const cliClient = {
          callTool: async (name: string, args: Record<string, unknown>) => {
            const res = await ops.call(name, args);
            if (!res.ok) throw new Error(res.error.message);
            return res.value;
          },
        } as unknown as ControlCliClient;

        // First page vs EOF page on spawnea_get_turn
        const firstPage = await cliClient.callTool('spawnea_get_turn', {
          turnId: largeTurnId,
          outputMode: 'compact',
        });
        expect(firstPage.truncated).toBe(true);
        expect(firstPage.retainedTruncated).toBe(true);

        // Actual CLI consumer drains >256 KiB retained turn to EOF without timing out
        const polledLarge = await pollTurn(cliClient, largeTurnId, 5);
        expect(polledLarge.status).toBe('completed');
        expect(polledLarge.rawTurn.truncated).toBe(false);
        expect(polledLarge.rawTurn.retainedTruncated).toBe(true);
        expect(polledLarge.rawTurn.archived).toBe(true);
        expect(polledLarge.output.length).toBe(256 * 1024);

        // Archived interrupted turn terminates pollTurn immediately with status='interrupted'
        const polledInterrupted = await pollTurn(cliClient, interruptedTurnId, 5);
        expect(polledInterrupted.status).toBe('interrupted');
        expect(polledInterrupted.rawTurn.archived).toBe(true);
        expect(polledInterrupted.rawTurn.interrupted).toBe(true);
        expect(polledInterrupted.output).toContain('Working chunk before restart');
      });

      it('preserves retained turn output when a subsequent tmux capture fails while still handling genuinely empty captures', async () => {
        let captureState: { success: boolean; output: string } = {
          success: true,
          output: 'Codex ready\n',
        };
        const smWithDetailed = {
          ...sessionManager,
          captureSessionTerminalDetailed: vi.fn(async () => captureState),
          captureSessionTerminal: vi.fn(async () => {
            if (!captureState.success) {
              throw new Error("Failed to capture terminal output for session 'existing'");
            }
            return captureState.output;
          }),
        };
        const detailedService = new AgentControlService({
          repositories,
          sessionManager: smWithDetailed as unknown as SessionManager,
          logger: createLogger('test:control-capture-fail'),
        });

        // 1. Submit prompt and observe partial streamed output
        const sent = await detailedService.sendPrompt({ target: 'existing', prompt: 'Inspect logs' });
        captureState = { success: true, output: 'Codex ready\nPartial working answer\n' };
        const beforeFailure = await detailedService.getTurn({ turnId: sent.turnId, outputMode: 'raw' });
        expect(beforeFailure.status).toBe('working');
        expect(beforeFailure.output).toBe('Partial working answer\n');

        const persistedBefore = await repositories.sessionHistory?.findTurnById(sent.turnId);
        expect(persistedBefore?.output).toBe('Partial working answer\n');
        expect(persistedBefore?.version).toBe(beforeFailure.version);

        // 2. Transient failed capture must NOT overwrite output/status/version or force completion
        captureState = { success: false, output: '' };
        const duringFailure = await detailedService.getTurn({
          turnId: sent.turnId,
          outputMode: 'raw',
          waitMs: 0,
        });
        expect(duringFailure.status).toBe('working');
        expect(duringFailure.output).toBe('Partial working answer\n');
        expect(duringFailure.version).toBe(beforeFailure.version);

        const persistedDuringFailure = await repositories.sessionHistory?.findTurnById(sent.turnId);
        expect(persistedDuringFailure?.output).toBe('Partial working answer\n');
        expect(persistedDuringFailure?.status).toBe('working');
        expect(persistedDuringFailure?.version).toBe(persistedBefore?.version);

        // 3. Fallback path when captureSessionTerminal rejects directly also preserves output
        let fallbackOutput = 'Codex ready\n';
        let fallbackFail = false;
        const rejectOnlyManager = {
          ...sessionManager,
          captureSessionTerminal: vi.fn(async () => {
            if (fallbackFail) {
              throw new Error('tmux socket temporarily busy');
            }
            return fallbackOutput;
          }),
        };
        const fallbackService = new AgentControlService({
          repositories,
          sessionManager: rejectOnlyManager as unknown as SessionManager,
          logger: createLogger('test:control-capture-reject'),
        });
        const fallbackSent = await fallbackService.sendPrompt({ target: 'existing', prompt: 'Check fallback' });
        fallbackOutput = 'Codex ready\nFallback retained answer\n';
        const fallbackBefore = await fallbackService.getTurn({ turnId: fallbackSent.turnId, outputMode: 'raw' });
        expect(fallbackBefore.output).toBe('Fallback retained answer\n');

        fallbackFail = true;
        const afterReject = await fallbackService.getTurn({ turnId: fallbackSent.turnId, outputMode: 'raw' });
        expect(afterReject.status).toBe('working');
        expect(afterReject.output).toBe('Fallback retained answer\n');
        expect(afterReject.version).toBe(fallbackBefore.version);

        // 4. Genuine empty capture with success=true still executes refresh normally
        captureState = { success: true, output: '' };
        const afterEmptySuccess = await detailedService.getTurn({ turnId: sent.turnId, outputMode: 'raw' });
        expect(afterEmptySuccess.status).toBe('working');
        expect(afterEmptySuccess.version).toBeGreaterThan(beforeFailure.version);
        expect(afterEmptySuccess.output).toBe('');
      });

      it('applies authoritative terminal session states (error, disconnected, done) when capture fails or throws without erasing retained output', async () => {
        const sendPromptSpy = sessionManager.sendPrompt;
        const callsBefore = sendPromptSpy.mock.calls.length;

        // Helper creates an isolated working turn with partial captured output, then switches capture to fail or reject
        const setupActiveTurn = async (mode: 'detailed-fail' | 'throw') => {
          let state: { success: boolean; output: string; shouldThrow?: boolean } = {
            success: true,
            output: 'Codex ready\n',
          };
          const mgr =
            mode === 'detailed-fail'
              ? {
                  ...sessionManager,
                  captureSessionTerminalDetailed: vi.fn(async () => state),
                  captureSessionTerminal: vi.fn(async () => state.output),
                }
              : {
                  ...sessionManager,
                  captureSessionTerminal: vi.fn(async () => {
                    if (state.shouldThrow) throw new Error('tmux pane disappeared');
                    return state.output;
                  }),
                };
          const svc = new AgentControlService({
            repositories,
            sessionManager: mgr as unknown as SessionManager,
            logger: createLogger(`test:control-terminal-${mode}`),
          });
          await repositories.sessions.save(session('existing', { status: 'working' }));
          const sent = await svc.sendPrompt({ target: 'existing', prompt: 'Inspect failure' });
          state.output = 'Codex ready\nRetained partial line 1\nRetained partial line 2\n';
          const initial = await svc.getTurn({ turnId: sent.turnId, outputMode: 'raw' });
          expect(initial.status).toBe('working');
          expect(initial.output).toBe('Retained partial line 1\nRetained partial line 2\n');
          return { svc, sent, initial, setFail: () => { state.success = false; state.output = ''; state.shouldThrow = true; } };
        };

        // 1. Active session + failed capture: retains output and stays working (still owns open turn)
        const errCase = await setupActiveTurn('detailed-fail');
        errCase.setFail();
        const stillWorking = await errCase.svc.getTurn({ turnId: errCase.sent.turnId, outputMode: 'raw' });
        expect(stillWorking.status).toBe('working');
        expect(stillWorking.output).toBe('Retained partial line 1\nRetained partial line 2\n');
        expect(stillWorking.version).toBe(errCase.initial.version);

        // Session becomes 'error' while capture still fails -> turn transitions to 'failed', output preserved, open turn retired
        await repositories.sessions.save(session('existing', { status: 'error' }));
        const onError = await errCase.svc.getTurn({ turnId: errCase.sent.turnId, outputMode: 'raw' });
        expect(onError.status).toBe('failed');
        expect(onError.output).toBe('Retained partial line 1\nRetained partial line 2\n');
        expect(onError.version).toBe(errCase.initial.version + 1);
        const persistedErr = await repositories.sessionHistory?.findTurnById(errCase.sent.turnId);
        expect(persistedErr?.status).toBe('failed');
        expect(persistedErr?.output).toBe('Retained partial line 1\nRetained partial line 2\n');
        expect(persistedErr?.outputGeneration).toBe(1);
        expect(persistedErr?.baseOffset).toBe(0);

        // Confirm open-turn association was retired (can accept a new prompt once session becomes working again)
        await repositories.sessions.save(session('existing', { status: 'working' }));
        const nextPromptAfterError = await errCase.svc.sendPrompt({ target: 'existing', prompt: 'Next prompt' });
        expect(nextPromptAfterError.turnId).not.toBe(errCase.sent.turnId);

        // 2. Session becomes 'disconnected' while captureSessionTerminal rejects -> 'failed' + preserved output
        const discCase = await setupActiveTurn('throw');
        discCase.setFail();
        await repositories.sessions.save(session('existing', { status: 'disconnected' }));
        const onDisconnected = await discCase.svc.getTurn({ turnId: discCase.sent.turnId, outputMode: 'raw' });
        expect(onDisconnected.status).toBe('failed');
        expect(onDisconnected.output).toBe('Retained partial line 1\nRetained partial line 2\n');
        expect(onDisconnected.version).toBe(discCase.initial.version + 1);
        const persistedDisc = await repositories.sessionHistory?.findTurnById(discCase.sent.turnId);
        expect(persistedDisc?.status).toBe('failed');
        expect(persistedDisc?.output).toBe('Retained partial line 1\nRetained partial line 2\n');

        // 3. Session becomes 'done' while capture fails -> 'completed' with retained output preserved and open turn retired
        const doneCase = await setupActiveTurn('detailed-fail');
        doneCase.setFail();
        await repositories.sessions.save(session('existing', { status: 'done' }));
        const onDone = await doneCase.svc.getTurn({ turnId: doneCase.sent.turnId, outputMode: 'raw' });
        expect(onDone.status).toBe('completed');
        expect(onDone.output).toBe('Retained partial line 1\nRetained partial line 2\n');
        expect(onDone.version).toBe(doneCase.initial.version + 1);
        const persistedDone = await repositories.sessionHistory?.findTurnById(doneCase.sent.turnId);
        expect(persistedDone?.status).toBe('completed');
        expect(persistedDone?.output).toBe('Retained partial line 1\nRetained partial line 2\n');

        // 4. Uncertain prompt with no output on 'done' + failed capture still keeps 'unknown' contract
        let failUncertain = false;
        const uncertainMgr = {
          ...sessionManager,
          sendPrompt: vi.fn(async () => {
            throw new PromptSubmissionError('tmux');
          }),
          captureSessionTerminalDetailed: vi.fn(async () =>
            failUncertain ? { success: false, output: '' } : { success: true, output: 'Codex ready\n' }
          ),
        };
        const uncertainSvc = new AgentControlService({
          repositories,
          sessionManager: uncertainMgr as unknown as SessionManager,
          logger: createLogger('test:control-terminal-uncertain'),
        });
        await repositories.sessions.save(session('existing', { status: 'idle' }));
        const uncertainSent = await uncertainSvc.sendPrompt({ target: 'existing', prompt: 'Maybe lost enter' });
        expect(uncertainSent.status).toBe('unknown');
        failUncertain = true;
        await repositories.sessions.save(session('existing', { status: 'done' }));
        const uncertainOnDone = await uncertainSvc.getTurn({ turnId: uncertainSent.turnId, outputMode: 'raw' });
        expect(uncertainOnDone.status).toBe('unknown');
        expect(uncertainOnDone.output).toBe('');

        // Only the explicit sendPrompt calls above occurred (no retries from failed capture refreshes)
        expect(sendPromptSpy.mock.calls.length).toBe(callsBefore + 4);
      });

      it('rejects getTurn maxBytes smaller than the next UTF-8 character in raw and compact modes and preserves BOM cursors', async () => {
        let captureOutput = 'Codex ready\n';
        const emojiMgr = {
          ...sessionManager,
          sendPrompt: vi.fn(async () => ({ delivered: true, deliveryMethod: 'tmux' })),
          captureSessionTerminal: vi.fn(async () => captureOutput),
        };
        const emojiService = new AgentControlService({
          repositories,
          sessionManager: emojiMgr as unknown as SessionManager,
          logger: createLogger('test:control-utf8-maxbytes'),
        });

        await repositories.sessions.save(session('existing', { status: 'idle' }));
        const sent = await emojiService.sendPrompt({ target: 'existing', prompt: 'Emit emoji and BOM' });

        // First page starts with 4-byte 🚀, followed by \uFEFF + 'done'
        captureOutput = 'Codex ready\n🚀\uFEFFdone\nWorked for 1s · done\n';
        for (const maxBytes of [1, 2, 3] as const) {
          await expect(
            emojiService.getTurn({ turnId: sent.turnId, maxBytes, outputMode: 'raw' }),
          ).rejects.toThrow(/invalid maxbytes/i);
          await expect(
            emojiService.getTurn({ turnId: sent.turnId, maxBytes, outputMode: 'compact' }),
          ).rejects.toThrow(/invalid maxbytes/i);
        }
        await expect(
          emojiService.getTurn({ turnId: sent.turnId, maxBytes: 0, outputMode: 'raw' }),
        ).rejects.toThrow(/invalid maxbytes/i);

        // Reading with >= 4 bytes succeeds, advances cursor cleanly, and preserves \uFEFF
        const page1 = await emojiService.getTurn({ turnId: sent.turnId, maxBytes: 4, outputMode: 'raw' });
        expect(page1.output).toBe('🚀');
        expect(page1.truncated).toBe(true);

        const page2 = await emojiService.getTurn({
          turnId: sent.turnId,
          cursor: page1.cursor,
          maxBytes: 7,
          outputMode: 'raw',
        });
        expect(page2.output).toBe('\uFEFFdone');
        expect(page2.truncated).toBe(true);

        // Smaller than 3-byte BOM at page2 boundary also fails rather than looping
        await expect(
          emojiService.getTurn({ turnId: sent.turnId, cursor: page1.cursor, maxBytes: 2, outputMode: 'raw' }),
        ).rejects.toThrow(/invalid maxbytes/i);

        const rest = await emojiService.getTurn({
          turnId: sent.turnId,
          cursor: page2.cursor,
          maxBytes: 1_024,
          outputMode: 'raw',
        });
        expect(rest.output).toBe('\nWorked for 1s · done\n');
        expect(rest.truncated).toBe(false);
        expect(rest.status).toBe('completed');
      });

      it('retries failed final saveTurn writes in background without polling or resend and flushes cleanly on dispose', async () => {
        vi.useFakeTimers();
        try {
          let captureOutput = 'Codex ready\n';
          const sendSpy = vi.fn(async () => ({ delivered: true, deliveryMethod: 'tmux' }));
          const captureSpy = vi.fn(async () => captureOutput);
          const customMgr = {
            ...sessionManager,
            sendPrompt: sendSpy,
            captureSessionTerminal: captureSpy,
          };

          const retryService = new AgentControlService({
            repositories,
            sessionManager: customMgr as unknown as SessionManager,
            logger: createLogger('test:control-persist-retry'),
          });

          await repositories.sessions.save(session('existing', { status: 'idle' }));
          const sent = await retryService.sendPrompt({ target: 'existing', prompt: 'Finish cleanly' });

          // Transient failure specifically on the final/terminal completed persistence
          const historyRepo = repositories.sessionHistory!;
          const saveSpy = vi.spyOn(historyRepo, 'saveTurn');
          saveSpy.mockRejectedValueOnce(new Error('transient sqlite busy on completion'));

          captureOutput = 'Codex ready\nFinal completed answer\nWorked for 1s · done\n';
          const completed = await retryService.getTurn({ turnId: sent.turnId, outputMode: 'raw' });
          expect(completed.status).toBe('completed');
          expect(completed.output).toContain('Final completed answer');

          // DB still has earlier status before retry fires
          const beforeRetry = await historyRepo.findTurnById(sent.turnId);
          expect(beforeRetry?.status).toBe('working');

          const captureCallsAtCompletion = captureSpy.mock.calls.length;
          const sendCallsAtCompletion = sendSpy.mock.calls.length;

          // Advance timers WITHOUT calling getTurn: background retry persists retained final state
          await vi.advanceTimersByTimeAsync(150);

          const afterRetry = await historyRepo.findTurnById(sent.turnId);
          expect(afterRetry?.status).toBe('completed');
          expect(afterRetry?.output).toContain('Final completed answer');
          expect(captureSpy.mock.calls.length).toBe(captureCallsAtCompletion);
          expect(sendSpy.mock.calls.length).toBe(sendCallsAtCompletion);

          // Simulate restart: reopened AgentControlService reads the recovered completed turn
          const restarted = new AgentControlService({
            repositories,
            sessionManager: customMgr as unknown as SessionManager,
            logger: createLogger('test:control-persist-restart'),
          });
          const reloaded = await restarted.getTurn({ turnId: sent.turnId, outputMode: 'raw' });
          expect(reloaded.status).toBe('completed');
          expect(reloaded.archived).toBe(true);
          expect(reloaded.output).toContain('Final completed answer');

          // Newer revision supersedes stale pending retry without overwriting newer version
          saveSpy.mockRejectedValueOnce(new Error('fail v2 write'));
          await repositories.sessions.save(session('existing', { status: 'idle' }));
          captureOutput = 'Codex ready\n';
          const sent2 = await retryService.sendPrompt({ target: 'existing', prompt: 'Supersede test' });
          captureOutput = 'Codex ready\nNewer completed answer\nWorked for 1s · done\n';
          await retryService.getTurn({ turnId: sent2.turnId, outputMode: 'raw' });
          const saved2 = await historyRepo.findTurnById(sent2.turnId);
          expect(saved2?.status).toBe('completed');
          expect(saved2?.output).toContain('Newer completed answer');

          // Permanent saveTurn failures stop after bounded retries instead of looping forever
          const permSaveSpy = vi.spyOn(historyRepo, 'saveTurn');
          permSaveSpy.mockRejectedValue(new Error('permanent storage failure'));
          await repositories.sessions.save(session('existing', { status: 'idle' }));
          captureOutput = 'Codex ready\n';
          const sentPerm = await retryService.sendPrompt({ target: 'existing', prompt: 'Permanent failure test' });
          const callsRightAfterSend = permSaveSpy.mock.calls.length;
          await vi.advanceTimersByTimeAsync(120_000);
          const callsAfterBoundedRetries = permSaveSpy.mock.calls.length;
          expect(callsAfterBoundedRetries).toBeGreaterThan(callsRightAfterSend);
          expect(callsAfterBoundedRetries).toBeLessThanOrEqual(callsRightAfterSend + 8);
          await vi.advanceTimersByTimeAsync(120_000);
          expect(permSaveSpy.mock.calls.length).toBe(callsAfterBoundedRetries);
          expect(sentPerm.turnId).toBeTruthy();
          permSaveSpy.mockRestore();

          // dispose() drains pending failed write BEFORE database closes and blocks post-dispose writes
          const localDb = createDatabase({ path: ':memory:', migrate: true });
          const localRepos = createRepositories(localDb.db);
          await localRepos.servers.save({
            id: 'host-1',
            name: 'Local host',
            host: 'user:secret@example.test',
            sshPort: 22,
            enabled: true,
          });
          await localRepos.projects.save({
            id: 'project-1',
            serverId: 'host-1',
            name: 'Spawnea',
            rootPath: '/repo',
            baseBranch: 'main',
          });
          await localRepos.agents.save({ id: 'agent-1', name: 'Codex', harness: 'codex', command: 'codex' });
          await localRepos.sessions.save(session('existing', { status: 'idle' }));

          let disposeCapture = 'Codex ready\n';
          const disposeService = new AgentControlService({
            repositories: localRepos,
            sessionManager: {
              ...sessionManager,
              sendPrompt: vi.fn(async () => ({ delivered: true, deliveryMethod: 'tmux' })),
              captureSessionTerminal: vi.fn(async () => disposeCapture),
            } as unknown as SessionManager,
            logger: createLogger('test:control-dispose-flush'),
          });

          const sent3 = await disposeService.sendPrompt({ target: 'existing', prompt: 'Flush before close' });
          const localSaveSpy = vi.spyOn(localRepos.sessionHistory!, 'saveTurn');
          localSaveSpy.mockRejectedValueOnce(new Error('transient fail before shutdown'));
          disposeCapture = 'Codex ready\nFlushed before db close\nWorked for 1s · done\n';
          await disposeService.getTurn({ turnId: sent3.turnId, outputMode: 'raw' });
          expect((await localRepos.sessionHistory!.findTurnById(sent3.turnId))?.status).toBe('working');

          await disposeService.dispose();
          const flushed = await localRepos.sessionHistory!.findTurnById(sent3.turnId);
          expect(flushed?.status).toBe('completed');
          expect(flushed?.output).toContain('Flushed before db close');

          const callsAfterDispose = localSaveSpy.mock.calls.length;
          localDb.close();
          await vi.advanceTimersByTimeAsync(30_000);
          expect(localSaveSpy.mock.calls.length).toBe(callsAfterDispose);

          await retryService.dispose();
        } finally {
          vi.useRealTimers();
        }
      });

      it('recovers pending turn request metadata when initial saveTurn fails, supersedes cleanly, retries transient request failures, and flushes on dispose', async () => {
        vi.useFakeTimers();
        try {
          const historyRepo = repositories.sessionHistory!;
          let captureOutput = 'Codex ready\n';
          const captureSpy = vi.fn(async () => captureOutput);
          const sendSpy = vi.fn(async () => ({ delivered: true, deliveryMethod: 'tmux' }));
          const customMgr = {
            ...sessionManager,
            sendPrompt: sendSpy,
            captureSessionTerminal: captureSpy,
          };

          const recoveryService = new AgentControlService({
            repositories,
            sessionManager: customMgr as unknown as SessionManager,
            logger: createLogger('test:control-request-recovery'),
          });

          // 1. First-ever saveTurn fails: request metadata must wait for parent instead of failing FK and dropping silently
          const saveTurnSpy = vi.spyOn(historyRepo, 'saveTurn');
          const saveRequestSpy = vi.spyOn(historyRepo, 'saveTurnRequest');
          saveTurnSpy.mockRejectedValueOnce(new Error('initial parent write failed'));

          const sent = await recoveryService.sendPrompt({
            target: 'existing',
            clientRequestId: 'r2-initial-fail',
            prompt: 'Recover initial parent and request',
          });

          expect(await historyRepo.findTurnById(sent.turnId)).toBeNull();
          expect(await historyRepo.findTurnRequest('existing', 'r2-initial-fail')).toBeNull();
          expect(saveRequestSpy).not.toHaveBeenCalled();

          const capturesAfterSend = captureSpy.mock.calls.length;
          const sendsAfterSend = sendSpy.mock.calls.length;

          // Advance timers WITHOUT polling getTurn or resending prompt
          await vi.advanceTimersByTimeAsync(150);

          const recoveredTurn = await historyRepo.findTurnById(sent.turnId);
          const recoveredRequest = await historyRepo.findTurnRequest('existing', 'r2-initial-fail');
          expect(recoveredTurn?.id).toBe(sent.turnId);
          expect(recoveredRequest).not.toBeNull();
          expect(recoveredRequest?.turnId).toBe(sent.turnId);
          expect(recoveredRequest?.clientRequestId).toBe('r2-initial-fail');
          expect(recoveredRequest?.fingerprintHash).toMatch(/^[a-f0-9]{64}$/);
          expect(recoveredRequest?.deliveryMethod).toBe('tmux');
          expect(recoveredRequest?.deliveryStatus).toBe('delivered');
          expect(recoveredRequest?.delivered).toBe(true);
          expect(captureSpy.mock.calls.length).toBe(capturesAfterSend);
          expect(sendSpy.mock.calls.length).toBe(sendsAfterSend);

          captureOutput = 'Codex ready\nInitial answer\nWorked for 1s · done\n';
          const completed1 = await recoveryService.getTurn({ turnId: sent.turnId, outputMode: 'raw' });
          expect(completed1.status).toBe('completed');

          // 2. Newer turn version supersedes failed initial write without dropping queued request metadata
          saveTurnSpy.mockRejectedValueOnce(new Error('initial parent write failed before supersede'));
          await repositories.sessions.save(session('existing', { status: 'idle' }));
          captureOutput = 'Codex ready\n';
          const sentSuperseded = await recoveryService.sendPrompt({
            target: 'existing',
            clientRequestId: 'r2-supersede-req',
            prompt: 'Supersede after initial parent failure',
          });
          expect(await historyRepo.findTurnById(sentSuperseded.turnId)).toBeNull();
          expect(await historyRepo.findTurnRequest('existing', 'r2-supersede-req')).toBeNull();

          captureOutput = 'Codex ready\nSuperseded completion answer\nWorked for 1s · done\n';
          await recoveryService.getTurn({ turnId: sentSuperseded.turnId, outputMode: 'raw' });

          const supersededTurn = await historyRepo.findTurnById(sentSuperseded.turnId);
          const supersededRequest = await historyRepo.findTurnRequest('existing', 'r2-supersede-req');
          expect(supersededTurn?.status).toBe('completed');
          expect(supersededTurn?.output).toContain('Superseded completion answer');
          expect(supersededRequest?.turnId).toBe(sentSuperseded.turnId);
          expect(supersededRequest?.deliveryStatus).toBe('delivered');
          expect(supersededRequest?.delivered).toBe(true);

          // 3. Transient saveTurnRequest failure after parent succeeded retries automatically
          saveRequestSpy.mockRejectedValueOnce(new Error('transient request metadata failure'));
          await repositories.sessions.save(session('existing', { status: 'idle' }));
          captureOutput = 'Codex ready\n';
          const sentTransientReq = await recoveryService.sendPrompt({
            target: 'existing',
            clientRequestId: 'r2-req-transient',
            prompt: 'Transient request metadata fail',
          });
          expect((await historyRepo.findTurnById(sentTransientReq.turnId))?.id).toBe(sentTransientReq.turnId);
          expect(await historyRepo.findTurnRequest('existing', 'r2-req-transient')).toBeNull();

          await vi.advanceTimersByTimeAsync(150);

          const retriedReq = await historyRepo.findTurnRequest('existing', 'r2-req-transient');
          expect(retriedReq?.turnId).toBe(sentTransientReq.turnId);
          expect(retriedReq?.deliveryMethod).toBe('tmux');
          expect(retriedReq?.deliveryStatus).toBe('delivered');
          expect(retriedReq?.delivered).toBe(true);

          captureOutput = 'Codex ready\nTransient request answer\nWorked for 1s · done\n';
          const completed3 = await recoveryService.getTurn({ turnId: sentTransientReq.turnId, outputMode: 'raw' });
          expect(completed3.status).toBe('completed');

          // 4. Permanent parent failure exhausts bounded retries and drops orphaned request without endless loops
          saveRequestSpy.mockClear();
          saveTurnSpy.mockRejectedValue(new Error('permanent parent storage failure'));
          await repositories.sessions.save(session('existing', { status: 'idle' }));
          const sentPermanent = await recoveryService.sendPrompt({
            target: 'existing',
            clientRequestId: 'r2-req-permanent-fail',
            prompt: 'Permanent failure stops cleanly',
          });
          const callsRightAfterPermanentSend = saveTurnSpy.mock.calls.length;
          await vi.advanceTimersByTimeAsync(120_000);
          const callsAfterBoundedRetries = saveTurnSpy.mock.calls.length;
          expect(callsAfterBoundedRetries).toBeGreaterThan(callsRightAfterPermanentSend);
          expect(callsAfterBoundedRetries).toBeLessThanOrEqual(callsRightAfterPermanentSend + 8);
          await vi.advanceTimersByTimeAsync(120_000);
          expect(saveTurnSpy.mock.calls.length).toBe(callsAfterBoundedRetries);
          expect(saveRequestSpy).not.toHaveBeenCalled();
          expect(await historyRepo.findTurnById(sentPermanent.turnId)).toBeNull();

          saveTurnSpy.mockRestore();
          saveRequestSpy.mockRestore();
          await recoveryService.dispose();

          // 5. dispose() drains both pending parent turn AND pending request metadata before db.close()
          const localDb = createDatabase({ path: ':memory:', migrate: true });
          const localRepos = createRepositories(localDb.db);
          await localRepos.servers.save({
            id: 'host-1',
            name: 'Local host',
            host: 'localhost',
            sshPort: 22,
            enabled: true,
          });
          await localRepos.projects.save({
            id: 'project-1',
            serverId: 'host-1',
            name: 'Spawnea',
            rootPath: '/repo',
            baseBranch: 'main',
          });
          await localRepos.agents.save({ id: 'agent-1', name: 'Codex', harness: 'codex', command: 'codex' });
          await localRepos.sessions.save(session('existing', { status: 'idle' }));

          const disposeService = new AgentControlService({
            repositories: localRepos,
            sessionManager: {
              ...sessionManager,
              sendPrompt: vi.fn(async () => ({ delivered: true, deliveryMethod: 'tmux' })),
              captureSessionTerminal: vi.fn(async () => 'Codex ready\n'),
            } as unknown as SessionManager,
            logger: createLogger('test:control-dispose-request-flush'),
          });

          const localTurnSpy = vi.spyOn(localRepos.sessionHistory!, 'saveTurn');
          const localReqSpy = vi.spyOn(localRepos.sessionHistory!, 'saveTurnRequest');
          localTurnSpy.mockRejectedValueOnce(new Error('transient initial write fail before dispose'));

          const sentDispose = await disposeService.sendPrompt({
            target: 'existing',
            clientRequestId: 'r2-dispose-req',
            prompt: 'Flush parent and request before close',
          });
          expect(await localRepos.sessionHistory!.findTurnById(sentDispose.turnId)).toBeNull();
          expect(await localRepos.sessionHistory!.findTurnRequest('existing', 'r2-dispose-req')).toBeNull();

          await disposeService.dispose();
          const flushedTurn = await localRepos.sessionHistory!.findTurnById(sentDispose.turnId);
          const flushedReq = await localRepos.sessionHistory!.findTurnRequest('existing', 'r2-dispose-req');
          expect(flushedTurn?.id).toBe(sentDispose.turnId);
          expect(flushedReq?.turnId).toBe(sentDispose.turnId);
          expect(flushedReq?.deliveryMethod).toBe('tmux');
          expect(flushedReq?.deliveryStatus).toBe('delivered');
          expect(flushedReq?.delivered).toBe(true);

          const turnCallsAtDispose = localTurnSpy.mock.calls.length;
          const reqCallsAtDispose = localReqSpy.mock.calls.length;
          localDb.close();
          await vi.advanceTimersByTimeAsync(30_000);
          expect(localTurnSpy.mock.calls.length).toBe(turnCallsAtDispose);
          expect(localReqSpy.mock.calls.length).toBe(reqCallsAtDispose);
        } finally {
          vi.useRealTimers();
        }
      });

      it('persists parent turn and request metadata across real private SQLite reopen after injected initial saveTurn failure', async () => {
        const tempDir = mkdtempSync(join(tmpdir(), 'spawnea-r2-sqlite-'));
        const dbPath = join(tempDir, 'control-r2.sqlite');
        let db1: ReturnType<typeof createDatabase> | undefined;
        let db2: ReturnType<typeof createDatabase> | undefined;
        try {
          if (process.platform !== 'win32') {
            expect(statSync(tempDir).mode & 0o777).toBe(0o700);
          }
          db1 = createDatabase({ path: dbPath, migrate: true });
          if (process.platform !== 'win32') {
            expect(statSync(dbPath).mode & 0o777).toBe(0o600);
          }
          const repos1 = createRepositories(db1.db);
          await repos1.servers.save({
            id: 'fictional-host',
            name: 'Fictional Local Host',
            host: 'localhost',
            sshPort: 22,
            enabled: true,
          });
          await repos1.projects.save({
            id: 'fictional-project',
            serverId: 'fictional-host',
            name: 'Fictional Project',
            rootPath: '/tmp/fictional-project',
            baseBranch: 'main',
          });
          await repos1.agents.save({
            id: 'fictional-agent',
            name: 'Fictional Codex',
            harness: 'codex',
            command: 'codex',
          });
          await repos1.sessions.save(
            session('file-session', {
              serverId: 'fictional-host',
              projectId: 'fictional-project',
              agentId: 'fictional-agent',
              status: 'idle',
            }),
          );

          const service1 = new AgentControlService({
            repositories: repos1,
            sessionManager: {
              ...sessionManager,
              sendPrompt: vi.fn(async () => ({ delivered: true, deliveryMethod: 'tmux' })),
              captureSessionTerminal: vi.fn(async () => 'Codex ready\n'),
            } as unknown as SessionManager,
            logger: createLogger('test:r2-file-sqlite-1'),
          });

          vi.spyOn(repos1.sessionHistory!, 'saveTurn').mockRejectedValueOnce(
            new Error('sqlite locked on initial turn'),
          );

          const sent = await service1.sendPrompt({
            target: 'file-session',
            clientRequestId: 'r2-file-req',
            prompt: 'Persist parent and request across SQLite close/reopen',
          });

          // Flush pending parent + request writes during graceful shutdown and close file DB
          await service1.dispose();
          db1.close();
          db1 = undefined;

          // Reopen file-backed SQLite database in a fresh service instance
          db2 = createDatabase({ path: dbPath, migrate: true });
          const repos2 = createRepositories(db2.db);
          const reopenedTurn = await repos2.sessionHistory!.findTurnById(sent.turnId);
          const reopenedReq = await repos2.sessionHistory!.findTurnRequest('file-session', 'r2-file-req');

          expect(reopenedTurn?.id).toBe(sent.turnId);
          expect(reopenedTurn?.sessionId).toBe('file-session');
          expect(reopenedTurn?.prompt).toBe('Persist parent and request across SQLite close/reopen');
          expect(reopenedReq?.turnId).toBe(sent.turnId);
          expect(reopenedReq?.clientRequestId).toBe('r2-file-req');
          expect(reopenedReq?.fingerprintHash).toMatch(/^[a-f0-9]{64}$/);
          expect(reopenedReq?.deliveryMethod).toBe('tmux');
          expect(reopenedReq?.deliveryStatus).toBe('delivered');
          expect(reopenedReq?.delivered).toBe(true);

          const service2 = new AgentControlService({
            repositories: repos2,
            sessionManager: sessionManager as unknown as SessionManager,
            logger: createLogger('test:r2-file-sqlite-2'),
          });
          const reloadedTurn = await service2.getTurn({ turnId: sent.turnId, outputMode: 'raw' });
          expect(reloadedTurn.turnId).toBe(sent.turnId);
          expect(reloadedTurn.archived).toBe(true);
        } finally {
          db1?.close();
          db2?.close();
          rmSync(tempDir, { recursive: true, force: true });
        }
      });
    });
  });
});
