import { HarnessLaunchRegistry, resolveHarnessLaunchProfile } from './harness-launch-registry.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Repositories } from '@spawnea/db';
import {
  MAX_PERSISTED_TURN_OUTPUT_BYTES,
  SPAWNEA_CONTROL_API_VERSION,
  truncateUtf8Head,
  truncateUtf8Tail,
  utf8ByteLength,
  type ControlBootstrapState,
  type ControlCreateSessionRequest,
  type ControlCreateSessionResult,
  type ControlCreateSessionsRequest,
  type ControlCreateSessionsResult,
  type ControlErrorRecord,
  type ControlFinalizationAction,
  type ControlFinalizationConfirmation,
  type ControlFinalizationMode,
  type ControlFinalizationRequest,
  type ControlDirtyChangesPolicy,
  type ControlNavigationRequest,
  type ControlNavigationResult,
  type ControlRenameSessionRequest,
  type ControlRenameSessionResult,
  type ControlHarnessView,
  type ControlSessionView,
  type ControlStateSnapshot,
  type ControlUiState,
  type ControlWorktreeInspectionResult,
  type ControlCreateChildSessionRequest,
  type ControlCreateChildSessionResult,
  type ControlListSessionsResult,
  type ControlSendPromptRequest,
  type ControlSendPromptResult,
  type ControlGetTurnRequest,
  type ControlGetTurnResult,
  type ControlTurnCursorStatus,
  type ControlTurnStatus,
  type ControlAgentContextCall,
  type ControlAgentContextSnapshot,
  type FinishSessionOrigin,
  type FileEntry,
  type FileContentResult,
  type GitStatusResult,
  type GitDiffResult,
  type Artifact,
  type Agent,
  type Logger,
  type OperationalCatalog,
  type PersistedControlTurn,
  type SaveControlTurnInput,
  type SaveTurnRequestInput,
  type Server,
  type Session,
  isLoopbackHost,
} from '@spawnea/domain';
import type { SessionManager } from './session-manager.js';
import { detectPromptInTail, resolveHarnessOutputAdapter, StateDetector, stripAnsi } from '@spawnea/state';
import { PromptSubmissionError } from '@spawnea/hosts';

interface CachedBatchResult {
  fingerprint: string;
  result: ControlCreateSessionsResult;
}

interface CachedRootResult {
  fingerprint: string;
  result: ControlCreateSessionResult;
}

interface CachedChildResult {
  fingerprint: string;
  result: ControlCreateChildSessionResult;
}

interface FinalizationInput {
  clientRequestId: string;
  sessionId: string;
  action: ControlFinalizationAction;
  dirtyChanges?: ControlDirtyChangesPolicy;
  confirmation?: ControlFinalizationConfirmation;
  force?: boolean;
}

interface TrackedTurn {
  id: string;
  sessionId: string;
  harness: string;
  prompt: string;
  requestIds: Map<string, { fingerprint: string; result: ControlSendPromptResult }>;
  initialSnapshot: string;
  lastSnapshot: string;
  output: string;
  outputGeneration: number;
  baseOffset: number;
  version: number;
  status: Exclude<ControlTurnStatus, 'unchanged'>;
  createdAtMs: number;
  changedAt: string;
  observedWorking: boolean;
  outputChanges: number;
  promptDelimiterPairs: number;
  submissionUncertain?: boolean;
  interrupted?: boolean;
  truncated?: boolean;
  archived?: boolean;
  /** Digest of the last evaluated status window and when it last changed. */
  windowFingerprint?: string;
  windowStableSinceMs?: number;
}

const MAX_RETAINED_TURN_BYTES = MAX_PERSISTED_TURN_OUTPUT_BYTES;
const DEFAULT_TURN_READ_BYTES = 32_768;
const MAX_TURN_READ_BYTES = 131_072;
const MAX_TURN_WAIT_MS = 30_000;
const TURN_PERSIST_RETRY_BASE_MS = 100;
const TURN_PERSIST_RETRY_MAX_MS = 5_000;
const MAX_TURN_PERSIST_RETRIES = 8;
const MAX_PENDING_TURN_REQUESTS = 500;
const MAX_TRACKED_PERSISTED_TURN_IDS = 1_000;

interface PendingTurnWrite {
  input: SaveControlTurnInput;
  attempts: number;
  nextRetryAtMs: number;
}

interface PendingTurnRequestWrite {
  input: SaveTurnRequestInput;
  attempts: number;
  nextRetryAtMs: number;
}
/**
 * A turn whose status comes from the quiet fallback (no rule matched) is
 * completed only after it produced output and the evaluated window stayed
 * identical for this long, measured by elapsed time rather than by checks.
 */
export const STABLE_SCREEN_COMPLETION_MS = 30_000;

export interface AgentControlServiceOptions {
  repositories: Repositories;
  sessionManager: SessionManager;
  logger: Logger;
  notifyNavigate?: (state: ControlUiState) => boolean;
  notifyFinalizationRequested?: (request: ControlFinalizationRequest) => boolean;
  notifyDataChanged?: () => boolean;
  getActiveCatalog?: () => OperationalCatalog | null;
  stateDetector?: StateDetector;
}

export interface ScopedAgentControlService {
  closeSharedChildSession(sessionId: string, force?: boolean): ReturnType<SessionManager['closeSharedChildSession']>;
  closeChildSession(sessionId: string, force?: boolean): Promise<{ apiVersion: typeof SPAWNEA_CONTROL_API_VERSION; sessionId: string; removed: boolean }>;
  preflightIntegration(sessionId: string): ReturnType<SessionManager['preflightIntegration']>;
  getState(): Promise<ControlStateSnapshot>;
  observeHarnessSelection(sessionId: string): Promise<Pick<ControlSessionView, 'effectiveModel' | 'effectiveEffort'>>;
  createSessions(request: ControlCreateSessionsRequest): Promise<ControlCreateSessionsResult>;
  inspectWorktree(sessionId: string): Promise<ControlWorktreeInspectionResult>;
  renameSession(request: ControlRenameSessionRequest): Promise<ControlRenameSessionResult>;
  createChildSession(request: ControlCreateChildSessionRequest): Promise<ControlCreateChildSessionResult>;
  listSessions(): Promise<ControlListSessionsResult>;
  sendPrompt(request: ControlSendPromptRequest): Promise<ControlSendPromptResult>;
  getTurn(request: ControlGetTurnRequest): Promise<ControlGetTurnResult>;
  listChildFiles(sessionId: string, subPath?: string): Promise<{ apiVersion: 'v1'; sessionId: string; entries: FileEntry[]; truncated: boolean }>;
  readChildFile(sessionId: string, path: string, maxBytes?: number): Promise<{ apiVersion: 'v1'; sessionId: string; file: FileContentResult }>;
  getChildGitStatus(sessionId: string): Promise<{ apiVersion: 'v1'; sessionId: string; status: GitStatusResult }>;
  getChildGitDiff(sessionId: string, filePath?: string, maxLines?: number): Promise<{ apiVersion: 'v1'; sessionId: string; diff: GitDiffResult }>;
  listChildArtifacts(sessionId: string): Promise<{ apiVersion: 'v1'; sessionId: string; artifacts: Artifact[]; truncated: boolean }>;
  navigate(request: ControlNavigationRequest): Promise<ControlNavigationResult>;
  requestFinalization(input: FinalizationInput): Promise<ControlFinalizationRequest>;
  getFinalizationRequest(requestId: string): ControlFinalizationRequest | Promise<ControlFinalizationRequest>;
}

export interface BootstrapAgentControlService {
  getState(): Promise<ControlBootstrapState>;
  createSession(request: ControlCreateSessionRequest): Promise<ControlCreateSessionResult>;
  isHarnessAvailableForHost?(harnessId: string, hostId: string): boolean;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string {
  const message = errorMessage(error).toLowerCase();
  if (message.includes('not found')) return 'not_found';
  if (message.includes('already') || message.includes('in progress')) return 'conflict';
  if (message.includes('required') || message.includes('invalid')) return 'invalid_request';
  return 'operation_failed';
}

function isLocalControlHost(server: Server): boolean {
  const hasDirectSshSettings = Boolean(
    server.sshConfigAlias || server.sshUser || server.sshPort !== 22,
  );
  return isLoopbackHost(server.host) && !hasDirectSshSettings;
}

export class AgentControlService {
  private readonly harnessLaunchRegistry = new HarnessLaunchRegistry();
  private readonly repos: Repositories;
  private readonly sessionManager: SessionManager;
  private readonly logger: Logger;
  private readonly notifyNavigate?: (state: ControlUiState) => boolean;
  private readonly notifyFinalizationRequested?: (request: ControlFinalizationRequest) => boolean;
  private readonly notifyDataChanged?: () => boolean;
  private readonly getActiveCatalog?: () => OperationalCatalog | null;
  private readonly batchResults = new Map<string, CachedBatchResult>();
  private readonly rootResults = new Map<string, CachedRootResult>();
  private readonly rootRequestsInFlight = new Map<string, {
    fingerprint: string;
    promise: Promise<ControlCreateSessionResult>;
  }>();
  private readonly finalizationRequests = new Map<string, ControlFinalizationRequest>();
  private readonly finalizationRequestIds = new Map<string, { fingerprint: string; requestId: string }>();
  private readonly recentErrors: ControlErrorRecord[] = [];
  private readonly childResults = new Map<string, CachedChildResult>();
  private readonly childRequestsInFlight = new Map<string, { fingerprint: string; promise: Promise<ControlCreateChildSessionResult> }>();
  private readonly turns = new Map<string, TrackedTurn>();
  private readonly pendingTurnWrites = new Map<string, PendingTurnWrite>();
  private readonly pendingTurnRequestWrites = new Map<string, PendingTurnRequestWrite>();
  private readonly persistedTurnIds = new Set<string>();
  private readonly turnPersistLocks = new Map<string, Promise<void>>();
  private readonly promptRequestIds = new Map<string, string>();
  private readonly openTurnBySession = new Map<string, string>();
  private readonly promptLocks = new Map<string, Promise<void>>();
  private readonly contextCalls = new Map<string, ControlAgentContextCall[]>();
  private readonly finalizationOwners = new Map<string, string>();
  private readonly stateDetector: StateDetector;
  private restorePromise: Promise<void> | null = null;
  private persistRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private persistRetryLoopPromise: Promise<void> | null = null;
  private disposed = false;
  private disposingPromise: Promise<void> | null = null;
  private uiState: ControlUiState = { activeSessionId: null, activeTab: 'terminal' };

  constructor(options: AgentControlServiceOptions) {
    this.repos = options.repositories;
    this.sessionManager = options.sessionManager;
    this.logger = options.logger;
    this.notifyNavigate = options.notifyNavigate;
    this.notifyFinalizationRequested = options.notifyFinalizationRequested;
    this.notifyDataChanged = options.notifyDataChanged;
    this.getActiveCatalog = options.getActiveCatalog;
    this.stateDetector = options.stateDetector ?? new StateDetector();
  }

  setUiState(state: ControlUiState): void {
    this.uiState = { ...state };
  }

  preflightIntegration(sessionId: string) {
    return this.sessionManager.preflightIntegration(sessionId);
  }

  closeSharedChildSession(sessionId: string, force?: boolean) {
    return this.sessionManager.closeSharedChildSession(sessionId, force);
  }

  closeChildSession(sessionId: string, force?: boolean) {
    return this.closeSession(sessionId, force);
  }

  async closeSession(
    sessionId: string,
    force = false,
  ): Promise<{ apiVersion: typeof SPAWNEA_CONTROL_API_VERSION; sessionId: string; removed: boolean }> {
    const session = await this.repos.sessions.findById(sessionId);
    if (!session) throw new Error(`Session '${sessionId}' not found`);
    if (!force && ['working', 'starting'].includes(session.status)) {
      throw new Error(`Session '${sessionId}' is currently ${session.status}; pass force=true to close`);
    }

    if (session.managedWorktree) {
      const result = await this.sessionManager.finishSession(
        sessionId,
        'close',
        { stashChanges: false },
        'agent-validated'
      );
      this.notifyDataChanged?.();
      return { apiVersion: SPAWNEA_CONTROL_API_VERSION, sessionId, removed: result.removed };
    }

    await this.sessionManager.deleteSession(sessionId, 'leave-children');
    if (await this.repos.sessions.findById(sessionId)) {
      throw new Error(`Session '${sessionId}' runtime stopped but session record could not be removed`);
    }
    this.notifyDataChanged?.();
    return { apiVersion: SPAWNEA_CONTROL_API_VERSION, sessionId, removed: true };
  }

  createBootstrapControl(): BootstrapAgentControlService {
    return {
      getState: () => this.getBootstrapState(),
      createSession: (request) => this.createRootSession(request),
      isHarnessAvailableForHost: (harnessId, hostId) => this.isHarnessAvailableForHost(harnessId, hostId),
    };
  }

  async createScopedControl(
    sessionOrRootId: string,
    options: { allowRootPrompts?: boolean; allowChildSession?: boolean } = {},
  ): Promise<ScopedAgentControlService> {
    const allowRootPrompts = options.allowRootPrompts === true;
    const allowChildSession = options.allowChildSession === true;

    const caller = await this.repos.sessions.findById(sessionOrRootId);
    if (!caller) {
      throw new Error('Session identity is not an active local root');
    }
    const isChild = Boolean(caller.parentSessionId);
    if (isChild && !allowChildSession) {
      throw new Error('Session identity is not an active local root');
    }

    let root = caller;
    while (root.parentSessionId) {
      const parent = await this.repos.sessions.findById(root.parentSessionId);
      if (!parent) {
        throw new Error('Session identity is not an active local root');
      }
      root = parent;
    }
    const rootSessionId = root.id;

    const validateRoot = async () => {
      const currentCaller = await this.repos.sessions.findById(sessionOrRootId);
      if (!currentCaller || ['done', 'error', 'disconnected'].includes(currentCaller.status)) {
        throw new Error('Session identity is not an active local root');
      }
      const currentRoot = await this.repos.sessions.findById(rootSessionId);
      const server = currentRoot ? await this.repos.servers.findById(currentRoot.serverId) : null;
      if (!currentRoot || !server?.enabled || !isLocalControlHost(server) ||
          ['done', 'error', 'disconnected'].includes(currentRoot.status)) {
        throw new Error('Session identity is not an active local root');
      }
      return currentRoot;
    };
    const resolveInScope = async (sessionId: string, allowRoot = false): Promise<Session> => {
      const currentRoot = await validateRoot();
      const session = await this.repos.sessions.findById(sessionId);
      if (!session) {
        throw new Error('Session is outside the authenticated control scope');
      }
      const isRoot = session.id === currentRoot.id;
      const isCaller = session.id === sessionOrRootId;
      const isRootChildOrSibling = session.parentSessionId === currentRoot.id;
      const isCallerChild = session.parentSessionId === sessionOrRootId;
      if (!isRoot && !isCaller && !isRootChildOrSibling && !isCallerChild) {
        throw new Error('Session is outside the authenticated control scope');
      }
      if (!allowRoot && isRoot) {
        throw new Error('Session is outside the authenticated control scope');
      }
      return session;
    };

    const rootServer = await this.repos.servers.findById(root.serverId);
    const localHost = rootServer && isLocalControlHost(rootServer);
    const rootActive = !['done', 'error', 'disconnected'].includes(root.status);
    const callerActive = !['done', 'error', 'disconnected'].includes(caller.status);
    if (!rootServer?.enabled || !localHost || !rootActive || !callerActive) {
      throw new Error('Session identity is not an active local root');
    }

    const scoped: ScopedAgentControlService = {
      closeSharedChildSession: async (sessionId, force) => {
        await resolveInScope(sessionId);
        return this.closeSharedChildSession(sessionId, force);
      },
      closeChildSession: async (sessionId, force) => {
        const session = await resolveInScope(sessionId, true);
        if (session.id === rootSessionId) {
          throw new Error('Root session cannot be closed from within scoped session control');
        }
        if (session.managedWorktree) {
          return this.closeSession(sessionId, force);
        }
        return this.closeSharedChildSession(sessionId, force);
      },
      preflightIntegration: async (sessionId) => {
        await resolveInScope(sessionId);
        return this.sessionManager.preflightIntegration(sessionId);
      },
      getState: async () => {
        const currentRoot = await validateRoot();
        const state = await this.getState();
        const sessions = state.sessions.filter((item) =>
          item.id === rootSessionId ||
          item.parentSessionId === rootSessionId ||
          item.id === sessionOrRootId ||
          item.parentSessionId === sessionOrRootId
        );
        const hostIds = new Set(sessions.map((item) => item.host?.id));
        const projectIds = new Set(sessions.map((item) => item.project?.id));
        const allAgents = await this.repos.agents.findAll();
        const availableHarnesses: ControlHarnessView[] = allAgents
          .filter((agent) => this.isHarnessAvailableForHost(agent.id, currentRoot.serverId))
          .map((agent) => this.toHarnessView(agent));
        return {
          ...state,
          ui: state.ui.activeSessionId && sessions.some((item) => item.id === state.ui.activeSessionId) ? state.ui : { ...state.ui, activeSessionId: null },
          sessions,
          hosts: state.hosts.filter((item) => hostIds.has(item.id)),
          projects: state.projects.filter((item) => projectIds.has(item.id)),
          harnesses: availableHarnesses,
          availableHarnesses,
          recentErrors: [],
        };
      },
      observeHarnessSelection: async (sessionId) => {
        await resolveInScope(sessionId, true);
        return this.observeHarnessSelection(sessionId);
      },
      createSessions: async () => {
        throw new Error('Batch session creation is not available through scoped control');
      },
      inspectWorktree: async (sessionId) => {
        await resolveInScope(sessionId, true);
        return this.inspectWorktree(sessionId);
      },
      renameSession: async (request) => {
        await resolveInScope(request.sessionId, true);
        return this.renameSession(request);
      },
      createChildSession: async (request) => {
        const currentRoot = await validateRoot();
        const parentId = request.parentSession ?? currentRoot.id;
        const parent = await resolveInScope(parentId, true);
        const effectiveParentId = parent.parentSessionId ? currentRoot.id : parent.id;
        return this.createChildSession({
          ...request,
          parentSession: effectiveParentId,
        });
      },
      listSessions: async () => {
        await validateRoot();
        const state = await this.getState();
        return {
          apiVersion: state.apiVersion,
          sessions: state.sessions.filter((item) =>
            item.id === rootSessionId ||
            item.parentSessionId === rootSessionId ||
            item.id === sessionOrRootId ||
            item.parentSessionId === sessionOrRootId
          ),
        };
      },
      sendPrompt: async (request) => {
        let target = await this.repos.sessions.findById(request.target);
        if (request.parentSession && request.parentSession !== rootSessionId && request.parentSession !== sessionOrRootId) {
          throw new Error('Session is outside the authenticated control scope');
        }
        if (!target) target = await this.repos.sessions.findByParentAndAlias(rootSessionId, request.target);
        if (!target && isChild) target = await this.repos.sessions.findByParentAndAlias(sessionOrRootId, request.target);
        if (!target) throw new Error('Session is outside the authenticated control scope');
        if (target.id === sessionOrRootId && (isChild || !allowRootPrompts)) {
          throw new Error('Session is outside the authenticated control scope');
        }
        if (target.id === rootSessionId && !allowRootPrompts) {
          throw new Error('Session is outside the authenticated control scope');
        }
        await resolveInScope(target.id, allowRootPrompts);
        return this.sendPrompt({ ...request, target: target.id });
      },
      getTurn: async (request) => {
        await this.restorePersistedHistory();
        const liveTurn = this.turns.get(request.turnId);
        const sessionId = liveTurn?.sessionId ?? (await this.repos.sessionHistory?.findTurnById(request.turnId))?.sessionId;
        if (!sessionId) throw new Error(`Turn '${request.turnId}' not found`);
        await resolveInScope(sessionId, allowRootPrompts);
        return this.getTurn(request);
      },
      listChildFiles: async (sessionId, subPath) => {
        await resolveInScope(sessionId);
        return this.listChildFiles(sessionId, subPath);
      },
      readChildFile: async (sessionId, path, maxBytes) => {
        await resolveInScope(sessionId);
        return this.readChildFile(sessionId, path, maxBytes);
      },
      getChildGitStatus: async (sessionId) => {
        await resolveInScope(sessionId);
        return this.getChildGitStatus(sessionId);
      },
      getChildGitDiff: async (sessionId, filePath, maxLines) => {
        await resolveInScope(sessionId);
        return this.getChildGitDiff(sessionId, filePath, maxLines);
      },
      listChildArtifacts: async (sessionId) => {
        await resolveInScope(sessionId);
        return this.listChildArtifacts(sessionId);
      },
      navigate: async (request) => {
        let target = await this.repos.sessions.findById(request.sessionId);
        if (!target && request.parentSessionId) target = await this.repos.sessions.findByParentAndAlias(request.parentSessionId, request.sessionId);
        if (!target) throw new Error('Session is outside the authenticated control scope');
        await resolveInScope(target.id, true);
        return this.navigate({ ...request, sessionId: target.id });
      },
      requestFinalization: async (input) => {
        await resolveInScope(input.sessionId);
        // Discard is always a human decision in the scoped orchestration contract.
        const request = await this.requestFinalization(input.dirtyChanges === 'discard'
          ? { ...input, confirmation: undefined } : input, rootSessionId);
        this.finalizationOwners.set(request.id, rootSessionId);
        return request;
      },
      getFinalizationRequest: async (requestId) => {
        const request = this.getFinalizationRequest(requestId);
        // Successful close removes the session. Keep its result queryable by
        // the requesting root without relying on a now-deleted relationship.
        if (this.finalizationOwners.get(requestId) !== rootSessionId) await resolveInScope(request.sessionId);
        return request;
      },
    };
    return this.withCallRecording(rootSessionId, scoped, validateRoot);
  }

  private boundedContextValue(value: unknown): unknown {
    const secretKey = /(token|password|secret|credential|private.?key|authorization)/i;
    const secretValue = /(-----BEGIN (?:OPENSSH|RSA|EC|DSA) PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,})\b)/g;
    const redact = (input: unknown, depth: number): unknown => {
      if (depth > 8) return '[TRUNCATED]';
      if (Array.isArray(input)) return input.slice(0, 100).map((item) => redact(item, depth + 1));
      if (input && typeof input === 'object') {
        return Object.fromEntries(Object.entries(input as Record<string, unknown>).slice(0, 100).map(([key, item]) => [
          key,
          secretKey.test(key) ? '[REDACTED]' : redact(item, depth + 1),
        ]));
      }
      if (typeof input === 'string') {
        const redacted = input.replace(secretValue, '[REDACTED]');
        return redacted.length > 32_768 ? `${redacted.slice(0, 32_768)}\n[TRUNCATED]` : redacted;
      }
      return input;
    };
    return redact(value, 0);
  }

  private withCallRecording(rootSessionId: string, control: ScopedAgentControlService, validateRoot: () => Promise<Session>): ScopedAgentControlService {
    return new Proxy(control, {
      get: (target, property, receiver) => {
        const original = Reflect.get(target, property, receiver);
        if (typeof original !== 'function') return original;
        return async (...args: unknown[]) => {
          const startedAt = new Date().toISOString();
          try {
            await validateRoot();
            const response = await original(...args);
            this.recordContextCall(rootSessionId, String(property), args, response, startedAt);
            return response;
          } catch (error) {
            this.recordContextCall(rootSessionId, String(property), args, undefined, startedAt, errorMessage(error));
            throw error;
          }
        };
      },
    });
  }

  private recordContextCall(rootSessionId: string, operation: string, request: unknown, response: unknown, startedAt: string, error?: string): void {
    const calls = this.contextCalls.get(rootSessionId) ?? [];
    const unchanged = operation === 'getTurn' && (response as { status?: string } | undefined)?.status === 'unchanged';
    const prior = calls.at(-1);
    if (unchanged && prior?.operation === operation && prior.status === 'unchanged' &&
        (prior.response as { turnId?: string } | undefined)?.turnId === (response as { turnId?: string } | undefined)?.turnId) {
      prior.repeatCount += 1;
      prior.completedAt = new Date().toISOString();
      prior.response = this.boundedContextValue(response);
    } else {
      calls.push({
        id: randomUUID(),
        operation,
        status: error ? 'failed' : unchanged ? 'unchanged' : 'completed',
        startedAt,
        completedAt: new Date().toISOString(),
        repeatCount: 1,
        request: this.boundedContextValue(request),
        response: error ? undefined : this.boundedContextValue(response),
        error: error ? String(this.boundedContextValue(error)) : undefined,
      });
    }
    if (calls.length > 200) calls.splice(0, calls.length - 200);
    this.contextCalls.set(rootSessionId, calls);
    this.notifyDataChanged?.();
  }

  async getAgentContext(sessionId: string): Promise<ControlAgentContextSnapshot> {
    const session = await this.repos.sessions.findById(sessionId);
    if (!session) throw new Error(`Session '${sessionId}' not found`);
    const rootSessionId = session.parentSessionId ?? session.id;
    const calls = this.contextCalls.get(rootSessionId);
    return {
      apiVersion: SPAWNEA_CONTROL_API_VERSION,
      rootSessionId,
      available: Boolean(calls),
      volatileNotice: calls
        ? 'Context is volatile and remains available only until Spawnea restarts.'
        : 'Prior volatile agent context is unavailable. Spawnea does not persist orchestration transcripts.',
      calls: calls?.map((call) => ({ ...call })) ?? [],
    };
  }

  async getAgentContextTurn(sessionId: string, turnId: string, outputMode: 'compact' | 'raw'): Promise<ControlGetTurnResult> {
    const session = await this.repos.sessions.findById(sessionId);
    const turn = this.turns.get(turnId);
    const child = turn ? await this.repos.sessions.findById(turn.sessionId) : null;
    const rootId = session?.parentSessionId ?? session?.id;
    if (!rootId || !turn || !child || (child.id !== rootId && child.parentSessionId !== rootId)) throw new Error('Turn context is unavailable for this session');
    if (outputMode !== 'compact' && outputMode !== 'raw') throw new Error('Invalid output mode');
    return this.boundedContextValue(this.readTurn(turn, { turnId, outputMode, maxBytes: DEFAULT_TURN_READ_BYTES })) as ControlGetTurnResult;
  }

  private rememberError(operation: string, error: unknown): void {
    const record: ControlErrorRecord = {
      id: randomUUID(),
      operation,
      message: errorMessage(error),
      occurredAt: new Date().toISOString(),
    };
    this.recentErrors.unshift(record);
    this.recentErrors.splice(20);
    this.logger.warn('Agent control operation failed', { operation, error: record.message });
  }

  private async toSessionView(
    session: Session,
    related?: {
      hosts: Map<string, Awaited<ReturnType<Repositories['servers']['findAll']>>[number]>;
      projects: Map<string, Awaited<ReturnType<Repositories['projects']['findAll']>>[number]>;
      harnesses: Map<string, Awaited<ReturnType<Repositories['agents']['findAll']>>[number]>;
    }
  ): Promise<ControlSessionView> {
    const host = related?.hosts.get(session.serverId) ?? await this.repos.servers.findById(session.serverId);
    const project = related?.projects.get(session.projectId) ?? await this.repos.projects.findById(session.projectId);
    const harness = related?.harnesses.get(session.agentId) ?? await this.repos.agents.findById(session.agentId);
    const active = session.id === this.uiState.activeSessionId;

    return {
      id: session.id,
      name: session.name,
      parentSessionId: session.parentSessionId ?? undefined,
      childAlias: session.childAlias ?? undefined,
      task: session.task,
      host: { id: session.serverId, name: host?.name ?? session.serverId },
      project: { id: session.projectId, name: project?.name ?? session.projectId },
      harness: {
        id: session.agentId,
        name: harness?.name ?? session.agentId,
        command: harness?.command ?? 'unknown',
      },
      worktree: {
        managed: session.managedWorktree ?? false,
        path: session.worktreePath,
        branch: session.branch,
        baseBranch: session.baseBranch ?? project?.baseBranch ?? 'main',
      },
      tmuxSessionName: session.tmuxSessionName,
      status: session.status,
      creationSource: session.creationSource ?? 'ui',
      requestedModel: session.requestedModel,
      requestedEffort: session.requestedEffort,
      originIssueUrl: session.originIssueUrl,
      active,
      activeTab: active ? this.uiState.activeTab : undefined,
      createdAt: toIso(session.createdAt),
      lastActivityAt: toIso(session.lastActivityAt),
    };
  }

  async observeHarnessSelection(sessionId: string): Promise<Pick<ControlSessionView, 'effectiveModel' | 'effectiveEffort'>> {
    const session = await this.repos.sessions.findById(sessionId);
    if (!session) return {};
    const host = await this.repos.servers.findById(session.serverId);
    if (!host?.enabled || !isLocalControlHost(host)) return {};
    try {
      return await this.sessionManager.observeHarnessSelection(session);
    } catch {
      // Status remains available when the live panel cannot be inspected.
      return {};
    }
  }

  async getState(): Promise<ControlStateSnapshot> {
    const [sessions, hosts, projects, harnesses] = await Promise.all([
      this.repos.sessions.findAll(),
      this.repos.servers.findAll(),
      this.repos.projects.findAll(),
      this.repos.agents.findAll(),
    ]);
    const related = {
      hosts: new Map(hosts.map((item) => [item.id, item])),
      projects: new Map(projects.map((item) => [item.id, item])),
      harnesses: new Map(harnesses.map((item) => [item.id, item])),
    };

      const availableHarnesses = harnesses
        .filter((harness) => {
          if (!harness.id.includes(':')) return true;
          const [hostId] = harness.id.split(':');
          return this.isHarnessAvailableForHost(harness.id, hostId);
        })
        .map((harness) => this.toHarnessView(harness));

      return {
        apiVersion: SPAWNEA_CONTROL_API_VERSION,
        ui: { ...this.uiState },
        sessions: await Promise.all(sessions.map((session) => this.toSessionView(session, related))),
        hosts: hosts.map((host) => ({ id: host.id, name: host.name, enabled: host.enabled })),
        projects: projects.map((project) => ({
          id: project.id,
          name: project.name,
          hostId: project.serverId,
          rootPath: project.rootPath,
          baseBranch: project.baseBranch,
        })),
        harnesses: availableHarnesses,
        availableHarnesses,
        recentErrors: this.recentErrors.map((item) => ({ ...item })),
      };
  }

  async inspectWorktree(sessionId: string): Promise<ControlWorktreeInspectionResult> {
    try {
      return {
        apiVersion: SPAWNEA_CONTROL_API_VERSION,
        sessionId,
        inspection: await this.sessionManager.inspectManagedWorktree(sessionId),
      };
    } catch (error) {
      this.rememberError('inspect_worktree', error);
      throw error;
    }
  }

  async renameSession(request: ControlRenameSessionRequest): Promise<ControlRenameSessionResult> {
    try {
      const session = await this.sessionManager.renameSession(request.sessionId, request.title);
      const sessionView = await this.toSessionView(session);
      const deliveredToRenderer = this.notifyDataChanged?.() ?? false;
      return {
        apiVersion: SPAWNEA_CONTROL_API_VERSION,
        session: sessionView,
        deliveredToRenderer,
      };
    } catch (error) {
      this.rememberError('rename_session', error);
      throw error;
    }
  }

  private async getBootstrapState(): Promise<ControlBootstrapState> {
    const [hosts, projects, harnesses] = await Promise.all([
      this.repos.servers.findAll(),
      this.repos.projects.findAll(),
      this.repos.agents.findAll(),
    ]);
    const localHostIds = new Set(hosts
      .filter((host) => host.enabled && isLocalControlHost(host))
      .map((host) => host.id));

    return {
      apiVersion: SPAWNEA_CONTROL_API_VERSION,
      mode: 'bootstrap',
      hosts: hosts
        .filter((host) => localHostIds.has(host.id))
        .map((host) => ({ id: host.id, name: host.name })),
      projects: projects
        .filter((project) => localHostIds.has(project.serverId) &&
          this.isBootstrapProjectAvailable(project.id, project.serverId))
        .map((project) => ({
          id: project.id,
          name: project.name,
          hostId: project.serverId,
          baseBranch: project.baseBranch,
        })),
      harnesses: harnesses
        .filter((harness) => {
          if (!harness.id.includes(':')) return true;
          const hostId = harness.id.split(':', 1)[0];
          return localHostIds.has(hostId) && this.isBootstrapHarnessAvailable(harness.id, hostId);
        })
        .map((harness) => ({ id: harness.id, name: harness.name })),
    };
  }

  private toHarnessView(agent: Agent): ControlHarnessView {
    const isShell = agent.harness === 'shell' || agent.id.endsWith(':shell') || agent.id === 'agent-shell';
    return {
      id: agent.id,
      agentId: agent.id,
      name: agent.name,
      harness: agent.harness,
      kind: isShell ? 'shell' : agent.harness,
      command: agent.command,
    };
  }

  isHarnessAvailableForHost(harnessId: string, hostId: string): boolean {
    const catalog = this.getActiveCatalog?.();
    if (catalog) {
      const catalogHost = catalog.hosts[hostId];
      if (!catalogHost || catalogHost.enabled === false) return false;
      const prefix = `${hostId}:`;
      if (harnessId.startsWith(prefix)) {
        const rawHarnessId = harnessId.slice(prefix.length);
        if (rawHarnessId === 'shell' && !catalogHost.harnesses['shell']) {
          return true;
        }
        return catalogHost.harnesses[rawHarnessId]?.enabled === true;
      }
      if (!harnessId.includes(':')) {
        const catalogHarness = catalogHost.harnesses[harnessId];
        return catalogHarness ? catalogHarness.enabled === true : true;
      }
      return false;
    }
    if (harnessId.includes(':')) {
      return harnessId.startsWith(`${hostId}:`);
    }
    return true;
  }

  private isBootstrapHarnessAvailable(harnessId: string, hostId: string): boolean {
    const catalogHost = this.getActiveCatalog?.()?.hosts[hostId];
    if (catalogHost && (catalogHost.enabled === false || catalogHost.ssh)) return false;
    return this.isHarnessAvailableForHost(harnessId, hostId);
  }

  private isProjectAvailableForHost(projectId: string, hostId: string): boolean {
    if (!projectId.includes(':')) return true;
    const prefix = `${hostId}:`;
    if (!projectId.startsWith(prefix)) return false;
    const catalogHost = this.getActiveCatalog?.()?.hosts[hostId];
    if (!catalogHost || catalogHost.enabled === false) return false;
    return catalogHost.projects[projectId.slice(prefix.length)]?.enabled === true;
  }

  private isBootstrapProjectAvailable(projectId: string, hostId: string): boolean {
    const catalogHost = this.getActiveCatalog?.()?.hosts[hostId];
    if (catalogHost && (catalogHost.enabled === false || catalogHost.ssh)) return false;
    return this.isProjectAvailableForHost(projectId, hostId);
  }

  private async validateRootRequest(
    request: ControlCreateSessionRequest,
    allowRemoteHost = false,
  ): Promise<void> {
    const [host, project, harness] = await Promise.all([
      this.repos.servers.findById(request.serverId),
      this.repos.projects.findById(request.projectId),
      this.repos.agents.findById(request.agentId),
    ]);
    if (!host || !host.enabled) {
      throw new Error(`Host '${request.serverId}' is not enabled or not found`);
    }
    if (!project || project.serverId !== host.id) {
      throw new Error(`Project '${request.projectId}' is not available on host '${host.id}'`);
    }
    if (!allowRemoteHost) {
      if (!isLocalControlHost(host)) {
        throw new Error('Bootstrap root creation requires an enabled local host');
      }
      if (!this.isBootstrapProjectAvailable(project.id, host.id)) {
        throw new Error(`Project '${request.projectId}' is not available on bootstrap host '${host.id}'`);
      }
      if (!harness || !this.isBootstrapHarnessAvailable(harness.id, host.id)) {
        throw new Error(`Harness '${request.agentId}' is not available on bootstrap host '${host.id}'`);
      }
    } else {
      if (!this.isProjectAvailableForHost(project.id, host.id)) {
        throw new Error(`Project '${request.projectId}' is not available on host '${host.id}'`);
      }
      if (!harness || !this.isHarnessAvailableForHost(harness.id, host.id)) {
        throw new Error(`Harness '${request.agentId}' is not available on host '${host.id}'`);
      }
    }
    this.validateRootSelection(request, harness);
  }

  private validateRootSelection(request: ControlCreateSessionRequest, harness: Agent | null | undefined): void {
    const catalogHost = this.getActiveCatalog?.()?.hosts[request.serverId];
    const { command, identity, args } = resolveHarnessLaunchProfile(catalogHost, request.agentId, harness);
    this.harnessLaunchRegistry.withSelection(command, identity, args, request.model, false, request.effort);
  }

  async createRootSession(
    request: ControlCreateSessionRequest,
    options: { allowRemoteHost?: boolean } = {},
  ): Promise<ControlCreateSessionResult> {
    const fingerprint = JSON.stringify({
      serverId: request.serverId,
      projectId: request.projectId,
      agentId: request.agentId,
      task: request.task,
      originIssueUrl: request.originIssueUrl,
      baseBranch: request.baseBranch,
      useWorktree: request.useWorktree,
      worktreePath: request.worktreePath,
      model: request.model,
      effort: request.effort,
    });
    const cached = this.rootResults.get(request.clientRequestId);
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        throw new Error(`Client request ID '${request.clientRequestId}' was already used with a different root request`);
      }
      return { ...cached.result, replayed: true };
    }
    const inflight = this.rootRequestsInFlight.get(request.clientRequestId);
    if (inflight) {
      if (inflight.fingerprint !== fingerprint) {
        throw new Error(`Client request ID '${request.clientRequestId}' was already used with a different root request`);
      }
      return { ...(await inflight.promise), replayed: true };
    }

    const operation = (async (): Promise<ControlCreateSessionResult> => {
      try {
        await this.validateRootRequest(request, options.allowRemoteHost);
        const session = await this.sessionManager.createSession({
          serverId: request.serverId,
          projectId: request.projectId,
          agentId: request.agentId,
          task: request.task,
          originIssueUrl: request.originIssueUrl,
          baseBranch: request.baseBranch,
          useWorktree: request.useWorktree,
          worktreePath: request.worktreePath,
          model: request.model,
          effort: request.effort,
        }, 'control');
        const result: ControlCreateSessionResult = {
          apiVersion: SPAWNEA_CONTROL_API_VERSION,
          sessionCreated: true,
          rootSessionId: session.id,
          sessionId: session.id,
          session: await this.toSessionView(session),
          replayed: false,
        };
        this.rootResults.set(request.clientRequestId, { fingerprint, result });
        this.notifyDataChanged?.();
        return result;
      } catch (error) {
        this.rememberError('create_session', error);
        throw error;
      }
    })();
    this.rootRequestsInFlight.set(request.clientRequestId, { fingerprint, promise: operation });
    try {
      return await operation;
    } finally {
      this.rootRequestsInFlight.delete(request.clientRequestId);
    }
  }

  async createSessions(request: ControlCreateSessionsRequest): Promise<ControlCreateSessionsResult> {
    const fingerprint = JSON.stringify(request.sessions);
    const cached = this.batchResults.get(request.correlationId);
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        throw new Error(`Correlation ID '${request.correlationId}' was already used with a different payload`);
      }
      return { ...cached.result, replayed: true };
    }

    const preflight = await Promise.allSettled(request.sessions.map(async (item) => {
      if (item.model === undefined && item.effort === undefined) return;
      const harness = await this.repos.agents.findById(item.agentId);
      this.validateRootSelection(item, harness);
    }));

    const results: ControlCreateSessionsResult['results'] = [];
    for (const [index, item] of request.sessions.entries()) {
      try {
        const selection = preflight[index];
        if (selection.status === 'rejected') throw selection.reason;
        const session = await this.sessionManager.createSession({
          serverId: item.serverId,
          projectId: item.projectId,
          agentId: item.agentId,
          task: item.task,
          originIssueUrl: item.originIssueUrl,
          baseBranch: item.baseBranch,
          useWorktree: item.useWorktree,
          worktreePath: item.worktreePath,
          model: item.model,
          effort: item.effort,
        }, 'control');
        results.push({
          clientRequestId: item.clientRequestId,
          success: true,
          session: await this.toSessionView(session),
        });
      } catch (error) {
        this.rememberError(`create_session:${item.clientRequestId}`, error);
        results.push({
          clientRequestId: item.clientRequestId,
          success: false,
          error: { code: errorCode(error), message: errorMessage(error) },
        });
      }
    }

    const result: ControlCreateSessionsResult = {
      apiVersion: SPAWNEA_CONTROL_API_VERSION,
      correlationId: request.correlationId,
      replayed: false,
      results,
    };
    this.batchResults.set(request.correlationId, { fingerprint, result });
    if (this.batchResults.size > 100) {
      const oldestKey = this.batchResults.keys().next().value;
      if (oldestKey) this.batchResults.delete(oldestKey);
    }
    if (results.some((item) => item.success)) this.notifyDataChanged?.();
    return result;
  }

  async listSessions(): Promise<ControlListSessionsResult> {
    const snapshot = await this.getState();
    return {
      apiVersion: SPAWNEA_CONTROL_API_VERSION,
      sessions: snapshot.sessions,
    };
  }

  async createChildSession(request: ControlCreateChildSessionRequest): Promise<ControlCreateChildSessionResult> {
    const requestId = request.clientRequestId ?? randomUUID();
    const inflightKey = `${request.parentSession}:${requestId}`;
    const fingerprint = JSON.stringify({ ...request, clientRequestId: undefined });
    const inflight = this.childRequestsInFlight.get(inflightKey);
    if (inflight) {
      if (inflight.fingerprint !== fingerprint) throw new Error(`Client request ID '${requestId}' was already used with a different child request`);
      return { ...(await inflight.promise), replayed: true };
    }
    const operation = this.createChildSessionInternal(request, requestId);
    this.childRequestsInFlight.set(inflightKey, { fingerprint, promise: operation });
    try {
      return await operation;
    } finally {
      this.childRequestsInFlight.delete(inflightKey);
    }
  }

  private async createChildSessionInternal(request: ControlCreateChildSessionRequest, requestId: string): Promise<ControlCreateChildSessionResult> {
    try {
      const fingerprint = JSON.stringify({ ...request, clientRequestId: undefined });
      const cacheKey = `${request.parentSession}:${requestId}`;
      const cached = this.childResults.get(cacheKey);
      if (cached) {
        if (cached.fingerprint !== fingerprint) {
          throw new Error(`Client request ID '${requestId}' was already used with a different child request`);
        }
        return { ...cached.result, replayed: true };
      }
      const parent = await this.repos.sessions.findById(request.parentSession);
      if (!parent) {
        throw new Error(`Parent session '${request.parentSession}' not found`);
      }
      if (parent.parentSessionId) {
        throw new Error('A child session cannot be used as a parent session');
      }
      const targetServerId = request.serverId ?? parent.serverId;
      const effectiveAgentId = request.agentId ?? parent.agentId;
      const agent = await this.repos.agents.findById(effectiveAgentId);
      if (!agent || !this.isHarnessAvailableForHost(effectiveAgentId, targetServerId)) {
        throw new Error(`Harness '${effectiveAgentId}' is not available on host '${targetServerId}'`);
      }
      const parentStatus = await this.sessionManager.getGitStatus(parent.id).catch(() => undefined);

      const child = await this.sessionManager.createChildSession(
        {
          parentSessionId: parent.id,
          name: request.name,
          task: request.task,
          originIssueUrl: request.originIssueUrl,
          workspace: request.workspace,
          agentId: request.agentId,
          serverId: request.serverId,
          projectId: request.projectId,
          model: request.model,
          effort: request.effort,
          baseBranch: request.baseBranch,
        },
        'control',
      );

      this.notifyDataChanged?.();

      let promptStatus: ControlCreateChildSessionResult['promptStatus'] = 'not_requested';
      let turnId: string | undefined;
      let promptError: string | undefined;
      if (request.initialPrompt) {
        promptStatus = 'queued';
        try {
          const sent = await this.sendPrompt({
            target: child.id,
            parentSession: parent.id,
            clientRequestId: `${requestId}:initial-prompt`,
            prompt: request.initialPrompt,
          });
          promptStatus = 'delivered';
          turnId = sent.turnId;
        } catch (error) {
          promptStatus = 'failed';
          promptError = errorMessage(error);
        }
      }
      const currentChild = await this.repos.sessions.findById(child.id);
      const reportedChild = currentChild ?? child;
      const launchedAgent = await this.repos.agents.findById(reportedChild.agentId);
      const result: ControlCreateChildSessionResult = {
        apiVersion: SPAWNEA_CONTROL_API_VERSION,
        sessionCreated: true,
        parentSessionId: parent.id,
        childAlias: child.childAlias || '',
        sessionId: child.id,
        childSessionId: child.id,
        name: child.name,
        displayName: child.name,
        workspace: request.workspace,
        workspaceMode: request.workspace,
        agentId: reportedChild.agentId,
        harness: {
          id: reportedChild.agentId,
          name: launchedAgent?.name ?? reportedChild.agentId,
          command: launchedAgent?.command,
          kind: launchedAgent ? this.toHarnessView(launchedAgent).kind : undefined,
        },
        status: reportedChild.status,
        initialStatus: reportedChild.status,
        startupStatus: reportedChild.status === 'starting'
          ? 'starting'
          : reportedChild.status === 'error' || reportedChild.status === 'disconnected' || reportedChild.status === 'done'
            ? 'failed'
            : reportedChild.status === 'needs_input'
              ? 'needs_human'
              : reportedChild.status === 'working' || reportedChild.status === 'idle'
                ? 'ready'
                : 'unknown',
        promptStatus,
        turnId,
        replayed: false,
        promptError,
        baseCommit: child.baseCommit,
        parentBranch: parentStatus?.branch || parent.branch,
        parentWasDirty: parentStatus ? !parentStatus.isClean : false,
        excludedParentChanges: request.workspace === 'new-worktree' && Boolean(parentStatus && !parentStatus.isClean),
      };
      this.childResults.set(cacheKey, { fingerprint, result });
      if (this.childResults.size > 200) {
        const oldest = this.childResults.keys().next().value;
        if (oldest) this.childResults.delete(oldest);
      }
      return result;
    } catch (error) {
      this.rememberError('create_child_session', error);
      throw error;
    }
  }

  async sendPrompt(request: ControlSendPromptRequest): Promise<ControlSendPromptResult> {
    const targetSession = await this.resolvePromptTarget(request);
    const lockKey = targetSession.id;
    const previous = this.promptLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    this.promptLocks.set(lockKey, queued);
    await previous;
    try {
      return await this.sendPromptUnlocked(request, targetSession);
    } finally {
      release();
      if (this.promptLocks.get(lockKey) === queued) this.promptLocks.delete(lockKey);
    }
  }

  private async resolvePromptTarget(request: ControlSendPromptRequest): Promise<Session> {
    let targetSession = await this.repos.sessions.findById(request.target);
    if (!targetSession) {
      if (request.parentSession) {
        targetSession = await this.repos.sessions.findByParentAndAlias(request.parentSession, request.target);
      } else if (request.target.startsWith('child-')) {
        const all = await this.repos.sessions.findAll();
        const matches = all.filter((session) => session.childAlias === request.target);
        if (matches.length === 1) targetSession = matches[0];
        else if (matches.length > 1) throw new Error(`Multiple sessions match alias '${request.target}'. Specify parentSession to disambiguate.`);
      }
    }
    if (!targetSession) throw new Error(`Session '${request.target}' not found`);
    return targetSession;
  }

  /**
   * Transitions any active pre-restart persisted turns to `'interrupted'` once per startup.
   * Volatile replay/open-turn maps stay separate so persisted request metadata never enforces cross-restart replay rejections.
   */
  async restorePersistedHistory(): Promise<void> {
    const historyRepo = this.repos.sessionHistory;
    if (!historyRepo) return;
    if (!this.restorePromise) {
      this.restorePromise = historyRepo.markActiveTurnsInterrupted().then(
        () => undefined,
        (error: unknown) => {
          this.restorePromise = null;
          this.logger.error('Failed to mark active persisted turns interrupted on startup', error);
          throw error;
        },
      );
    }
    await this.restorePromise;
  }

  /**
   * Flushes any pending failed turn writes right away without polling or recapture.
   */
  async flushPendingTurnPersistence(): Promise<void> {
    if (this.disposed) {
      await this.disposingPromise;
      return;
    }
    if (this.persistRetryTimer !== null) {
      clearTimeout(this.persistRetryTimer);
      this.persistRetryTimer = null;
    }
    await this.runPendingTurnPersistPass(false, false);
  }

  /**
   * Stops background turn-persistence retries, drains any in-flight write, and
   * performs one final best-effort flush before the database closes.
   */
  async dispose(): Promise<void> {
    if (this.disposingPromise) return this.disposingPromise;
    this.disposingPromise = (async () => {
      this.disposed = true;
      if (this.persistRetryTimer !== null) {
        clearTimeout(this.persistRetryTimer);
        this.persistRetryTimer = null;
      }
      if (this.persistRetryLoopPromise) {
        await this.persistRetryLoopPromise.catch(() => undefined);
      }
      await Promise.allSettled(Array.from(this.turnPersistLocks.values()));
      if ((this.pendingTurnWrites.size > 0 || this.pendingTurnRequestWrites.size > 0) && this.repos.sessionHistory) {
        await this.runPendingTurnPersistPass(false, true);
        this.pendingTurnWrites.clear();
        this.pendingTurnRequestWrites.clear();
      }
      await Promise.allSettled(Array.from(this.turnPersistLocks.values()));
    })();
    return this.disposingPromise;
  }

  private snapshotTurnForPersistence(turn: TrackedTurn): SaveControlTurnInput {
    return {
      id: turn.id,
      sessionId: turn.sessionId,
      harness: turn.harness,
      prompt: turn.prompt,
      output: turn.output,
      outputGeneration: turn.outputGeneration,
      baseOffset: turn.baseOffset,
      version: turn.version,
      status: turn.status,
      observedWorking: turn.observedWorking,
      outputChanges: turn.outputChanges,
      promptDelimiterPairs: turn.promptDelimiterPairs,
      submissionUncertain: turn.submissionUncertain,
      interrupted: turn.interrupted || turn.status === 'interrupted',
      truncated: turn.truncated,
      createdAt: turn.createdAtMs,
      changedAt: Date.parse(turn.changedAt) || Date.now(),
    };
  }

  private serializeTurnWrite<T>(turnId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.turnPersistLocks.get(turnId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(() => undefined, () => undefined);
    this.turnPersistLocks.set(turnId, settled);
    void settled.then(() => {
      if (this.turnPersistLocks.get(turnId) === settled) {
        this.turnPersistLocks.delete(turnId);
      }
    });
    return run;
  }

  private computeRetryDelayMs(attempts: number): number {
    return Math.min(TURN_PERSIST_RETRY_BASE_MS * (2 ** Math.max(0, attempts - 1)), TURN_PERSIST_RETRY_MAX_MS);
  }

  private scheduleTurnPersistRetry(): void {
    if (this.disposed || this.persistRetryTimer !== null) {
      return;
    }
    const now = Date.now();
    let earliestAt = Infinity;
    for (const entry of this.pendingTurnWrites.values()) {
      if (entry.nextRetryAtMs < earliestAt) {
        earliestAt = entry.nextRetryAtMs;
      }
    }
    for (const entry of this.pendingTurnRequestWrites.values()) {
      if (!this.pendingTurnWrites.has(entry.input.turnId) && entry.nextRetryAtMs < earliestAt) {
        earliestAt = entry.nextRetryAtMs;
      }
    }
    if (!Number.isFinite(earliestAt)) return;
    const delayMs = Math.max(0, earliestAt - now);
    this.persistRetryTimer = setTimeout(() => {
      this.persistRetryTimer = null;
      void this.runPendingTurnPersistPass(true, false);
    }, delayMs);
    this.persistRetryTimer.unref?.();
  }

  private async runPendingTurnPersistPass(dueOnly: boolean, allowDuringDispose: boolean): Promise<void> {
    if (this.persistRetryLoopPromise) {
      await this.persistRetryLoopPromise.catch(() => undefined);
      if (dueOnly || (this.disposed && !allowDuringDispose)) {
        return;
      }
    }

    const historyRepo = this.repos.sessionHistory;
    if (!historyRepo || (this.pendingTurnWrites.size === 0 && this.pendingTurnRequestWrites.size === 0)) {
      return;
    }

    const pass = (async () => {
      const turnIds = Array.from(this.pendingTurnWrites.keys());
      for (const turnId of turnIds) {
        if (this.disposed && !allowDuringDispose) break;
        const entry = this.pendingTurnWrites.get(turnId);
        if (!entry) continue;
        if (dueOnly && entry.nextRetryAtMs > Date.now()) continue;
        await this.writeTurnEntry(turnId, entry.input.version, allowDuringDispose);
      }

      const requestKeys = Array.from(this.pendingTurnRequestWrites.keys());
      for (const key of requestKeys) {
        if (this.disposed && !allowDuringDispose) break;
        const entry = this.pendingTurnRequestWrites.get(key);
        if (!entry) continue;
        // Wait until the parent session_turns row write is no longer pending before saving child request metadata.
        if (this.pendingTurnWrites.has(entry.input.turnId)) continue;
        if (dueOnly && entry.nextRetryAtMs > Date.now()) continue;
        await this.writeTurnRequestEntry(key, allowDuringDispose);
      }
    })();

    this.persistRetryLoopPromise = pass;
    try {
      await pass;
    } finally {
      if (this.persistRetryLoopPromise === pass) {
        this.persistRetryLoopPromise = null;
      }
      if (!this.disposed && (this.pendingTurnWrites.size > 0 || this.pendingTurnRequestWrites.size > 0)) {
        this.scheduleTurnPersistRetry();
      }
    }
  }

  private recordPersistedTurnId(turnId: string): void {
    this.persistedTurnIds.add(turnId);
    if (this.persistedTurnIds.size > MAX_TRACKED_PERSISTED_TURN_IDS) {
      const oldest = this.persistedTurnIds.values().next().value;
      if (oldest) this.persistedTurnIds.delete(oldest);
    }
  }

  private turnRequestKey(input: SaveTurnRequestInput): string {
    return `${input.sessionId}:${input.clientRequestId}`;
  }

  private queuePendingTurnRequest(input: SaveTurnRequestInput, failedAttempt: boolean): void {
    const key = this.turnRequestKey(input);
    const existing = this.pendingTurnRequestWrites.get(key);
    if (!existing && this.pendingTurnRequestWrites.size >= MAX_PENDING_TURN_REQUESTS) {
      const oldestKey = this.pendingTurnRequestWrites.keys().next().value;
      if (oldestKey) this.pendingTurnRequestWrites.delete(oldestKey);
    }
    const attempts = failedAttempt ? (existing?.attempts ?? 0) + 1 : (existing?.attempts ?? 0);
    if (failedAttempt && attempts >= MAX_TURN_PERSIST_RETRIES) {
      this.pendingTurnRequestWrites.delete(key);
      this.logger.error('Abandoned turn request metadata persistence after exhausting retries', new Error('Max retries reached'), {
        turnId: input.turnId,
        sessionId: input.sessionId,
        attempts,
      });
      return;
    }
    this.pendingTurnRequestWrites.set(key, {
      input,
      attempts,
      nextRetryAtMs: failedAttempt ? Date.now() + this.computeRetryDelayMs(attempts) : 0,
    });
    if (failedAttempt) {
      this.scheduleTurnPersistRetry();
    }
  }

  private abandonPendingTurnRequestsForTurn(turnId: string): void {
    let dropped = 0;
    for (const [key, entry] of this.pendingTurnRequestWrites.entries()) {
      if (entry.input.turnId === turnId) {
        this.pendingTurnRequestWrites.delete(key);
        dropped += 1;
      }
    }
    if (dropped > 0) {
      this.logger.warn('Dropped pending turn request metadata after parent turn persistence failed permanently', {
        turnId,
        dropped,
      });
    }
  }

  private async writeTurnEntry(
    turnId: string,
    targetVersion: number,
    allowDuringDispose: boolean,
  ): Promise<boolean> {
    const historyRepo = this.repos.sessionHistory;
    if (!historyRepo) return false;

    return this.serializeTurnWrite(turnId, async () => {
      if (this.disposed && !allowDuringDispose) return false;
      const pending = this.pendingTurnWrites.get(turnId);
      if (!pending || pending.input.version > targetVersion) {
        return false;
      }

      const inputToPersist = pending.input;
      try {
        const persisted = await historyRepo.saveTurn(inputToPersist);
        this.recordPersistedTurnId(turnId);
        const tracked = this.turns.get(turnId);
        if (tracked && tracked.version === persisted.version) {
          tracked.truncated = persisted.truncated;
        }
        const currentPending = this.pendingTurnWrites.get(turnId);
        if (currentPending && currentPending.input.version === inputToPersist.version) {
          this.pendingTurnWrites.delete(turnId);
        }
        return !this.pendingTurnWrites.has(turnId);
      } catch (error) {
        const currentPending = this.pendingTurnWrites.get(turnId);
        if (currentPending && currentPending.input.version === inputToPersist.version) {
          currentPending.attempts += 1;
          if (currentPending.attempts >= MAX_TURN_PERSIST_RETRIES || allowDuringDispose) {
            this.pendingTurnWrites.delete(turnId);
            if (!this.persistedTurnIds.has(turnId)) {
              this.abandonPendingTurnRequestsForTurn(turnId);
            }
            this.logger.error('Abandoned control turn persistence after exhausting retries', error, {
              turnId,
              sessionId: inputToPersist.sessionId,
              attempts: currentPending.attempts,
            });
          } else {
            currentPending.nextRetryAtMs = Date.now() + this.computeRetryDelayMs(currentPending.attempts);
            this.scheduleTurnPersistRetry();
          }
        }
        this.logger.warn('Failed to persist control turn state', {
          turnId,
          sessionId: inputToPersist.sessionId,
          error: errorMessage(error),
        });
        return false;
      }
    });
  }

  private async writeTurnRequestEntry(key: string, allowDuringDispose: boolean): Promise<void> {
    const historyRepo = this.repos.sessionHistory;
    const entry = this.pendingTurnRequestWrites.get(key);
    if (!historyRepo || !entry) return;

    await this.serializeTurnWrite(entry.input.turnId, async () => {
      if (this.disposed && !allowDuringDispose) return;
      const current = this.pendingTurnRequestWrites.get(key);
      if (!current || this.pendingTurnWrites.has(current.input.turnId)) return;

      const inputToPersist = current.input;
      try {
        await historyRepo.saveTurnRequest(inputToPersist);
        const latest = this.pendingTurnRequestWrites.get(key);
        if (latest && latest.input === inputToPersist) {
          this.pendingTurnRequestWrites.delete(key);
        }
      } catch (error) {
        const latest = this.pendingTurnRequestWrites.get(key);
        if (latest && latest.input === inputToPersist) {
          if (allowDuringDispose || latest.attempts + 1 >= MAX_TURN_PERSIST_RETRIES) {
            this.pendingTurnRequestWrites.delete(key);
            this.logger.error('Abandoned turn request metadata persistence after exhausting retries', error, {
              turnId: inputToPersist.turnId,
              sessionId: inputToPersist.sessionId,
              attempts: latest.attempts + 1,
            });
          } else {
            this.queuePendingTurnRequest(inputToPersist, true);
          }
        }
        this.logger.warn('Failed to persist turn request metadata', {
          turnId: inputToPersist.turnId,
          sessionId: inputToPersist.sessionId,
          error: errorMessage(error),
        });
      }
    });
  }

  private async flushPendingTurnRequestsForTurn(turnId: string, allowDuringDispose: boolean): Promise<void> {
    const matchingKeys: string[] = [];
    for (const [key, entry] of this.pendingTurnRequestWrites.entries()) {
      if (entry.input.turnId === turnId) {
        matchingKeys.push(key);
      }
    }
    for (const key of matchingKeys) {
      if (this.disposed && !allowDuringDispose) break;
      await this.writeTurnRequestEntry(key, allowDuringDispose);
    }
  }

  private async persistTurn(turn: TrackedTurn): Promise<void> {
    if (this.disposed || !this.repos.sessionHistory) return;
    const input = this.snapshotTurnForPersistence(turn);
    const existing = this.pendingTurnWrites.get(turn.id);
    if (!existing || input.version >= existing.input.version) {
      this.pendingTurnWrites.set(turn.id, {
        input,
        attempts: 0,
        nextRetryAtMs: 0,
      });
    }
    const parentPersisted = await this.writeTurnEntry(turn.id, input.version, false);
    if (parentPersisted) {
      await this.flushPendingTurnRequestsForTurn(turn.id, false);
    }
  }

  private async persistTurnRequest(input: SaveTurnRequestInput): Promise<void> {
    if (this.disposed || !this.repos.sessionHistory) return;
    const key = this.turnRequestKey(input);
    this.queuePendingTurnRequest(input, false);
    if (this.pendingTurnWrites.has(input.turnId)) {
      return;
    }
    await this.writeTurnRequestEntry(key, false);
  }

  private persistedToTrackedTurn(persisted: PersistedControlTurn): TrackedTurn {
    return {
      id: persisted.id,
      sessionId: persisted.sessionId,
      harness: persisted.harness,
      prompt: persisted.prompt,
      requestIds: new Map(),
      initialSnapshot: '',
      lastSnapshot: '',
      output: persisted.output,
      outputGeneration: persisted.outputGeneration,
      baseOffset: persisted.baseOffset,
      version: persisted.version,
      status: persisted.status,
      createdAtMs: persisted.createdAt,
      changedAt: new Date(persisted.changedAt).toISOString(),
      observedWorking: persisted.observedWorking,
      outputChanges: persisted.outputChanges,
      promptDelimiterPairs: persisted.promptDelimiterPairs,
      submissionUncertain: persisted.submissionUncertain,
      interrupted: persisted.interrupted || persisted.status === 'interrupted',
      truncated: persisted.truncated,
      archived: true,
    };
  }

  private async sendPromptUnlocked(request: ControlSendPromptRequest, resolvedTarget: Session): Promise<ControlSendPromptResult> {
    try {
      await this.restorePersistedHistory();
      let targetSession = resolvedTarget;

      const requestId = request.clientRequestId ?? randomUUID();
      const fingerprint = JSON.stringify({ sessionId: targetSession.id, prompt: request.prompt });
      const fingerprintHash = createHash('sha256').update(fingerprint).digest('hex');
      const promptCacheKey = `${targetSession.id}:${requestId}`;
      const cachedTurnId = this.promptRequestIds.get(promptCacheKey);
      if (cachedTurnId) {
        const cachedTurn = this.turns.get(cachedTurnId);
        const replay = cachedTurn?.requestIds.get(requestId);
        if (replay) {
          if (replay.fingerprint !== fingerprint) throw new Error(`Client request ID '${requestId}' was already used with a different prompt`);
          return { ...replay.result, replayed: true };
        }
      }
      targetSession = await this.waitForPromptReady(targetSession.id);
      const existingTurnId = this.openTurnBySession.get(targetSession.id);
      let turn = existingTurnId ? this.turns.get(existingTurnId) : undefined;
      let createdTurn = false;
      if (turn) {
        await this.refreshTurn(turn);
        const replay = turn.requestIds.get(requestId);
        if (replay) {
          if (replay.fingerprint !== fingerprint) {
            throw new Error(`Client request ID '${requestId}' was already used with a different prompt`);
          }
          return { ...replay.result, replayed: true };
        }
        if (turn.status === 'completed' || turn.status === 'failed') {
          this.openTurnBySession.delete(targetSession.id);
          turn = undefined;
        } else if (turn.status !== 'needs_input') {
          throw new Error(`Session '${targetSession.id}' already has an open turn`);
        }
      }
      if (!turn) {
        const createdAtMs = Date.now();
        const now = new Date(createdAtMs).toISOString();
        const agent = await this.repos.agents.findById(targetSession.agentId);
        turn = {
          id: randomUUID(),
          sessionId: targetSession.id,
          harness: agent?.harness ?? agent?.command ?? 'generic',
          prompt: request.prompt,
          requestIds: new Map(),
          initialSnapshot: await this.sessionManager.captureSessionTerminal(targetSession.id),
          lastSnapshot: '',
          output: '',
          outputGeneration: 1,
          baseOffset: 0,
          version: 1,
          status: 'working',
          createdAtMs,
          changedAt: now,
          observedWorking: false,
          outputChanges: 0,
          promptDelimiterPairs: (request.prompt.match(/<<<SPAWNEA_RESPONSE_BEGIN>>>[\s\S]*?<<<SPAWNEA_RESPONSE_END>>>/g) ?? []).length,
        };
        turn.lastSnapshot = turn.initialSnapshot;
        this.turns.set(turn.id, turn);
        this.openTurnBySession.set(targetSession.id, turn.id);
        createdTurn = true;
      }

      if (!turn) throw new Error(`Failed to create a turn for session '${targetSession.id}'`);

      let result: Awaited<ReturnType<SessionManager['sendPrompt']>>;
      try {
        result = await this.sessionManager.sendPrompt(targetSession.id, request.prompt);
      } catch (error) {
        if (error instanceof PromptSubmissionError) {
          result = { delivered: false, deliveryMethod: error.deliveryMethod };
          turn.submissionUncertain = true;
        } else {
          if (createdTurn) {
            this.turns.delete(turn.id);
            this.openTurnBySession.delete(targetSession.id);
          }
          throw error;
        }
      }
      if (!result.delivered && createdTurn && !turn.submissionUncertain) {
        this.turns.delete(turn.id);
        this.openTurnBySession.delete(targetSession.id);
        throw new Error(`Prompt was not delivered to session '${targetSession.id}'`);
      }
      turn.status = turn.submissionUncertain ? 'unknown' : 'working';
      turn.version += 1;
      const acceptedAtMs = Date.now();
      turn.changedAt = new Date(acceptedAtMs).toISOString();
      const response: ControlSendPromptResult = {
        apiVersion: SPAWNEA_CONTROL_API_VERSION,
        sessionId: targetSession.id,
        delivered: result.delivered,
        deliveryMethod: result.deliveryMethod,
        acceptedAt: new Date(acceptedAtMs).toISOString(),
        turnId: turn.id,
        version: turn.version,
        status: turn.status,
        replayed: false,
        message: turn.submissionUncertain
          ? 'Prompt text was delivered but Enter could not be confirmed. Inspect the terminal; do not resend the prompt. The request is retained to prevent duplicate text.'
          : 'Prompt submitted. Use spawnea_get_turn to read or wait for the response.',
      };
      turn.requestIds.set(requestId, { fingerprint, result: response });
      this.promptRequestIds.set(promptCacheKey, turn.id);
      if (this.promptRequestIds.size > 500) {
        const oldest = this.promptRequestIds.keys().next().value;
        if (oldest) this.promptRequestIds.delete(oldest);
      }
      if (this.turns.size > 200) {
        const evictable = Array.from(this.turns.values()).find(
          (candidate) => !this.openTurnBySession.has(candidate.sessionId) && !this.pendingTurnWrites.has(candidate.id),
        );
        if (evictable) this.turns.delete(evictable.id);
      }
      await this.persistTurn(turn);
      await this.persistTurnRequest({
        sessionId: targetSession.id,
        clientRequestId: requestId,
        turnId: turn.id,
        fingerprintHash,
        delivered: result.delivered,
        deliveryMethod: result.deliveryMethod,
        deliveryStatus: turn.submissionUncertain ? 'uncertain' : result.delivered ? 'delivered' : 'failed',
        acceptedAt: acceptedAtMs,
      });
      return response;
    } catch (error) {
      this.rememberError('send_prompt', error);
      throw error;
    }
  }

  private async waitForPromptReady(sessionId: string, waitMs = 20_000): Promise<Session> {
    const deadline = Date.now() + waitMs;
    while (true) {
      const session = await this.repos.sessions.findById(sessionId);
      if (!session) throw new Error(`Session '${sessionId}' not found`);
      if (session.status !== 'starting') {
        if (session.status === 'error' || session.status === 'disconnected' || session.status === 'done') {
          throw new Error(`Session '${sessionId}' is not available for prompt delivery (${session.status})`);
        }
        return session;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Session '${sessionId}' did not become ready before prompt delivery timeout`);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, deadline - Date.now())));
    }
  }

  private terminalOutputSince(initial: string, current: string): string {
    if (current.startsWith(initial)) return current.slice(initial.length);
    let prefix = 0;
    const limit = Math.min(initial.length, current.length);
    while (prefix < limit && initial.charCodeAt(prefix) === current.charCodeAt(prefix)) prefix += 1;
    // A redraw can replace a line in the middle. Returning the bounded suffix
    // after the stable prefix avoids quadratic diffing on the main thread.
    return current.slice(prefix);
  }

  private hasResponseOutput(turn: TrackedTurn, output: string): boolean {
    const rawCleaned = stripAnsi(output);
    const compacted = resolveHarnessOutputAdapter(turn.harness).compact(rawCleaned).output;
    const lines = compacted
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) return false;

    const normalizedPromptLines = stripAnsi(turn.prompt)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .map((l) => l.replace(/^[>›$#%]\s*/, '').trim());

    let promptIndex = 0;
    const contentLines: string[] = [];

    for (const line of lines) {
      const withoutShellPrompt = line.replace(/^[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+:[^$#%]*[$#%]\s*/, '').trim();
      const stripped = withoutShellPrompt.replace(/^[>›$#%]\s*/, '').trim();

      if (
        promptIndex < normalizedPromptLines.length &&
        (stripped === normalizedPromptLines[promptIndex] ||
          withoutShellPrompt === normalizedPromptLines[promptIndex] ||
          line === normalizedPromptLines[promptIndex])
      ) {
        promptIndex += 1;
        continue;
      }

      const promptDetection = detectPromptInTail([line], { harness: turn.harness, rules: this.stateDetector.rules });
      if (
        promptDetection.kind === 'idle' ||
        /^[>›$#%]\s*$/.test(line) ||
        /^[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+:[^$#%]*[$#%]?\s*$/.test(line) ||
        stripped === ''
      ) {
        continue;
      }

      contentLines.push(line);
    }

    return contentLines.length > 0;
  }

  private resolveNextTurnStatus(params: {
    turn: TrackedTurn;
    effectiveStatus: Session['status'];
    hasResponseDelimiter: boolean;
    hasOutput: boolean;
    ruleIdle: boolean;
    fallbackIdle: boolean;
    windowStableMs: number;
  }): Exclude<ControlTurnStatus, 'unchanged'> {
    const { turn, effectiveStatus, hasResponseDelimiter, hasOutput, ruleIdle, fallbackIdle, windowStableMs } = params;
    // A turn ends only on positive evidence: a response delimiter, an idle
    // rule (including completion markers), process exit, or a stable screen.
    if (hasResponseDelimiter) {
      turn.submissionUncertain = false;
      return 'completed';
    }
    if (effectiveStatus === 'error' || effectiveStatus === 'disconnected') {
      return 'failed';
    }
    if (effectiveStatus === 'needs_input') {
      return 'needs_input';
    }
    if (hasOutput && (effectiveStatus === 'done' || ruleIdle)) {
      turn.submissionUncertain = false;
      return 'completed';
    }
    if (turn.submissionUncertain) {
      return 'unknown';
    }
    if (effectiveStatus === 'working') {
      return 'working';
    }
    if (effectiveStatus === 'done') {
      return 'completed';
    }
    if (ruleIdle) {
      return turn.observedWorking ? 'completed' : 'unknown';
    }
    if (fallbackIdle) {
      return hasOutput && windowStableMs >= STABLE_SCREEN_COMPLETION_MS ? 'completed' : 'unknown';
    }
    return turn.status === 'working' ? 'working' : 'unknown';
  }

  private async refreshTurn(turn: TrackedTurn): Promise<void> {
    // A finished turn must not absorb a later prompt or another turn's output.
    if (turn.status === 'completed' || turn.status === 'failed') return;

    const detailedCapture = (
      this.sessionManager as unknown as {
        captureSessionTerminalDetailed?: (
          sessionId: string
        ) => Promise<{ success: boolean; output: string }>;
      }
    ).captureSessionTerminalDetailed;
    const capturePromise: Promise<{ success: boolean; output: string; error?: string }> = (
      typeof detailedCapture === 'function'
        ? detailedCapture.call(this.sessionManager, turn.sessionId)
        : this.sessionManager
            .captureSessionTerminal(turn.sessionId)
            .then((output) => ({ success: true, output }))
    ).catch((error: unknown) => ({
      success: false,
      output: '',
      error: errorMessage(error),
    }));

    const [captured, session] = await Promise.all([
      capturePromise,
      this.repos.sessions.findById(turn.sessionId),
    ]);
    if (!session) throw new Error(`Session '${turn.sessionId}' not found`);

    if (!captured.success) {
      // Capture failures must never erase retained output, yet an authoritative terminal session state
      // (done/error/disconnected) still finalizes the turn truthfully without empty-snapshot inference.
      if (session.status === 'error' || session.status === 'disconnected' || session.status === 'done') {
        const nextStatus = this.resolveNextTurnStatus({
          turn,
          effectiveStatus: session.status,
          hasResponseDelimiter: false,
          hasOutput: this.hasResponseOutput(turn, turn.output),
          ruleIdle: false,
          fallbackIdle: false,
          windowStableMs: 0,
        });
        if (nextStatus !== turn.status) {
          turn.status = nextStatus;
          turn.version += 1;
          turn.changedAt = new Date().toISOString();
          if (nextStatus === 'completed' || nextStatus === 'failed') {
            this.openTurnBySession.delete(turn.sessionId);
          }
          await this.persistTurn(turn);
        }
        return;
      }

      this.logger.warn('Skipping turn refresh after terminal capture failure', {
        sessionId: turn.sessionId,
        turnId: turn.id,
        error: captured.error ?? 'Terminal capture did not succeed',
      });
      return;
    }

    const snapshot = captured.output;
    const nextOutput = this.terminalOutputSince(turn.initialSnapshot, snapshot);

    const tailLines = snapshot ? snapshot.split('\n').slice(-50) : [];
    const liveStatusResult = this.stateDetector.detectStatus({
      sessionId: turn.sessionId,
      hostReachable: true,
      tmuxSessionExists: true,
      paneExists: true,
      paneDead: false,
      isPtyAttached: true,
      tailLines,
    }, turn.harness);

    // A rule match is evidence from this capture. The quiet fallback only
    // sees this capture, so the supervisor's status (which also reflects PTY
    // activity and the foreground command) stands in for it.
    const matchedRule = liveStatusResult.matchedRule !== undefined;
    const effectiveStatus = (session.status === 'error' || session.status === 'disconnected')
      ? session.status
      : (matchedRule ? liveStatusResult.status : session.status);
    const ruleIdle = matchedRule && effectiveStatus === 'idle';
    const fallbackIdle = !matchedRule && effectiveStatus === 'idle';

    const now = Date.now();
    if (turn.windowStableSinceMs === undefined || liveStatusResult.windowFingerprint !== turn.windowFingerprint) {
      turn.windowFingerprint = liveStatusResult.windowFingerprint;
      turn.windowStableSinceMs = now;
    }
    const windowStableMs = now - turn.windowStableSinceMs;

    if (effectiveStatus === 'working' && !turn.submissionUncertain) {
      turn.observedWorking = true;
    }

    const delimiterPairs = (nextOutput.match(/<<<SPAWNEA_RESPONSE_BEGIN>>>[\s\S]*?<<<SPAWNEA_RESPONSE_END>>>/g) ?? []).length;
    const hasResponseDelimiter = delimiterPairs > turn.promptDelimiterPairs;
    const hasOutput = this.hasResponseOutput(turn, nextOutput);

    const nextStatus = this.resolveNextTurnStatus({
      turn,
      effectiveStatus,
      hasResponseDelimiter,
      hasOutput,
      ruleIdle,
      fallbackIdle,
      windowStableMs,
    });

    const outputChanged = snapshot !== turn.lastSnapshot;
    turn.lastSnapshot = snapshot;
    if (outputChanged || nextStatus !== turn.status) {
      if (outputChanged) {
        if (turn.output && !nextOutput.startsWith(turn.output)) {
          turn.outputGeneration += 1;
          turn.baseOffset = 0;
        }
        turn.output = nextOutput;
        turn.outputChanges += 1;
      }
      const bounded = truncateUtf8Tail(turn.output, MAX_RETAINED_TURN_BYTES);
      if (bounded.truncated) {
        turn.output = bounded.text;
        turn.baseOffset += bounded.droppedBytes;
        turn.truncated = true;
      }
      turn.status = nextStatus;
      turn.version += 1;
      turn.changedAt = new Date().toISOString();
      if (nextStatus === 'completed' || nextStatus === 'failed') {
        this.openTurnBySession.delete(turn.sessionId);
      }
      await this.persistTurn(turn);
    }
  }

  private cursorOffset(
    turn: TrackedTurn,
    cursor: string | undefined,
    retainedEnd: number
  ): { offset: number; expired: boolean; status: ControlTurnCursorStatus; forceEmpty: boolean } {
    if (!cursor) {
      return {
        offset: turn.baseOffset,
        expired: turn.baseOffset > 0,
        status: turn.baseOffset > 0 ? 'expired' : 'initial',
        forceEmpty: false,
      };
    }

    const parts = cursor.split(':');
    if (parts.length !== 2 && parts.length !== 3) {
      return { offset: retainedEnd, expired: true, status: 'invalid', forceEmpty: true };
    }

    let turnId: string;
    let gen: number | null = null;
    let offset: number;
    if (parts.length === 3) {
      const [rawTurnId, rawGen, rawOffset] = parts;
      turnId = rawTurnId!;
      if (!/^\d+$/.test(rawGen ?? '') || !/^\d+$/.test(rawOffset ?? '')) {
        return { offset: retainedEnd, expired: true, status: 'invalid', forceEmpty: true };
      }
      gen = Number(rawGen);
      offset = Number(rawOffset);
      if (!Number.isSafeInteger(gen) || gen < 1 || !Number.isSafeInteger(offset) || offset < 0) {
        return { offset: retainedEnd, expired: true, status: 'invalid', forceEmpty: true };
      }
    } else {
      const [rawTurnId, rawOffset] = parts;
      turnId = rawTurnId!;
      if (!/^\d+$/.test(rawOffset ?? '')) {
        return { offset: retainedEnd, expired: true, status: 'invalid', forceEmpty: true };
      }
      offset = Number(rawOffset);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        return { offset: retainedEnd, expired: true, status: 'invalid', forceEmpty: true };
      }
    }

    if (turnId !== turn.id) {
      return { offset: retainedEnd, expired: true, status: 'mismatched', forceEmpty: true };
    }

    const generationChanged = gen !== null ? gen !== turn.outputGeneration : turn.outputGeneration > 1;
    if (generationChanged) {
      return {
        offset: turn.baseOffset,
        expired: true,
        status: turn.status === 'interrupted' ? 'restarted' : 'expired',
        forceEmpty: false,
      };
    }

    if (offset < turn.baseOffset) {
      return { offset: turn.baseOffset, expired: true, status: 'expired', forceEmpty: false };
    }
    if (offset > retainedEnd) {
      return { offset: retainedEnd, expired: true, status: 'expired', forceEmpty: true };
    }
    if (offset === retainedEnd) {
      return { offset: retainedEnd, expired: false, status: 'eof', forceEmpty: false };
    }
    return { offset, expired: false, status: 'valid', forceEmpty: false };
  }

  async getTurn(request: ControlGetTurnRequest): Promise<ControlGetTurnResult> {
    await this.restorePersistedHistory();
    const liveTurn = this.turns.get(request.turnId);
    if (!liveTurn) {
      const persisted = await this.repos.sessionHistory?.findTurnById(request.turnId);
      if (!persisted) throw new Error(`Turn '${request.turnId}' not found`);
      return this.readTurn(this.persistedToTrackedTurn(persisted), request, true);
    }

    const waitMs = Math.min(Math.max(request.waitMs ?? 0, 0), MAX_TURN_WAIT_MS);
    const deadline = Date.now() + waitMs;
    do {
      await this.refreshTurn(liveTurn);
      if (
        request.afterVersion === undefined ||
        liveTurn.version > request.afterVersion ||
        liveTurn.status === 'needs_input' ||
        liveTurn.status === 'completed' ||
        liveTurn.status === 'failed' ||
        liveTurn.status === 'interrupted'
      ) {
        break;
      }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(750, deadline - Date.now())));
    } while (Date.now() <= deadline);

    return this.readTurn(liveTurn, request, false);
  }

  private readTurn(turn: TrackedTurn, request: ControlGetTurnRequest, archived = false): ControlGetTurnResult {
    if (request.maxBytes !== undefined && (!Number.isFinite(request.maxBytes) || request.maxBytes < 1)) {
      throw new Error(`Invalid maxBytes (${String(request.maxBytes)}): must be at least 1 byte`);
    }
    const retainedEnd = turn.baseOffset + utf8ByteLength(turn.output);
    const cursor = this.cursorOffset(turn, request.cursor, retainedEnd);
    const relativeOffset = Math.max(0, cursor.offset - turn.baseOffset);
    const available = cursor.forceEmpty ? Buffer.alloc(0) : Buffer.from(turn.output, 'utf8').subarray(relativeOffset);
    const unchanged =
      !cursor.forceEmpty &&
      request.afterVersion !== undefined &&
      turn.version <= request.afterVersion &&
      available.length === 0;
    const maxBytes = Math.min(Math.trunc(request.maxBytes ?? DEFAULT_TURN_READ_BYTES), MAX_TURN_READ_BYTES);
    let chunkLength = Math.min(available.length, maxBytes);
    while (chunkLength > 0 && chunkLength < available.length && (available[chunkLength]! & 0xc0) === 0x80) {
      chunkLength -= 1;
    }
    if (available.length > 0 && chunkLength === 0) {
      const firstByte = available[0]!;
      const minCharBytes = firstByte >= 0xf0 ? 4 : firstByte >= 0xe0 ? 3 : firstByte >= 0xc0 ? 2 : 1;
      throw new Error(
        `Invalid maxBytes (${maxBytes}): must be at least ${minCharBytes} bytes to read the next UTF-8 character without truncation`
      );
    }
    const chunk = available.subarray(0, chunkLength);
    const nextOffset =
      cursor.status === 'invalid' || cursor.status === 'mismatched'
        ? turn.baseOffset
        : cursor.offset + chunk.length;
    const rawOutput = chunk.toString('utf8');
    const outputMode = request.outputMode ?? 'compact';
    const compacted = outputMode === 'compact'
      ? resolveHarnessOutputAdapter(turn.harness).compact(rawOutput)
      : { output: rawOutput, omitted: [] };
    const delimiterMatches = rawOutput.match(/<<<SPAWNEA_RESPONSE_BEGIN>>>[\s\S]*?<<<SPAWNEA_RESPONSE_END>>>/g) ?? [];
    const delimited = request.cursor ? delimiterMatches.length > 0 : delimiterMatches.length > turn.promptDelimiterPairs;
    const selectedDelimiter = request.cursor ? delimiterMatches.at(-1) : delimiterMatches[turn.promptDelimiterPairs];
    const delimitedOutput = delimited
      ? selectedDelimiter
        ?.replace(/^<<<SPAWNEA_RESPONSE_BEGIN>>>\s*/, '')
        .replace(/\s*<<<SPAWNEA_RESPONSE_END>>>$/, '')
      : undefined;
    const extracted = delimitedOutput ?? compacted.output;
    const compactBounded = outputMode === 'compact' ? truncateUtf8Head(extracted, maxBytes) : null;
    const output = compactBounded ? compactBounded.text : compacted.output;
    const interrupted = Boolean(turn.interrupted || turn.status === 'interrupted');
    return {
      apiVersion: SPAWNEA_CONTROL_API_VERSION,
      turnId: turn.id,
      sessionId: turn.sessionId,
      status: unchanged ? 'unchanged' : turn.status,
      version: turn.version,
      cursor: `${turn.id}:${turn.outputGeneration}:${nextOffset}`,
      output: unchanged || cursor.forceEmpty ? '' : output,
      outputMode,
      truncated: available.length > maxBytes || Boolean(compactBounded?.truncated),
      retainedTruncated: Boolean(turn.truncated),
      cursorExpired: cursor.expired,
      cursorStatus: cursor.status,
      archived,
      interrupted,
      extraction: delimited ? 'delimited' : turn.status === 'completed' ? 'best_effort' : 'none',
      confidence: delimited ? 'high' : turn.status === 'completed' ? 'medium' : 'low',
      omitted: compacted.omitted,
      changedAt: turn.changedAt,
    };
  }

  async listChildFiles(sessionId: string, subPath?: string) {
    const entries = await this.sessionManager.listFiles(sessionId, subPath);
    return { apiVersion: SPAWNEA_CONTROL_API_VERSION, sessionId, entries: entries.slice(0, 500), truncated: entries.length > 500 };
  }

  async readChildFile(sessionId: string, path: string, maxBytes = 65_536) {
    const file = await this.sessionManager.readFile(sessionId, path, Math.min(Math.max(maxBytes, 1), 131_072));
    return { apiVersion: SPAWNEA_CONTROL_API_VERSION, sessionId, file };
  }

  async getChildGitStatus(sessionId: string) {
    return { apiVersion: SPAWNEA_CONTROL_API_VERSION, sessionId, status: await this.sessionManager.getGitStatus(sessionId) };
  }

  async getChildGitDiff(sessionId: string, filePath?: string, maxLines = 2_000) {
    const session = await this.repos.sessions.findById(sessionId);
    if (!session) throw new Error(`Session '${sessionId}' not found`);
    const diff = await this.sessionManager.getGitDiff(sessionId, {
      filePath,
      baseCommit: session.managedWorktree ? session.baseCommit : undefined,
      maxLines: Math.min(Math.max(maxLines, 1), 10_000),
    });
    return { apiVersion: SPAWNEA_CONTROL_API_VERSION, sessionId, diff };
  }

  async listChildArtifacts(sessionId: string) {
    const artifacts = await this.repos.artifacts.findBySessionId(sessionId);
    return { apiVersion: SPAWNEA_CONTROL_API_VERSION, sessionId, artifacts: artifacts.slice(0, 200), truncated: artifacts.length > 200 };
  }

  async navigate(request: ControlNavigationRequest): Promise<ControlNavigationResult> {
    let session = await this.repos.sessions.findById(request.sessionId);
    if (!session) {
      if (request.parentSessionId) {
        session = await this.repos.sessions.findByParentAndAlias(
          request.parentSessionId,
          request.sessionId
        );
      } else if (request.sessionId.startsWith('child-')) {
        const all = await this.repos.sessions.findAll();
        const matches = all.filter((s) => s.childAlias === request.sessionId);
        if (matches.length === 1) {
          session = matches[0];
        } else if (matches.length > 1) {
          throw new Error(
            `Multiple sessions match alias '${request.sessionId}'. Specify the session ID or parentSessionId to disambiguate.`
          );
        }
      }
    }
    if (!session) throw new Error(`Session '${request.sessionId}' not found`);
    const nextState: ControlUiState = {
      activeSessionId: session.id,
      activeTab: request.tab ?? this.uiState.activeTab,
    };
    this.uiState = nextState;
    const deliveredToRenderer = this.notifyNavigate?.(nextState) ?? false;
    return { apiVersion: SPAWNEA_CONTROL_API_VERSION, ...nextState, deliveredToRenderer };
  }

  private async executeFinalizationRequest(
    request: ControlFinalizationRequest,
    origin: FinishSessionOrigin
  ): Promise<void> {
    request.status = 'executing';
    try {
      const options = request.action === 'close'
        ? { stashChanges: request.dirtyChanges === 'stash' }
        : undefined;
      request.result = origin === 'agent-validated'
        ? await this.sessionManager.finishSession(request.sessionId, request.action, options, origin)
        : await this.sessionManager.finishSession(request.sessionId, request.action, options);
      request.status = 'completed';
      request.resolvedAt = new Date().toISOString();
      this.notifyDataChanged?.();
    } catch (error) {
      request.status = 'failed';
      request.error = errorMessage(error);
      request.resolvedAt = new Date().toISOString();
      this.rememberError(`finalize_session:${request.id}`, error);
    }
  }

  async requestFinalization(input: FinalizationInput, rootSessionId?: string): Promise<ControlFinalizationRequest> {
    if (input.action === 'close' && !input.dirtyChanges) {
      throw new Error("Close requests must explicitly choose dirtyChanges 'stash' or 'discard'");
    }
    if (input.action === 'integrate' && input.dirtyChanges) {
      throw new Error('Integrate requests cannot specify a dirty-changes policy');
    }
    if (input.action === 'integrate' && input.confirmation) {
      throw new Error("The 'llm-validated' confirmation is only valid for close requests");
    }

    const mode: ControlFinalizationMode = input.confirmation === 'llm-validated'
      ? 'agent-validated'
      : 'ui-confirmation';

    const fingerprint = JSON.stringify({
      sessionId: input.sessionId,
      action: input.action,
      dirtyChanges: input.dirtyChanges,
      confirmation: input.confirmation,
      force: input.force,
    });
    const requestKey = JSON.stringify([rootSessionId ?? null, input.clientRequestId]);
    const existing = this.finalizationRequestIds.get(requestKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new Error(`Client request ID '${input.clientRequestId}' was already used with a different finalization request`);
      }
      return { ...this.finalizationRequests.get(existing.requestId)! };
    }

    const session = await this.repos.sessions.findById(input.sessionId);
    if (!session) throw new Error(`Session '${input.sessionId}' not found`);
    if (!session.managedWorktree) {
      throw new Error(`Session '${input.sessionId}' is not a managed worktree session`);
    }
    if (input.action === 'integrate' && session.parentSessionId) {
      const server = await this.repos.servers.findById(session.serverId);
      const parent = session.parentSessionId ? await this.repos.sessions.findById(session.parentSessionId) : undefined;
      if (!server || !isLocalControlHost(server) || !parent || parent.serverId !== session.serverId) {
        throw new Error('Remote child integration is unsupported; inspect evidence or close the child instead');
      }
    }
    if (input.action === 'close' && session.parentSessionId && (session.status === 'working' || session.status === 'starting') && !input.force) {
      throw new Error("Closing a working child requires force=true");
    }

    const request: ControlFinalizationRequest = {
      id: randomUUID(),
      clientRequestId: input.clientRequestId,
      sessionId: session.id,
      sessionName: session.name,
      branch: session.branch,
      baseBranch: session.baseBranch ?? 'main',
      worktreePath: session.worktreePath,
      action: input.action,
      dirtyChanges: input.dirtyChanges,
      force: input.force,
      mode,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    this.finalizationRequests.set(request.id, request);
    this.finalizationRequestIds.set(requestKey, { fingerprint, requestId: request.id });
    if (mode === 'agent-validated') {
      await this.executeFinalizationRequest(request, 'agent-validated');
    } else {
      this.notifyFinalizationRequested?.({ ...request });
    }
    return { ...request };
  }

  getFinalizationRequest(requestId: string): ControlFinalizationRequest {
    const request = this.finalizationRequests.get(requestId);
    if (!request) throw new Error(`Finalization request '${requestId}' not found`);
    return { ...request };
  }

  listFinalizationRequests(includeResolved = false): ControlFinalizationRequest[] {
    return Array.from(this.finalizationRequests.values())
      .filter((request) => includeResolved || request.status === 'pending' || request.status === 'executing')
      .map((request) => ({ ...request }));
  }

  async resolveFinalizationRequest(
    requestId: string,
    decision: 'approve' | 'reject'
  ): Promise<ControlFinalizationRequest> {
    const request = this.finalizationRequests.get(requestId);
    if (!request) throw new Error(`Finalization request '${requestId}' not found`);
    if (request.status !== 'pending') {
      throw new Error(`Finalization request '${requestId}' is already ${request.status}`);
    }

    request.resolvedAt = new Date().toISOString();
    if (decision === 'reject') {
      request.status = 'rejected';
      return { ...request };
    }

    await this.executeFinalizationRequest(request, 'ui');
    return { ...request };
  }
}
