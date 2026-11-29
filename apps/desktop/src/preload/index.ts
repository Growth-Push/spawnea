import { contextBridge, ipcRenderer } from 'electron';
import type {
  Server,
  Project,
  Agent,
  Session,
  Artifact,
  FileEntry,
  SessionStatus,
  SessionTopologySnapshot,
  CreateSessionInput,
  AdoptSessionInput,
  DiscoveredTmuxSession,
  CatalogState,
  StateRulesStatus,
  CatalogReloadResult,
  AddProjectToCatalogInput,
  HostTestResult,
  HostHealthResult,

  HostSystemInfo,
  HostConnectionState,
  HostConnectionEndpoint,

  GitBranchDiscoveryResult,
  StateFeedbackSnapshot,
  StateFeedbackReport,
  StateFeedbackResult,
  FinishSessionAction,
  FinishSessionOptions,
  FinishSessionResult,
  ManagedWorktreeInspection,
  CreateChildSessionInput,
  ParentCloseAction,
  LocalDiscoveryScanResult,
  LocalDiscoverySelection,
  LocalDiscoveryPreviewResult,
  LocalDiscoveryApplyResult,
  ControlUiState,
  ControlNavigateEvent,
  ControlFinalizationRequest,
  ControlAgentContextSnapshot,
  ControlGetTurnResult,
  SubscriptionUsageProviderId,
  SubscriptionProviderUsageResult,
} from '@spawnea/domain';

const releaseSmokeApi = process.env.SPAWNEA_RELEASE_SMOKE === '1'
  ? { quitForReleaseSmoke: (): Promise<boolean> => ipcRenderer.invoke('app:quitForReleaseSmoke') }
  : {};

export const api = {
  ...releaseSmokeApi,
  getSessionLinks: (sessionId: string): Promise<Array<{ url: string; kind: 'repository' | 'issue' | 'pull'; source: 'task' | 'prompt' | 'output' }>> => ipcRenderer.invoke('github:links', sessionId),
  getSessionLinkStatuses: (sessionId: string, requestId: number): Promise<import('@spawnea/domain').GitHubLinkStatuses> => ipcRenderer.invoke('github:linkStatuses', sessionId, requestId),
  cancelSessionLinkStatuses: (sessionId: string, requestId: number): Promise<void> => ipcRenderer.invoke('github:cancelLinkStatuses', sessionId, requestId),

  beginDashboardHistory: (time?: number): Promise<void> => ipcRenderer.invoke('dashboard:begin', time),
  recordDashboardObservation: (sample: import('@spawnea/domain').DashboardObservation): Promise<void> => ipcRenderer.invoke('dashboard:recordObservation', sample),
  getDashboardHistory: (range?: { from: number; to: number }): Promise<import('@spawnea/domain').DashboardHistoryView> => ipcRenderer.invoke('dashboard:history', range),
  getDashboardHistoryPage: (range: { from: number; to: number }, cursor: import('@spawnea/domain').DashboardHistoryCursor | null): Promise<import('@spawnea/domain').DashboardHistoryPage> => ipcRenderer.invoke('dashboard:historyPage', range, cursor),

  // CLI PATH Management
  getCliPathStatus: (): Promise<{ installed: boolean; targetPath: string; symlinkPath: string; isValid: boolean; isInPath?: boolean; pathInstruction?: string; error?: string }> =>
    ipcRenderer.invoke('app:getCliPathStatus'),
  installCliInPath: (): Promise<{ installed: boolean; targetPath: string; symlinkPath: string; isValid: boolean; isInPath?: boolean; pathInstruction?: string; error?: string }> =>
    ipcRenderer.invoke('app:installCliInPath'),
  getActiveProfile: (): Promise<string | null> =>
    ipcRenderer.invoke('app:getActiveProfile'),

  // Operational Catalog
  getCatalog: (): Promise<CatalogState> => ipcRenderer.invoke('catalog:get'),
  getStateRulesStatus: (): Promise<StateRulesStatus | null> => ipcRenderer.invoke('stateRules:getStatus'),
  reloadCatalog: (): Promise<CatalogReloadResult> => ipcRenderer.invoke('catalog:reload'),
  addProjectToCatalog: (input: AddProjectToCatalogInput): Promise<CatalogReloadResult> =>
    ipcRenderer.invoke('catalog:addProject', input),
  scanLocalSetup: (): Promise<LocalDiscoveryScanResult> => ipcRenderer.invoke('localDiscovery:scan'),
  previewLocalDiscovery: (input: LocalDiscoverySelection): Promise<LocalDiscoveryPreviewResult> =>
    ipcRenderer.invoke('localDiscovery:preview', input),
  applyLocalDiscovery: (previewId: string): Promise<LocalDiscoveryApplyResult> =>
    ipcRenderer.invoke('localDiscovery:apply', previewId),

  // Server & Host Management
  listServers: (): Promise<Server[]> => ipcRenderer.invoke('servers:list'),
  saveServer: (server: Omit<Server, 'createdAt'>): Promise<Server> => ipcRenderer.invoke('servers:save', server),
  deleteServer: (id: string): Promise<void> => ipcRenderer.invoke('servers:delete', id),
  testServer: (id: string): Promise<HostTestResult> => ipcRenderer.invoke('servers:test', id),
  getHostHealth: (id?: string): Promise<Record<string, HostHealthResult>> => ipcRenderer.invoke('hosts:getHealth', id),
  checkHostHealth: (id?: string): Promise<Record<string, HostHealthResult>> => ipcRenderer.invoke('hosts:checkHealth', id),
  getHostSystemInfo: (id: string, forceRefresh = false): Promise<HostSystemInfo | null> =>
    ipcRenderer.invoke('hosts:getSystemInfo', id, forceRefresh),
  getHostConnectionState: (id: string): Promise<HostConnectionState> => ipcRenderer.invoke('hosts:getConnectionState', id),
  getHostConnectionEndpoint: (id: string): Promise<HostConnectionEndpoint | null> =>
    ipcRenderer.invoke('hosts:getConnectionEndpoint', id),
  retryHostConnection: (id: string): Promise<HostConnectionState> => ipcRenderer.invoke('hosts:retryConnection', id),
  discoverExternalSessions: (serverId: string): Promise<DiscoveredTmuxSession[]> =>
    ipcRenderer.invoke('hosts:discoverExternalSessions', serverId),

  // Project Management
  listProjects: (serverId?: string): Promise<Project[]> => ipcRenderer.invoke('projects:list', serverId),
  saveProject: (project: Omit<Project, 'createdAt'>): Promise<Project> => ipcRenderer.invoke('projects:save', project),
  deleteProject: (id: string): Promise<void> => ipcRenderer.invoke('projects:delete', id),
  discoverProjectBranches: (
    serverId: string,
    projectPath: string,
    preferredBranch?: string
  ): Promise<GitBranchDiscoveryResult> => ipcRenderer.invoke('projects:discoverBranches', serverId, projectPath, preferredBranch),
  discoverProjectWorktrees: (
    serverId: string,
    projectPath: string
  ): Promise<Array<{ path: string; branch?: string }>> => ipcRenderer.invoke('projects:discoverWorktrees', serverId, projectPath),
  chooseProjectPath: (serverId: string, currentPath?: string): Promise<{ path?: string; canceled: boolean; error?: string }> =>
    ipcRenderer.invoke('projects:choosePath', serverId, currentPath),

  // Agent Launch Configs
  listAgents: (): Promise<Agent[]> => ipcRenderer.invoke('agents:list'),
  saveAgent: (agent: Omit<Agent, 'createdAt'>): Promise<Agent> => ipcRenderer.invoke('agents:save', agent),
  deleteAgent: (id: string): Promise<void> => ipcRenderer.invoke('agents:delete', id),

  // Session Lifecycle
  listSessions: (): Promise<Session[]> => ipcRenderer.invoke('sessions:list'),
  reconcileSessions: (): Promise<Session[]> => ipcRenderer.invoke('sessions:reconcile'),
  createSession: (input: CreateSessionInput): Promise<Session> => ipcRenderer.invoke('sessions:create', input),
  createChildSession: (input: CreateChildSessionInput): Promise<Session> =>
    ipcRenderer.invoke('sessions:createChild', input),
  renameSession: (sessionId: string, name: string): Promise<Session> =>
    ipcRenderer.invoke('sessions:rename', sessionId, name),
  adoptSession: (input: AdoptSessionInput): Promise<Session> => ipcRenderer.invoke('sessions:adopt', input),
  unadoptSession: (sessionId: string): Promise<boolean> => ipcRenderer.invoke('sessions:unadopt', sessionId),
  attachSession: (sessionId: string, cols?: number, rows?: number): Promise<{ ptyChannelId: string }> =>
    ipcRenderer.invoke('sessions:attach', sessionId, cols, rows),
  detachSession: (sessionId: string): Promise<void> => ipcRenderer.invoke('sessions:detach', sessionId),
  stopSession: (sessionId: string): Promise<void> => ipcRenderer.invoke('sessions:stop', sessionId),
  finishSession: (
    sessionId: string,
    action: FinishSessionAction,
    options?: FinishSessionOptions
  ): Promise<FinishSessionResult> => ipcRenderer.invoke('sessions:finish', sessionId, action, options),
  inspectWorktree: (sessionId: string): Promise<ManagedWorktreeInspection> =>
    ipcRenderer.invoke('sessions:inspectWorktree', sessionId),
  deleteSession: (sessionId: string, childAction?: ParentCloseAction, options?: { releaseGitLocks?: boolean }): Promise<boolean> =>
    ipcRenderer.invoke('sessions:delete', sessionId, childAction, options),
  forgetSessionLocally: (sessionId: string): Promise<boolean> =>
    ipcRenderer.invoke('sessions:forgetLocal', sessionId),
  sendPrompt: (sessionId: string, prompt: string): Promise<{ delivered: boolean; deliveryMethod: 'pty' | 'tmux' }> =>
    ipcRenderer.invoke('sessions:sendPrompt', sessionId, prompt),
  saveSessionLayout: (sessionId: string): Promise<SessionTopologySnapshot> =>
    ipcRenderer.invoke('sessions:saveLayout', sessionId),
  resurrectSession: (sessionId: string): Promise<Session> =>
    ipcRenderer.invoke('sessions:resurrect', sessionId),

  // Explicit local agent control. The bridge never exposes an approval method to
  // agents; only this trusted renderer preload can resolve pending requests.
  syncControlUiState: (state: ControlUiState): void => {
    ipcRenderer.send('control:setUiState', state);
  },
  listControlFinalizationRequests: (includeResolved = false): Promise<ControlFinalizationRequest[]> =>
    ipcRenderer.invoke('control:listFinalizationRequests', includeResolved),
  getAgentContext: (sessionId: string): Promise<ControlAgentContextSnapshot> =>
    ipcRenderer.invoke('control:getAgentContext', sessionId),
  getAgentContextTurn: (sessionId: string, turnId: string, mode: 'compact' | 'raw'): Promise<ControlGetTurnResult> =>
    ipcRenderer.invoke('control:getAgentContextTurn', sessionId, turnId, mode),
  resolveControlFinalizationRequest: (
    requestId: string,
    decision: 'approve' | 'reject'
  ): Promise<ControlFinalizationRequest> =>
    ipcRenderer.invoke('control:resolveFinalizationRequest', requestId, decision),
  onControlNavigate: (callback: (state: ControlNavigateEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: ControlNavigateEvent) => callback(state);
    ipcRenderer.on('control:navigate', handler);
    return () => ipcRenderer.removeListener('control:navigate', handler);
  },
  onControlFinalizationRequested: (
    callback: (request: ControlFinalizationRequest) => void
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, request: ControlFinalizationRequest) => callback(request);
    ipcRenderer.on('control:finalizationRequested', handler);
    return () => ipcRenderer.removeListener('control:finalizationRequested', handler);
  },
  onControlDataChanged: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on('control:dataChanged', handler);
    return () => ipcRenderer.removeListener('control:dataChanged', handler);
  },

  openExternalUrl: (url: string): Promise<boolean> => ipcRenderer.invoke('shell:openExternalUrl', url),
  openConfig: (): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke('shell:openConfig'),
  writeClipboardText: (text: string): Promise<void> => ipcRenderer.invoke('clipboard:writeText', text),

  // Session Context Data (Files & Git)
  getFiles: (sessionId: string, subPath?: string): Promise<FileEntry[]> =>
    ipcRenderer.invoke('session:listFiles', sessionId, subPath),
  listFiles: (sessionId: string, subPath?: string): Promise<FileEntry[]> =>
    ipcRenderer.invoke('session:listFiles', sessionId, subPath),
  readFile: (
    sessionId: string,
    relativePath: string,
    maxBytes?: number
  ): Promise<import('@spawnea/domain').FileContentResult> =>
    ipcRenderer.invoke('session:readFile', sessionId, relativePath, maxBytes),
  getDiff: (sessionId: string): Promise<string> => ipcRenderer.invoke('session:getDiff', sessionId),
  getGitStatus: (sessionId: string): Promise<import('@spawnea/domain').GitStatusResult> =>
    ipcRenderer.invoke('session:getGitStatus', sessionId),
  getGitDiff: (
    sessionId: string,
    options?: import('@spawnea/domain').GitDiffOptions
  ): Promise<import('@spawnea/domain').GitDiffResult> =>
    ipcRenderer.invoke('session:getGitDiff', sessionId, options),
  getArtifacts: (sessionId: string): Promise<Artifact[]> =>
    ipcRenderer.invoke('session:getArtifacts', sessionId),
  uploadArtifact: (sessionId: string, localFilePath: string): Promise<Artifact> =>
    ipcRenderer.invoke('session:uploadArtifactFile', sessionId, localFilePath),
  uploadArtifactFile: (
    sessionId: string,
    localFilePath: string,
    direction?: import('@spawnea/domain').ArtifactDirection,
    customFilename?: string
  ): Promise<Artifact> =>
    ipcRenderer.invoke('session:uploadArtifactFile', sessionId, localFilePath, direction, customFilename),
  uploadArtifactData: (
    sessionId: string,
    buffer: Uint8Array,
    filename: string,
    mimeType: string,
    direction?: import('@spawnea/domain').ArtifactDirection
  ): Promise<Artifact> =>
    ipcRenderer.invoke('session:uploadArtifactData', sessionId, buffer, filename, mimeType, direction),
  pasteImage: (sessionId: string, imageBuffer: Uint8Array): Promise<Artifact> =>
    ipcRenderer.invoke('session:uploadArtifactData', sessionId, imageBuffer, `screenshot-${Date.now()}.png`, 'image/png', 'input'),
  promoteToArtifact: (sessionId: string, filePath: string): Promise<Artifact> =>
    ipcRenderer.invoke('session:promoteToArtifact', sessionId, filePath),
  getArtifactContent: (
    sessionId: string,
    artifactId: string,
    maxBytes?: number
  ): Promise<import('@spawnea/domain').FileContentResult> =>
    ipcRenderer.invoke('session:getArtifactContent', sessionId, artifactId, maxBytes),
  deleteArtifact: (sessionId: string, artifactId: string): Promise<boolean> =>
    ipcRenderer.invoke('session:deleteArtifact', sessionId, artifactId),
  clearArtifacts: (sessionId: string): Promise<number> =>
    ipcRenderer.invoke('session:clearArtifacts', sessionId),
  saveArtifactAs: (sessionId: string, artifactId: string): Promise<boolean> =>
    ipcRenderer.invoke('session:saveArtifactAs', sessionId, artifactId),
  openArtifactInOs: (sessionId: string, artifactId: string): Promise<import('@spawnea/domain').ArtifactOpenResult> =>
    ipcRenderer.invoke('session:openArtifactInOs', sessionId, artifactId),
  getLocalReferenceContext: (sessionId: string): Promise<{ workspacePath: string; homePath: string; persistedWorkspacePath: string } | null> =>
    ipcRenderer.invoke('session:getLocalReferenceContext', sessionId),
  getLocalReferencePaths: (sessionId: string, reference: string): Promise<{ fullPath: string; relativePath: string }> =>
    ipcRenderer.invoke('session:getLocalReferencePaths', sessionId, reference),
  getLocalReferenceContent: (sessionId: string, reference: string): Promise<import('@spawnea/domain').FileContentResult> =>
    ipcRenderer.invoke('session:getLocalReferenceContent', sessionId, reference),
  openLocalReference: (sessionId: string, reference: string, browser: boolean): Promise<void> =>
    ipcRenderer.invoke('session:openLocalReference', sessionId, reference, browser),
  openSnippetInEditor: (text: string): Promise<boolean> =>
    ipcRenderer.invoke('terminal:openSnippetInEditor', text),
  createArtifactFromText: (
    sessionId: string,
    filename: string,
    content: string
  ): Promise<Artifact> =>
    ipcRenderer.invoke('session:createArtifactFromText', sessionId, filename, content),
  getArtifactBlacklist: (): Promise<string[]> =>
    ipcRenderer.invoke('artifacts:getBlacklist'),
  addArtifactToBlacklist: (pattern: string): Promise<string[]> =>
    ipcRenderer.invoke('artifacts:addToBlacklist', pattern),
  removeArtifactFromBlacklist: (pattern: string): Promise<string[]> =>
    ipcRenderer.invoke('artifacts:removeFromBlacklist', pattern),
  onArtifactCreated: (callback: (sessionId: string, artifact: Artifact) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, sId: string, art: Artifact) => {
      callback(sId, art);
    };
    ipcRenderer.on('session:artifactCreated', handler);
    return () => ipcRenderer.removeListener('session:artifactCreated', handler);
  },


  // PTY Streaming Events
  writePty: (channelId: string, data: string): void => {
    ipcRenderer.send('pty:write', channelId, data);
  },
  resizePty: (channelId: string, cols: number, rows: number): void => {
    ipcRenderer.send('pty:resize', channelId, cols, rows);
  },
  onPtyData: (callback: (channelId: string, data: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, channelId: string, data: string) => {
      callback(channelId, data);
    };
    ipcRenderer.on('pty:data', handler);
    return () => ipcRenderer.removeListener('pty:data', handler);
  },
  onPtyExit: (callback: (channelId: string, exitCode: number) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, channelId: string, exitCode: number) => {
      callback(channelId, exitCode);
    };
    ipcRenderer.on('pty:exit', handler);
    return () => ipcRenderer.removeListener('pty:exit', handler);
  },
  ackPty: (channelId: string, bytes: number): void => {
    ipcRenderer.send('pty:ack', channelId, bytes);
  },
  readyPty: (channelId: string): void => {
    ipcRenderer.send('pty:ready', channelId);
  },

  // Attention & Status Supervision Events
  setActiveSession: (sessionId: string | null): void => {
    ipcRenderer.send('session:setActive', sessionId);
  },
  checkSessionStatus: (sessionId: string): Promise<import('@spawnea/domain').SessionStatusResult> =>
    ipcRenderer.invoke('sessions:checkStatus', sessionId),
  checkAllStatuses: (): Promise<Record<string, import('@spawnea/domain').SessionStatusResult>> =>
    ipcRenderer.invoke('sessions:checkAllStatuses'),
  getStateSnapshot: (sessionId: string): Promise<StateFeedbackSnapshot> =>
    ipcRenderer.invoke('session:getStateSnapshot', sessionId),
  submitStateFeedback: (report: StateFeedbackReport): Promise<StateFeedbackResult> =>
    ipcRenderer.invoke('session:submitStateFeedback', report),
  onStatusChanged: (
    callback: (
      sessionId: string,
      status: SessionStatus,
      result?: import('@spawnea/domain').SessionStatusResult
    ) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      sessionId: string,
      status: SessionStatus,
      result?: import('@spawnea/domain').SessionStatusResult
    ) => {
      callback(sessionId, status, result);
    };
    ipcRenderer.on('session:statusChanged', handler);
    return () => ipcRenderer.removeListener('session:statusChanged', handler);
  },
  onCheckStateChanged: (
    callback: (sessionId: string, checking: boolean) => void
  ): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      sessionId: string,
      checking: boolean
    ) => {
      callback(sessionId, checking);
    };
    ipcRenderer.on('session:checkStateChanged', handler);
    return () => ipcRenderer.removeListener('session:checkStateChanged', handler);
  },
  onHostConnectionStateChanged: (callback: (state: HostConnectionState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: HostConnectionState) => {
      callback(state);
    };
    ipcRenderer.on('host:connectionStateChanged', handler);
    return () => ipcRenderer.removeListener('host:connectionStateChanged', handler);
  },
  onSessionReconnected: (callback: (data: { sessionId: string; ptyChannelId: string }) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: { sessionId: string; ptyChannelId: string }) => {
      callback(data);
    };
    ipcRenderer.on('session:reconnected', handler);
    return () => ipcRenderer.removeListener('session:reconnected', handler);
  },
  onSessionActivate: (callback: (sessionId: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, sessionId: string) => {
      callback(sessionId);
    };
    ipcRenderer.on('session:activate', handler);
    return () => ipcRenderer.removeListener('session:activate', handler);
  },
  onHostHealthUpdated: (callback: (health: HostHealthResult) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, health: HostHealthResult) => {
      callback(health);
    };
    ipcRenderer.on('host:healthUpdated', handler);
    return () => ipcRenderer.removeListener('host:healthUpdated', handler);
  },
  // Subscription Usage
  listUsageProviders: (): Promise<SubscriptionUsageProviderId[]> =>
    ipcRenderer.invoke('usage:listProviders'),
  getProviderUsage: (
    provider: SubscriptionUsageProviderId,
    options?: { forceRefresh?: boolean }
  ): Promise<SubscriptionProviderUsageResult> =>
    ipcRenderer.invoke('usage:getProvider', provider, options),

  onHostsHealthChanged: (callback: (healthMap: Record<string, HostHealthResult>) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, healthMap: Record<string, HostHealthResult>) => {
      callback(healthMap);
    };
    ipcRenderer.on('hosts:healthChanged', handler);
    return () => ipcRenderer.removeListener('hosts:healthChanged', handler);
  },
};

export type SpawneaApi = typeof api;

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('spawneaApi', api);
  } catch (error) {
    console.error('Failed to expose spawneaApi in main world:', error);
  }
} else {
  const target = globalThis as unknown as { spawneaApi: SpawneaApi };
  target.spawneaApi = api;
}
