import { describe, expect, it, vi } from 'vitest';
import {
  controlErrorEnvelope,
  createControlOperations,
  type ControlOperations,
} from './control-operations.js';
import type {
  AgentControlService,
  ScopedAgentControlService,
} from './agent-control-service.js';
import type { ControlListSessionsResult, ControlSendPromptResult } from '@spawnea/domain';

/** Calls registered operations the way the gateway does, keeping assertions close to the wire contract. */
function clientFor(operations: ControlOperations) {
  return {
    async callTool({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) {
      const result = await operations.call(name, args);
      if (result.ok) return { isError: false, structuredContent: result.value as any, content: [] as any[] };
      return {
        isError: true,
        structuredContent: controlErrorEnvelope(result.error) as any,
        content: [{ text: result.error.message }] as any[],
      };
    },
    async listTools() {
      return { tools: operations.names().map((name) => ({ name })) };
    },
  };
}

describe('Spawnea control operations contract', () => {
  async function connect(control: Partial<ScopedAgentControlService>) {
    return clientFor(createControlOperations(control as ScopedAgentControlService, { isScoped: true }));
  }

  async function connectRootModelTool(createSession: ReturnType<typeof vi.fn>) {
    return clientFor(createControlOperations({
      createRootSession: createSession,
      getState: vi.fn().mockResolvedValue({
        apiVersion: 'v1', sessions: [],
        hosts: [{ id: 'local', name: 'Local', enabled: true }],
        projects: [{ id: 'project', name: 'Project', hostId: 'local' }],
        harnesses: [{ id: 'codex', name: 'Codex', kind: 'codex' }],
      }),
    } as unknown as AgentControlService));
  }

  describe('operator root model schema through registered operations', () => {
    const request = {
      clientRequestId: 'literal-root', projectId: 'project', agentId: 'codex', task: 'Root task',
    };

    it.each(['', ' model', 'model ', 'mo del', 'model\tname', 'model\nname', 'model$unsafe', '-model', 'a'.repeat(241)])(
      'rejects raw invalid model %j without calling creation', async (model) => {
        const createSession = vi.fn();
        const client = await connectRootModelTool(createSession);
        const result = await client.callTool({ name: 'spawnea_create_session', arguments: { ...request, model } });
        expect(result.isError).toBe(true);
        expect(createSession).not.toHaveBeenCalled();
      },
    );

    it.each([undefined, 'Model.v1:Org/Family-Exact_ID', 'CaseSensitive', 'casesensitive', 'A'.repeat(240)])(
      'preserves the exact model/default %j at creation', async (model) => {
        const createSession = vi.fn().mockResolvedValue({
          apiVersion: 'v1', sessionCreated: true, rootSessionId: 'literal-root', sessionId: 'literal-root',
          session: { id: 'literal-root' }, replayed: false,
        });
        const client = await connectRootModelTool(createSession);
        const result = await client.callTool({
          name: 'spawnea_create_session', arguments: { ...request, ...(model === undefined ? {} : { model }) },
        });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ sessionId: 'literal-root' });
        expect(createSession).toHaveBeenCalledOnce();
        expect(createSession.mock.calls[0][0].model).toBe(model);
      },
    );
  });

  it('reports requested and currently observed values independently on each status call', async () => {
    const session = { id: 'status-session', name: 'Status', requestedModel: 'sonnet', requestedEffort: 'medium' };
    const observeHarnessSelection = vi.fn()
      .mockResolvedValueOnce({ effectiveModel: 'sonnet', effectiveEffort: 'medium' })
      .mockResolvedValueOnce({ effectiveModel: 'Sonnet 5.5', effectiveEffort: 'high' })
      .mockResolvedValueOnce({ effectiveEffort: 'high' })
      .mockResolvedValueOnce({});
    const client = await connect({
      getState: vi.fn().mockResolvedValue({ apiVersion: 'v1', sessions: [session] }),
      observeHarnessSelection,
    });
    for (const effective of [
      { effectiveModel: 'sonnet', effectiveEffort: 'medium' },
      { effectiveModel: 'Sonnet 5.5', effectiveEffort: 'high' },
      { effectiveEffort: 'high' },
      {},
    ]) {
      const result = await client.callTool({ name: 'spawnea_status', arguments: { sessionId: 'status-sess' } });
      expect(JSON.parse(JSON.stringify(result.structuredContent))).toEqual({
        apiVersion: 'v1', session: { ...session, ...effective },
      });
    }
    expect(observeHarnessSelection).toHaveBeenCalledTimes(4);
    expect(observeHarnessSelection).toHaveBeenCalledWith(session.id);
  });

  it('passes effort without requiring a model in either creation operation', async () => {
    const createRoot = vi.fn().mockResolvedValue({ sessionId: 'root' });
    const root = await connectRootModelTool(createRoot);
    const request = { projectId: 'project', agentId: 'codex', task: 'Root', effort: 'medium' };
    expect((await root.callTool({ name: 'spawnea_create_session', arguments: request })).isError).toBe(false);
    expect(createRoot).toHaveBeenCalledWith(expect.objectContaining({ model: undefined, effort: 'medium' }), expect.anything());
    const createChildSession = vi.fn().mockResolvedValue({ sessionId: 'child' });
    const child = await connect({ createChildSession });
    expect((await child.callTool({
      name: 'spawnea_create_child_session',
      arguments: { parentSession: 'root', task: 'Child', effort: 'high' },
    })).isError).toBe(false);
    expect(createChildSession).toHaveBeenCalledWith(expect.objectContaining({ effort: 'high' }));
  });

  it('forwards an independent originating issue through root and child operations', async () => {
    const originIssueUrl = 'https://github.com/example/other/issues/42';
    const createRoot = vi.fn().mockResolvedValue({ sessionId: 'root' });
    const root = await connectRootModelTool(createRoot);
    expect((await root.callTool({ name: 'spawnea_create_session', arguments: { projectId: 'project', agentId: 'codex', task: 'Independent task', originIssueUrl } })).isError).toBe(false);
    expect(createRoot).toHaveBeenCalledWith(expect.objectContaining({ task: 'Independent task', originIssueUrl }), expect.anything());
    const createChildSession = vi.fn().mockResolvedValue({ sessionId: 'child' });
    const child = await connect({ createChildSession });
    expect((await child.callTool({ name: 'spawnea_create_child_session', arguments: { parentSession: 'root', task: 'Child task', originIssueUrl } })).isError).toBe(false);
    expect(createChildSession).toHaveBeenCalledWith(expect.objectContaining({ task: 'Child task', originIssueUrl }));
  });

  it('exposes bounded integration preflight results', async () => {
    const preflightIntegration = vi.fn().mockResolvedValue({ apiVersion: 'v1', sessionId: 'child', conflictingFiles: ['shared.txt'], parentCommits: [], truncated: false });
    const client = await connect({ preflightIntegration });
    const result = await client.callTool({ name: 'spawnea_preflight_integration', arguments: { sessionId: 'child' } });
    expect(result.structuredContent).toMatchObject({ conflictingFiles: ['shared.txt'] });
    expect(preflightIntegration).toHaveBeenCalledWith('child');
  });

  it('exposes the shared-child close without a workspace deletion policy', async () => {
    const closeSharedChildSession = vi.fn().mockResolvedValue({ apiVersion: 'v1', sessionId: 'child', removed: true, workspacePreserved: true });
    const client = await connect({ closeSharedChildSession });
    const result = await client.callTool({ name: 'spawnea_close_shared_child', arguments: { sessionId: 'child', force: true } });
    expect(result.structuredContent).toMatchObject({ workspacePreserved: true });
    expect(closeSharedChildSession).toHaveBeenCalledWith('child', true);
  });

  it('publishes exactly the documented scoped operations without legacy aliases', async () => {
    const operations = createControlOperations({} as ScopedAgentControlService, { isScoped: true });
    const names = operations.names();
    expect(names).toEqual([
      'spawnea_list_sessions',
      'spawnea_catalog',
      'spawnea_status',
      'spawnea_create_session',
      'spawnea_create_child_session',
      'spawnea_send_prompt',
      'spawnea_get_turn',
      'spawnea_close_session',
      'spawnea_get_state',
      'spawnea_close_shared_child',
      'spawnea_preflight_integration',
      'spawnea_inspect_worktree',
      'spawnea_rename_session',
      'spawnea_activate',
      'spawnea_request_finalization',
      'spawnea_get_finalization_request',
      'spawnea_list_child_files',
      'spawnea_read_child_file',
      'spawnea_get_child_git_status',
      'spawnea_get_child_git_diff',
      'spawnea_list_child_artifacts',
    ]);
    expect(new Set(names).size).toBe(names.length);
    expect(names.every((name) => name.startsWith('spawnea_'))).toBe(true);
  });

  it('creates a child when a discovered harness entry lacks optional name fields', async () => {
    const createChildSession = vi.fn().mockResolvedValue({ apiVersion: 'v1', sessionId: 'child-1' });
    const getState = vi.fn().mockResolvedValue({
      apiVersion: 'v1', sessions: [{ id: 'root-1', host: { id: 'local' } }],
      harnesses: [{ id: 'local:sparse' }, { id: 'local:codex', name: 'Codex', harness: 'codex', kind: 'codex' }],
    });
    const client = await connect({ getState, createChildSession } as Partial<AgentControlService>);
    const result = await client.callTool({
      name: 'spawnea_create_child_session',
      arguments: { parentSession: 'root-1', task: 'Child', agentId: 'codex' },
    });
    expect(result.isError).toBe(false);
    expect(createChildSession).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'local:codex' }));
  });

  it('exposes only operator operations on an unscoped connection', async () => {
    const operations = createControlOperations({ createRootSession: vi.fn(), getState: vi.fn() } as unknown as AgentControlService);
    expect(operations.names()).toEqual([
      'spawnea_list_sessions',
      'spawnea_catalog',
      'spawnea_status',
      'spawnea_create_session',
      'spawnea_create_child_session',
      'spawnea_send_prompt',
      'spawnea_get_turn',
      'spawnea_close_session',
      'spawnea_get_state',
    ]);
  });

  it('renames a session and returns the updated session view', async () => {
    const renameSession = vi.fn().mockResolvedValue({
      apiVersion: 'v1',
      deliveredToRenderer: true,
      session: {
        id: 'session-1',
        name: 'Focused title',
        task: 'Original task',
        tmuxSessionName: 'spawnea-original-task',
        worktree: {
          managed: true,
          path: '/repo/worktrees/original-task',
          branch: 'spawnea/original-task',
          baseBranch: 'main',
        },
      },
    });
    const client = await connect({ renameSession } as Partial<AgentControlService>);

    const result = await client.callTool({
      name: 'spawnea_rename_session',
      arguments: { sessionId: 'session-1', title: '  Focused title  ' },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      apiVersion: 'v1',
      deliveredToRenderer: true,
      session: {
        id: 'session-1',
        name: 'Focused title',
        task: 'Original task',
        tmuxSessionName: 'spawnea-original-task',
      },
    });
    expect(renameSession).toHaveBeenCalledWith({ sessionId: 'session-1', title: 'Focused title' });
  });

  it('rejects blank and oversized titles at the schema boundary', async () => {
    const renameSession = vi.fn();
    const client = await connect({ renameSession } as Partial<AgentControlService>);

    for (const title of ['   ', 'x'.repeat(121)]) {
      const result = await client.callTool({
        name: 'spawnea_rename_session',
        arguments: { sessionId: 'session-1', title },
      });
      expect(result.isError).toBe(true);
    }
    expect(renameSession).not.toHaveBeenCalled();
  });

  it('returns a typed not-found error when rename fails', async () => {
    const renameSession = vi.fn().mockRejectedValue(new Error("Session 'missing' not found"));
    const client = await connect({ renameSession } as Partial<AgentControlService>);

    const result = await client.callTool({
      name: 'spawnea_rename_session',
      arguments: { sessionId: 'missing', title: 'Title' },
    });

    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        apiVersion: 'v1',
        error: { code: 'not_found', message: "Session 'missing' not found" },
      },
    });
  });

  it('does not expose unsupported batch creation', async () => {
    const createSessions = vi.fn();
    const client = await connect({ createSessions } as Partial<AgentControlService>);

    const rejected = await client.callTool({
      name: 'spawnea_create_sessions',
      arguments: { correlationId: 'batch', sessions: [] },
    });
    expect(rejected.isError).toBe(true);
    expect(createSessions).not.toHaveBeenCalled();
  });

  it('turns finalization into a pending request and reports its status', async () => {
    const pending = {
      id: '3d47ca17-70c0-43ac-96e9-464ddc1f28a4',
      clientRequestId: 'request-1',
      sessionId: 'session-1',
      sessionName: 'Session 1',
      branch: 'spawnea/task',
      baseBranch: 'main',
      worktreePath: '/repo/worktrees/task',
      action: 'close' as const,
      dirtyChanges: 'stash' as const,
      mode: 'ui-confirmation' as const,
      status: 'pending' as const,
      createdAt: '2026-08-27T10:00:00.000Z',
    };
    const requestFinalization = vi.fn().mockResolvedValue(pending);
    const getFinalizationRequest = vi.fn().mockReturnValue(pending);
    const client = await connect({ requestFinalization, getFinalizationRequest } as Partial<AgentControlService>);

    const requested = await client.callTool({
      name: 'spawnea_request_finalization',
      arguments: {
        clientRequestId: 'request-1', sessionId: 'session-1', action: 'close', dirtyChanges: 'stash',
      },
    });
    expect(requested.structuredContent).toMatchObject({ status: 'pending' });
    expect(requestFinalization).toHaveBeenCalledOnce();

    const observed = await client.callTool({
      name: 'spawnea_get_finalization_request', arguments: { requestId: pending.id },
    });
    expect(observed.structuredContent).toMatchObject({ id: pending.id, status: 'pending' });
  });

  it('exposes the explicit LLM validation signal for a direct close', async () => {
    const completed = {
      id: '3d47ca17-70c0-43ac-96e9-464ddc1f28a4',
      clientRequestId: 'validated-close-1',
      sessionId: 'session-1',
      sessionName: 'Session 1',
      branch: 'spawnea/task',
      baseBranch: 'main',
      worktreePath: '/repo/worktrees/task',
      action: 'close' as const,
      dirtyChanges: 'discard' as const,
      mode: 'agent-validated' as const,
      status: 'completed' as const,
      createdAt: '2026-08-27T10:00:00.000Z',
      resolvedAt: '2026-08-27T10:00:01.000Z',
      result: { action: 'close' as const, removed: true },
    };
    const requestFinalization = vi.fn().mockResolvedValue(completed);
    const client = await connect({ requestFinalization } as Partial<AgentControlService>);

    const result = await client.callTool({
      name: 'spawnea_request_finalization',
      arguments: {
        clientRequestId: 'validated-close-1',
        sessionId: 'session-1',
        action: 'close',
        dirtyChanges: 'discard',
        confirmation: 'llm-validated',
      },
    });

    expect(result.structuredContent).toMatchObject({
      mode: 'agent-validated',
      status: 'completed',
      result: { action: 'close', removed: true },
    });
    expect(requestFinalization).toHaveBeenCalledWith(expect.objectContaining({
      action: 'close',
      confirmation: 'llm-validated',
    }));
  });

  it('handles spawnea_create_child_session tool call', async () => {
    const childResult = {
      apiVersion: 'v1' as const,
      parentSessionId: 'parent-1',
      childAlias: 'child-1',
      sessionId: 'session-child-1',
      childSessionId: 'session-child-1',
      name: 'Child task',
      displayName: 'Child task',
      workspace: 'same-project' as const,
      workspaceMode: 'same-project' as const,
      status: 'starting' as const,
      initialStatus: 'starting' as const,
    };
    const createChildSession = vi.fn().mockResolvedValue(childResult);
    const client = await connect({ createChildSession } as Partial<AgentControlService>);

    const result = await client.callTool({
      name: 'spawnea_create_child_session',
      arguments: {
        parentSession: 'parent-1',
        task: 'Child task',
        workspace: 'same-project',
      },
    });

    expect(result.structuredContent).toMatchObject({
      sessionId: 'session-child-1',
      parentSessionId: 'parent-1',
      childAlias: 'child-1',
    });
    expect(createChildSession).toHaveBeenCalledWith({
      parentSession: 'parent-1',
      task: 'Child task',
      workspace: 'same-project',
    });
  });

  it.each([undefined, 'same-project'])('rejects baseBranch with workspace %s at the API boundary', async (workspace) => {
    const createChildSession = vi.fn();
    const client = await connect({ createChildSession });
    const result = await client.callTool({ name: 'spawnea_create_child_session', arguments: {
      parentSession: 'parent', task: 'Invalid base', baseBranch: 'develop', ...(workspace ? { workspace } : {}),
    } });
    expect(result.isError).toBe(true);
    expect(createChildSession).not.toHaveBeenCalled();
  });

  it('handles spawnea_create_child_session with explicit baseBranch', async () => {
    const childResult = {
      apiVersion: 'v1' as const,
      parentSessionId: 'parent-1',
      childAlias: 'child-1',
      sessionId: 'session-child-1',
      childSessionId: 'session-child-1',
      name: 'Child task',
      displayName: 'Child task',
      workspace: 'new-worktree' as const,
      workspaceMode: 'new-worktree' as const,
      baseCommit: '0123456789abcdef0123456789abcdef01234567',
      status: 'starting' as const,
      initialStatus: 'starting' as const,
    };
    const createChildSession = vi.fn().mockResolvedValue(childResult);
    const client = await connect({ createChildSession } as Partial<AgentControlService>);

    const result = await client.callTool({
      name: 'spawnea_create_child_session',
      arguments: {
        parentSession: 'parent-1',
        task: 'Child task',
        workspace: 'new-worktree',
        baseBranch: 'develop',
      },
    });

    expect(result.structuredContent).toMatchObject({
      sessionId: 'session-child-1',
      baseCommit: '0123456789abcdef0123456789abcdef01234567',
    });
    expect(createChildSession).toHaveBeenCalledWith({
      parentSession: 'parent-1',
      task: 'Child task',
      workspace: 'new-worktree',
      baseBranch: 'develop',
    });
  });

  it('handles spawnea_list_sessions tool call', async () => {
    const listResult: ControlListSessionsResult = {
      apiVersion: 'v1' as const,
      sessions: [
        {
          id: 'parent-1',
          name: 'Parent',
          task: 'Parent task',
          tmuxSessionName: 'spawnea-parent-1',
          status: 'working' as const,
          host: { id: 'srv-1', name: 'Dev Server' },
          project: { id: 'proj-1', name: 'Spawnea' },
          harness: { id: 'agent-1', name: 'Claude', command: 'claude' },
          creationSource: 'ui',
          worktree: { managed: false, path: '/repo', branch: 'main', baseBranch: 'main' },
          active: false,
          createdAt: '2026-09-03T00:00:00.000Z',
          lastActivityAt: '2026-09-03T00:00:00.000Z',
        },
      ],
    };
    const listSessions = vi.fn().mockResolvedValue(listResult);
    const client = await connect({ listSessions } as Partial<AgentControlService>);

    const result = await client.callTool({
      name: 'spawnea_list_sessions',
      arguments: {},
    });

    const response = result.structuredContent as ControlListSessionsResult;
    expect(response.apiVersion).toBe('v1');
    expect(response.sessions).toHaveLength(1);
    expect(response.sessions[0]?.id).toBe('parent-1');
    expect(response.sessions[0]?.harness.command).toBe('claude');
  });

  it('handles spawnea_send_prompt tool call', async () => {
    const sendResult: ControlSendPromptResult = {
      apiVersion: 'v1' as const,
      sessionId: 'session-child-1',
      delivered: true,
      deliveryMethod: 'pty',
      acceptedAt: '2026-09-03T00:00:01.000Z',
      turnId: '00000000-0000-4000-8000-000000000001',
      version: 2,
      status: 'working',
      replayed: false,
      message: 'Prompt submitted. Use spawnea_get_turn to read or wait for the response.',
    };
    const sendPrompt = vi.fn().mockResolvedValue(sendResult);
    const client = await connect({ sendPrompt } as Partial<AgentControlService>);

    const result = await client.callTool({
      name: 'spawnea_send_prompt',
      arguments: {
        target: 'session-child-1',
        prompt: 'Run test suite',
      },
    });

    expect(result.structuredContent).toMatchObject({
      delivered: true,
      deliveryMethod: 'pty',
      turnId: '00000000-0000-4000-8000-000000000001',
      message: 'Prompt submitted. Use spawnea_get_turn to read or wait for the response.',
    });
    expect(sendPrompt).toHaveBeenCalledWith({
      target: 'session-child-1',
      prompt: 'Run test suite',
    });
  });

  it('reads a tracked turn with bounded cursor options', async () => {
    const getTurn = vi.fn().mockResolvedValue({
      apiVersion: 'v1',
      turnId: '00000000-0000-4000-8000-000000000001',
      sessionId: 'session-child-1',
      status: 'needs_input',
      version: 3,
      cursor: '00000000-0000-4000-8000-000000000001:42',
      output: 'Should I update the documentation?',
      outputMode: 'compact',
      truncated: false,
      cursorExpired: false,
      extraction: 'none',
      confidence: 'low',
      omitted: [],
      changedAt: '2026-09-05T20:00:00.000Z',
    });
    const client = await connect({ getTurn } as Partial<AgentControlService>);

    const result = await client.callTool({
      name: 'spawnea_get_turn',
      arguments: {
        turnId: '00000000-0000-4000-8000-000000000001',
        afterVersion: 2,
        waitMs: 5_000,
        maxBytes: 16_384,
      },
    });

    expect(result.structuredContent).toMatchObject({
      status: 'needs_input',
      output: 'Should I update the documentation?',
      cursorExpired: false,
    });
    expect(getTurn).toHaveBeenCalledWith({
      turnId: '00000000-0000-4000-8000-000000000001',
      afterVersion: 2,
      waitMs: 5_000,
      maxBytes: 16_384,
    });
  });

  it('maps Invalid maxBytes turn read failures to invalid_request', async () => {
    const getTurn = vi.fn().mockRejectedValue(
      new Error('Invalid maxBytes (1): must be at least 4 bytes to read the next UTF-8 character without truncation'),
    );
    const operations = createControlOperations({ getTurn } as unknown as AgentControlService);
    const res = await operations.call('spawnea_get_turn', {
      turnId: '00000000-0000-4000-8000-000000000001',
      maxBytes: 1,
      outputMode: 'raw',
    });
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'invalid_request',
      },
    });
  });

  it('discovers AGY and Shell harnesses and returns selected harness on child creation via the control API', async () => {
    const mockState = {
      apiVersion: 'v1' as const,
      ui: { activeSessionId: 'root-1', activeTab: 'terminal' as const },
      sessions: [
        {
          id: 'root-1',
          name: 'Root Codex',
          task: 'Orchestration',
          host: { id: 'local-1', name: 'Local Host' },
          project: { id: 'proj-1', name: 'Spawnea' },
          harness: { id: 'local-1:codex', name: 'Codex CLI', command: 'codex' },
          worktree: { managed: true, path: '/repo', branch: 'main', baseBranch: 'main' },
          tmuxSessionName: 'spawnea-root-1',
          status: 'working' as const,
          creationSource: 'control' as const,
          active: true,
          createdAt: '2026-09-06T10:00:00.000Z',
          lastActivityAt: '2026-09-06T10:00:00.000Z',
        },
      ],
      hosts: [{ id: 'local-1', name: 'Local Host', enabled: true }],
      projects: [{ id: 'proj-1', name: 'Spawnea', hostId: 'local-1', rootPath: '/repo', baseBranch: 'main' }],
      harnesses: [
        { id: 'local-1:codex', agentId: 'local-1:codex', name: 'Codex CLI', harness: 'codex', kind: 'codex', command: 'codex' },
        { id: 'local-1:agy', agentId: 'local-1:agy', name: 'AGY Reviewer', harness: 'agy', kind: 'agy', command: 'agy' },
        { id: 'local-1:shell', agentId: 'local-1:shell', name: 'Interactive Shell', harness: 'shell', kind: 'shell', command: 'bash' },
      ],
      availableHarnesses: [
        { id: 'local-1:codex', agentId: 'local-1:codex', name: 'Codex CLI', harness: 'codex', kind: 'codex', command: 'codex' },
        { id: 'local-1:agy', agentId: 'local-1:agy', name: 'AGY Reviewer', harness: 'agy', kind: 'agy', command: 'agy' },
        { id: 'local-1:shell', agentId: 'local-1:shell', name: 'Interactive Shell', harness: 'shell', kind: 'shell', command: 'bash' },
      ],
      recentErrors: [],
    };

    const getState = vi.fn().mockResolvedValue(mockState);
    const createChildSession = vi.fn().mockImplementation(async (req) => ({
      apiVersion: 'v1' as const,
      sessionCreated: true as const,
      parentSessionId: req.parentSession,
      childAlias: 'child-1',
      sessionId: 'child-sess-1',
      childSessionId: 'child-sess-1',
      name: req.name || req.task,
      displayName: req.name || req.task,
      workspace: req.workspace,
      workspaceMode: req.workspace,
      agentId: req.agentId,
      harness: {
        id: req.agentId,
        name: req.agentId.includes('shell') ? 'Interactive Shell' : 'AGY Reviewer',
        command: req.agentId.includes('shell') ? 'bash' : 'agy',
        kind: req.agentId.includes('shell') ? 'shell' : 'agy',
      },
      status: 'starting' as const,
      initialStatus: 'starting' as const,
      startupStatus: 'starting' as const,
      promptStatus: 'not_requested' as const,
      replayed: false,
      parentBranch: 'main',
      parentWasDirty: false,
      excludedParentChanges: false,
    }));

    const client = await connect({ getState, createChildSession } as Partial<AgentControlService>);

    // Step 1: Call spawnea_get_state to discover available harnesses
    const stateResult = await client.callTool({ name: 'spawnea_get_state', arguments: {} });
    const content = stateResult.structuredContent as typeof mockState;
    expect(content.harnesses).toHaveLength(3);
    const discoveredIds = content.harnesses.map((h) => h.id);
    expect(discoveredIds).toContain('local-1:agy');
    expect(discoveredIds).toContain('local-1:shell');

    // Step 2: Launch Shell child
    const shellResult = await client.callTool({
      name: 'spawnea_create_child_session',
      arguments: {
        parentSession: 'root-1',
        task: 'Run test suite',
        agentId: 'local-1:shell',
        workspace: 'same-project',
      },
    });
    expect(shellResult.structuredContent).toMatchObject({
      sessionId: 'child-sess-1',
      agentId: 'local-1:shell',
      harness: {
        id: 'local-1:shell',
        kind: 'shell',
      },
    });

    // Step 3: Launch AGY child
    const agyResult = await client.callTool({
      name: 'spawnea_create_child_session',
      arguments: {
        parentSession: 'root-1',
        task: 'Review PR',
        agentId: 'local-1:agy',
        workspace: 'same-project',
      },
    });
    expect(agyResult.structuredContent).toMatchObject({
      sessionId: 'child-sess-1',
      agentId: 'local-1:agy',
      harness: {
        id: 'local-1:agy',
        kind: 'agy',
      },
    });
  });

  describe('operator operations', () => {
    async function connectCli(
      control: AgentControlService | ScopedAgentControlService,
      options?: { isScoped?: boolean },
    ) {
      return clientFor(createControlOperations(control, options));
    }

    it('rejects root creation when isScoped is true', async () => {
      const client = await connectCli({} as any, { isScoped: true });
      const result = await client.callTool({
        name: 'spawnea_create_session',
        arguments: { projectId: 'p1', task: 'Root task' },
      });
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain('Creating root sessions is not permitted from a scoped session context');
    });

    it('passes allowRemoteHost when creating root session through the operator operations', async () => {
      const createRootSession = vi.fn().mockResolvedValue({
        apiVersion: 'v1',
        sessionId: 'remote-root',
        sessionCreated: true,
      });
      const getState = vi.fn().mockResolvedValue({
        apiVersion: 'v1',
        sessions: [],
        hosts: [{ id: 'remote-1', name: 'Remote Server', enabled: true }],
        projects: [{ id: 'remote-1:proj', name: 'Project', hostId: 'remote-1' }],
        harnesses: [{ id: 'remote-1:shell', name: 'Shell', harness: 'shell', kind: 'shell' }],
      });

      const client = await connectCli({
        createRootSession,
        getState,
      } as unknown as AgentControlService);

      const result = await client.callTool({
        name: 'spawnea_create_session',
        arguments: {
          serverId: 'remote-1',
          projectId: 'remote-1:proj',
          agentId: 'remote-1:shell',
          task: 'Remote task',
          model: 'literal-model.v1',
        },
      });

      expect(result.structuredContent).toMatchObject({ sessionId: 'remote-root' });
      expect(createRootSession).toHaveBeenCalledWith(
        expect.objectContaining({ serverId: 'remote-1', projectId: 'remote-1:proj', model: 'literal-model.v1' }),
        { allowRemoteHost: true }
      );
    });

    it('defaults to local host when serverId is omitted even if remote host is listed first', async () => {
      const createRootSession = vi.fn().mockResolvedValue({
        apiVersion: 'v1',
        sessionId: 'local-root',
        sessionCreated: true,
      });
      const getState = vi.fn().mockResolvedValue({
        apiVersion: 'v1',
        sessions: [],
        hosts: [
          { id: 'remote-first', name: 'Remote Host', enabled: true },
          { id: 'local', name: 'Local Host', enabled: true },
        ],
        projects: [{ id: 'p1', name: 'Project 1', hostId: 'local' }],
        harnesses: [{ id: 'local:codex', name: 'Codex', kind: 'codex' }],
      });

      const client = await connectCli({
        createRootSession,
        getState,
      } as unknown as AgentControlService);

      const result = await client.callTool({
        name: 'spawnea_create_session',
        arguments: {
          projectId: 'p1',
          task: 'Default local task',
        },
      });

      expect(result.structuredContent).toMatchObject({ sessionId: 'local-root' });
      expect(createRootSession).toHaveBeenCalledWith(
        expect.objectContaining({ serverId: 'local' }),
        { allowRemoteHost: true }
      );
    });

    it('resolves default serverId from project hostId when serverId is omitted and host has custom id and name', async () => {
      const createRootSession = vi.fn().mockResolvedValue({
        apiVersion: 'v1',
        sessionId: 'dev-root',
        sessionCreated: true,
      });
      const getState = vi.fn().mockResolvedValue({
        apiVersion: 'v1',
        sessions: [],
        hosts: [
          { id: 'dev-workstation', name: 'Development Workstation', enabled: true },
        ],
        projects: [{ id: 'spawnea-proj', name: 'Spawnea', hostId: 'dev-workstation' }],
        harnesses: [{ id: 'dev-workstation:codex', name: 'Codex', kind: 'codex' }],
      });

      const client = await connectCli({
        createRootSession,
        getState,
      } as unknown as AgentControlService);

      const result = await client.callTool({
        name: 'spawnea_create_session',
        arguments: {
          projectId: 'spawnea-proj',
          task: 'Custom workstation task',
        },
      });

      expect(result.structuredContent).toMatchObject({ sessionId: 'dev-root' });
      expect(createRootSession).toHaveBeenCalledWith(
        expect.objectContaining({ serverId: 'dev-workstation', projectId: 'spawnea-proj' }),
        { allowRemoteHost: true }
      );
    });

    it('skips disabled unprefixed seed harness when selecting default harness for host', async () => {
      const createRootSession = vi.fn().mockResolvedValue({
        apiVersion: 'v1',
        sessionId: 'claude-root',
        sessionCreated: true,
      });
      const getState = vi.fn().mockResolvedValue({
        apiVersion: 'v1',
        sessions: [],
        hosts: [
          { id: 'dev-workstation', name: 'Development Workstation', enabled: true },
        ],
        projects: [{ id: 'spawnea-proj', name: 'Spawnea', hostId: 'dev-workstation' }],
        harnesses: [
          { id: 'codex', name: 'Codex', kind: 'codex' },
          { id: 'dev-workstation:claude', name: 'Claude', kind: 'claude' },
        ],
      });
      const isHarnessAvailableForHost = vi.fn().mockImplementation((harnessId: string, _hostId: string) => {
        if (harnessId === 'codex') return false;
        if (harnessId === 'dev-workstation:claude') return true;
        return false;
      });

      const client = await connectCli({
        createRootSession,
        getState,
        isHarnessAvailableForHost,
      } as unknown as AgentControlService);

      const result = await client.callTool({
        name: 'spawnea_create_session',
        arguments: {
          projectId: 'spawnea-proj',
          task: 'Select enabled harness',
        },
      });

      expect(result.structuredContent).toMatchObject({ sessionId: 'claude-root' });
      expect(createRootSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'dev-workstation:claude' }),
        { allowRemoteHost: true }
      );
    });

    it('calls closeChildSession when closing session on a scoped connection', async () => {
      const closeChildSession = vi.fn().mockResolvedValue({
        apiVersion: 'v1',
        sessionId: 'child-123',
        removed: true,
      });

      const client = await connectCli({
        closeChildSession,
        getState: vi.fn(),
      } as unknown as ScopedAgentControlService);

      const result = await client.callTool({
        name: 'spawnea_close_session',
        arguments: {
          sessionId: 'child-123',
          force: true,
        },
      });

      expect(result.structuredContent).toMatchObject({ sessionId: 'child-123', removed: true });
      expect(closeChildSession).toHaveBeenCalledWith('child-123', true);
    });
  });
});
