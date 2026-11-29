import { app, BrowserWindow, clipboard, ipcMain, shell, dialog, type WebContents } from 'electron';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, mkdtempSync } from 'node:fs';
import { mkdir, rm as rmAsync, writeFile } from 'node:fs/promises';
import { createDatabase, createRepositories, DashboardHistoryRepository, type Repositories } from '@spawnea/db';
import {
  createLogger,
  createFileLogHandler,
  DefaultLogger,
  createCatalogProjectPathLocator,
  isOnePasswordReference,
  maskSensitiveData,
  isLoopbackHost,
  type CreateSessionInput,
  type CreateChildSessionInput,
  type Session,
  type LogLevel,
  type ArtifactDirection,
  type ArtifactOpenResult,
  type StateRulesStatus,
} from '@spawnea/domain';
import { CatalogManager } from './catalog-manager.js';
import { initializeStateRules } from './state-rules.js';
import { SessionGitHubStatusRequests } from './github-link-status.js';
import { SessionContextStore } from './session-context-store.js';
import { PtyBroker } from './pty-broker.js';
import { SessionManager } from './session-manager.js';
import { SessionSupervisor } from './session-supervisor.js';
import { NotificationBroker } from './notification-broker.js';
import { ArtifactManager } from './artifact-manager.js';
import { openWorkspaceHtml } from './open-workspace-html.js';
import { LocalDiscoveryService } from './local-discovery-service.js';
import { AgentControlService } from './agent-control-service.js';
import { ControlGateway } from './control-gateway.js';
import { MobileApiServer } from './mobile-api-server.js';
import { isControlEnabled } from './control-config.js';
import { getOriginalProcessPath, initializeProcessPath } from './process-path.js';
import { getCliPathStatus, installCliInPath } from './cli-path-installer.js';
import { SubscriptionUsageService, handleUsageGetProvider } from './subscription-usage-service.js';
import { parseProfileFromArgs, initializeActiveCatalogPath, resolveSpawneaUserDataPath } from './product-paths.js';
import { resolveDesktopRuntimePaths } from './runtime-paths.js';
import {
  sanitizeCatalogResultForRenderer,
  sanitizeCatalogStateForRenderer,
} from './catalog-redaction.js';

initializeProcessPath();

const activeProfile = parseProfileFromArgs(process.argv, process.env);
if (activeProfile) {
  process.env.SPAWNEA_PROFILE = activeProfile;
}

const derivedLegacyUserDataPath = app.getPath('userData');
const smokeUserDataPath = process.env.SPAWNEA_SMOKE_TEST === '1' || process.argv.includes('--smoke-test')
  ? mkdtempSync(join(tmpdir(), 'spawnea-smoke-'))
  : undefined;
app.setName('spawnea');
app.setPath('userData', resolveSpawneaUserDataPath(
  app.getPath('appData'),
  derivedLegacyUserDataPath,
  process.env.SPAWNEA_USER_DATA_DIR || smokeUserDataPath,
  activeProfile,
));


// Polyfill global __filename and __dirname for native modules in ESM if needed
try {
  const metaUrl = import.meta.url;
  if (metaUrl) {
    const curFile = fileURLToPath(metaUrl);
    const curDir = dirname(curFile);
    if (typeof (globalThis as any).__filename === 'undefined') {
      (globalThis as any).__filename = curFile;
    }
    if (typeof (globalThis as any).__dirname === 'undefined') {
      (globalThis as any).__dirname = curDir;
    }
  }
} catch {
  // Ignore in CommonJS
}

process.on('unhandledRejection', (reason) => {
  console.error('[Spawnea Fatal Unhandled Rejection]:', maskSensitiveData(reason));
});

process.on('uncaughtException', (err) => {
  console.error('[Spawnea Fatal Uncaught Exception]:', maskSensitiveData(err));
});

// Keep diagnostics inside private application storage unless explicitly overridden.
function resolveLogPath(): string {
  if (process.env.SPAWNEA_LOG_FILE) {
    return resolve(process.env.SPAWNEA_LOG_FILE);
  }
  return join(app.getPath('userData'), 'logs', 'spawnea.log');
}

const logFilePath = resolveLogPath();
const fileLogHandler = createFileLogHandler(logFilePath);
const minLogLevel: LogLevel = (
  process.env.SPAWNEA_LOG_LEVEL || 'debug'
) as LogLevel;

const logger = createLogger('DesktopMain', {
  minLevel: minLogLevel,
  handlers: [DefaultLogger.defaultConsoleHandler, fileLogHandler],
});

let repositories: Repositories | null = null;
let dbConnection: ReturnType<typeof createDatabase> | null = null;
let catalogManager: CatalogManager | null = null;
let contextStore: SessionContextStore | null = null;
let ptyBroker: PtyBroker | null = null;
let sessionManager: SessionManager | null = null;
let artifactManager: ArtifactManager | null = null;
let sessionSupervisor: SessionSupervisor | null = null;
let notificationBroker: NotificationBroker | null = null;
let localDiscoveryService: LocalDiscoveryService | null = null;
let agentControlService: AgentControlService | null = null;
let stateRulesStatus: StateRulesStatus | null = null;
let controlGateway: ControlGateway | null = null;
let mobileApiServer: MobileApiServer | null = null;
let mainRendererUrl: string | undefined;
let mainWindowRef: BrowserWindow | null = null;
let shutdownPromise: Promise<void> | null = null;
let shutdownComplete = false;
let quitRequestScheduled = false;
let terminationSignal: 'SIGINT' | 'SIGTERM' | null = null;

function getLiveWebContents(): WebContents | null {
  const window = mainWindowRef;
  if (!window || window.isDestroyed()) return null;
  try {
    const webContents = window.webContents;
    return webContents.isDestroyed() ? null : webContents;
  } catch {
    // Electron can destroy the window between the checks above and access to
    // its webContents while the application is shutting down.
    return null;
  }
}

async function shutdownApplication(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;

  // Stop delivering background updates before asynchronous cleanup begins.
  mainWindowRef = null;
  shutdownPromise = (async () => {
    if (controlGateway) {
      await controlGateway.close().catch((err) => {
        logger.error('Error closing Spawnea control gateway', { error: err });
      });
      controlGateway = null;
    }
    if (mobileApiServer) {
      await mobileApiServer.close().catch((err) => {
        logger.error('Error closing Mobile API server', { error: err });
      });
      mobileApiServer = null;
    }
    if (sessionSupervisor) {
      sessionSupervisor.stopPolling();
    }
    if (sessionManager) {
      try {
        await sessionManager.dispose();
      } catch (err) {
        logger.error('Error disposing session manager', { error: err });
      }
    }
    if (agentControlService) {
      try {
        await agentControlService.dispose();
      } catch (err) {
        logger.error('Error disposing agent control service', { error: err });
      }
      agentControlService = null;
    }
    if (dbConnection) {
      try {
        dbConnection.close();
      } catch (err) {
        logger.error('Error closing database connection', { error: err });
      }
    }
    try {
      await fileLogHandler.close?.();
    } catch {
      // A diagnostics failure must not prevent the application from exiting.
    }
  })();
  void shutdownPromise.then(
    () => { shutdownComplete = true; },
    () => { shutdownComplete = true; },
  );

  return shutdownPromise;
}

async function handleTerminationSignal(signal: 'SIGINT' | 'SIGTERM'): Promise<void> {
  if (terminationSignal) return;
  terminationSignal = signal;
  logger.info('Received termination signal; cleaning up application resources', { signal });
  await shutdownApplication();
  app.exit(signal === 'SIGINT' ? 130 : 143);
}

// Best-effort graceful signal cleanup. The control gateway also starts a detached
// watchdog because Chromium may terminate before these async handlers complete.
process.on('SIGINT', () => {
  void handleTerminationSignal('SIGINT');
});

process.on('SIGTERM', () => {
  void handleTerminationSignal('SIGTERM');
});

// app.quit() can bypass window-all-closed. Keep every quit request blocked
// until asynchronous cleanup completes.
app.on('before-quit', (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (quitRequestScheduled) return;
  quitRequestScheduled = true;
  void shutdownApplication().then(() => app.quit());
});

async function seedInitialDataIfEmpty(repos: Repositories): Promise<void> {
  const existingServers = await repos.servers.findAll();
  if (existingServers.length === 0) {
    logger.info('Seeding initial server entity');
    await repos.servers.save({
      id: 'srv-local',
      name: 'Local Workstation',
      host: 'localhost',
      sshPort: 22,
      enabled: true,
    });
  }

  const existingAgents = await repos.agents.findAll();
  if (existingAgents.length === 0) {
    logger.info('Seeding standard agent entities');
    await repos.agents.save({
      id: 'agent-claude',
      name: 'Claude Code',
      harness: 'claude',
      command: 'claude',
    });
    await repos.agents.save({
      id: 'agent-codex',
      name: 'Codex CLI',
      harness: 'codex',
      command: 'codex',
    });
    await repos.agents.save({
      id: 'agent-shell',
      name: 'Interactive Shell',
      harness: 'shell',
      command: 'bash',
    });
  }
}

async function syncCatalogToRepositories(catalog: import('@spawnea/domain').OperationalCatalog, repos: Repositories): Promise<void> {
  const activeHostIds = new Set(Object.keys(catalog.hosts));
  const activeProjectIds = new Set<string>();
  const activeAgentIds = new Set<string>();

  for (const host of Object.values(catalog.hosts)) {
    const credentialBackedTarget = Boolean(host.ssh && isOnePasswordReference(host.ssh.target));
    const credentialBackedUser = Boolean(host.ssh?.user && isOnePasswordReference(host.ssh.user));
    const credentialBackedPort = Boolean(host.ssh && typeof host.ssh.port === 'string');
    await repos.servers.save({
      id: host.id,
      name: host.name,
      host: host.ssh ? (credentialBackedTarget ? 'credential-backed' : host.ssh.target) : 'localhost',
      sshUser: credentialBackedUser ? undefined : host.ssh?.user,
      sshPort: host.ssh && !credentialBackedPort && typeof host.ssh.port === 'number' ? host.ssh.port : 22,
      sshConfigAlias: credentialBackedTarget ? undefined : host.ssh?.target,
      enabled: host.enabled,
    });

    for (const proj of Object.values(host.projects)) {
      const projId = `${host.id}:${proj.id}`;
      activeProjectIds.add(projId);
      await repos.projects.save({
        id: projId,
        serverId: host.id,
        name: proj.name,
        rootPath: isOnePasswordReference(proj.path)
          ? createCatalogProjectPathLocator(host.id, proj.id)
          : proj.path,
        repoUrl: proj.git_url,
        baseBranch: proj.base_branch,
      });
    }

    for (const harness of Object.values(host.harnesses)) {
      const agentId = `${host.id}:${harness.id}`;
      activeAgentIds.add(agentId);
      await repos.agents.save({
        id: agentId,
        name: `${harness.name} (${host.name})`,
        harness: harness.command,
        command: harness.command,
        argsTemplate: harness.args,
      });
    }

    // Always provide a default shell harness at the end if not explicitly defined
    if (!host.harnesses['shell']) {
      const shellAgentId = `${host.id}:shell`;
      activeAgentIds.add(shellAgentId);
      await repos.agents.save({
        id: shellAgentId,
        name: `Interactive Shell (${host.name})`,
        harness: 'shell',
        command: host.ssh ? 'sh' : (process.env.SHELL || 'sh'),
        argsTemplate: [],
      });
    }
  }

  // Remove stale servers, projects, and agents that no longer exist in the catalog
  // (unless referenced by saved sessions)
  const sessions = await repos.sessions.findAll();
  const referencedServerIds = new Set(sessions.map((s) => s.serverId));
  const referencedProjectIds = new Set(sessions.map((s) => s.projectId));
  const referencedAgentIds = new Set(sessions.map((s) => s.agentId));

  const existingProjects = await repos.projects.findAll();
  for (const p of existingProjects) {
    if (!activeProjectIds.has(p.id) && !referencedProjectIds.has(p.id)) {
      await repos.projects.delete(p.id);
    }
  }

  const existingAgents = await repos.agents.findAll();
  for (const a of existingAgents) {
    if (!activeAgentIds.has(a.id) && !referencedAgentIds.has(a.id)) {
      await repos.agents.delete(a.id);
    }
  }

  const existingServers = await repos.servers.findAll();
  for (const s of existingServers) {
    if (!activeHostIds.has(s.id) && !referencedServerIds.has(s.id)) {
      await repos.servers.delete(s.id);
    }
  }
}

function registerIpcHandlers(
  repos: Repositories,
  catManager: CatalogManager,
  sessManager: SessionManager,
  broker: PtyBroker,
  supervisor: SessionSupervisor,
  notifications: NotificationBroker,
  artManager: ArtifactManager,
  discoveryService: LocalDiscoveryService,
  controlService: AgentControlService
): void {
  // Dashboard history is local metadata and never contains terminal output.
  const history = new DashboardHistoryRepository(dbConnection!.sqlite, 'launch');
  ipcMain.handle('dashboard:begin', (_event, time?: number) => {
    if (time !== undefined && (!Number.isSafeInteger(time) || time < 0)) throw new Error('Invalid dashboard observation time');
    history.begin(time ?? Date.now());
  });
  ipcMain.handle('dashboard:recordObservation', (_event, sample: import('@spawnea/domain').DashboardObservation) => {
    if (!sample || !Number.isSafeInteger(sample.time) || sample.time < 0 || !Number.isSafeInteger(sample.parents) || sample.parents < 0 || !Number.isSafeInteger(sample.children) || sample.children < 0 || typeof sample.gap !== 'boolean') {
      throw new Error('Invalid dashboard observation');
    }
    history.record(sample);
  });
  ipcMain.handle('dashboard:history', (_event, range?: { from: number; to: number }) => {
    if (range && (!Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to) || range.from < 0 || range.to < range.from)) throw new Error('Invalid dashboard history range');
    return history.view(range?.from, range?.to);
  });
  ipcMain.handle('dashboard:historyPage', (_event, range: { from: number; to: number }, cursor: import('@spawnea/domain').DashboardHistoryCursor | null) => {
    if (!range || !Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to) || range.from < 0 || range.to < range.from || (cursor && (!Number.isSafeInteger(cursor.time) || !Number.isSafeInteger(cursor.id) || cursor.id < 1 || cursor.time < range.from || cursor.time > range.to))) throw new Error('Invalid dashboard history page');
    return history.page(range.from, range.to, cursor, 100);
  });
  ipcMain.handle('github:links', async (_event, sessionId: string) => repos.github?.links(sessionId) ?? []);
  const githubStatus = new SessionGitHubStatusRequests(repos);
  ipcMain.handle('github:linkStatuses', async (event, sessionId: unknown, requestId: unknown) => {
    if (event.sender !== mainWindowRef?.webContents || typeof sessionId !== 'string' || !sessionId || sessionId.length > 256
      || typeof requestId !== 'number' || !Number.isSafeInteger(requestId) || requestId < 1) return {};
    const cancel = () => githubStatus.cancel(sessionId, requestId);
    event.sender.once('destroyed', cancel);
    event.sender.once('render-process-gone', cancel);
    try {
      return await githubStatus.refresh(sessionId, requestId);
    } finally {
      event.sender.removeListener('destroyed', cancel);
      event.sender.removeListener('render-process-gone', cancel);
    }
  });
  ipcMain.handle('github:cancelLinkStatuses', (event, sessionId: unknown, requestId: unknown) => {
    if (event.sender === mainWindowRef?.webContents) githubStatus.cancel(sessionId, requestId);
  });
  if (process.env.SPAWNEA_RELEASE_SMOKE === '1') {
    ipcMain.handle('app:quitForReleaseSmoke', (event) => {
      if (event.sender !== mainWindowRef?.webContents) {
        throw new Error('Release smoke quit can only be requested by the Spawnea window');
      }
      // Give the IPC response time to reach the smoke runner before quitting.
      setTimeout(() => app.quit(), 100);
      return true;
    });
  }

  // Operational Catalog Handlers
  ipcMain.handle('stateRules:getStatus', async () => stateRulesStatus);
  ipcMain.handle('catalog:get', async () => sanitizeCatalogStateForRenderer(catManager.getState()));
  ipcMain.handle('catalog:reload', async () => {
    const result = catManager.reload();
    if (result.success && result.catalog) {
      await syncCatalogToRepositories(result.catalog, repos);
      sessManager.checkAllHostsHealth().catch((err) => {
        logger.warn('Failed to check host health on catalog reload', { error: err });
      });
    }
    return sanitizeCatalogResultForRenderer(result);
  });
  ipcMain.handle('catalog:addProject', async (_event, input: import('@spawnea/domain').AddProjectToCatalogInput) => {
    const result = await catManager.addProject(input);
    if (result.success && result.catalog) {
      await syncCatalogToRepositories(result.catalog, repos);
    }
    return sanitizeCatalogResultForRenderer(result);
  });
  ipcMain.handle('localDiscovery:scan', async () => discoveryService.scan());
  ipcMain.handle('localDiscovery:preview', async (_event, input: import('@spawnea/domain').LocalDiscoverySelection) => (
    maskSensitiveData(await discoveryService.preview(input))
  ));
  ipcMain.handle('localDiscovery:apply', async (_event, previewId: string) => {
    const result = await discoveryService.apply(previewId);
    if (result.success && result.catalog) {
      await syncCatalogToRepositories(result.catalog, repos);
    }
    return sanitizeCatalogResultForRenderer(result);
  });

  // Server & Host Handlers
  ipcMain.handle('servers:list', async () => repos.servers.findAll());
  ipcMain.handle('servers:save', async (_event, server) => repos.servers.save(server));
  ipcMain.handle('servers:delete', async (_event, id: string) => repos.servers.delete(id));
  ipcMain.handle('servers:test', async (_event, id: string) => sessManager.testHost(id));
  ipcMain.handle('hosts:getHealth', async (_event, id?: string) => {
    if (id) {
      const cached = sessManager.getCachedHostHealth(id);
      return cached ? { [id]: cached } : {};
    }
    return sessManager.getAllCachedHostHealth();
  });
  ipcMain.handle('hosts:checkHealth', async (_event, id?: string) => {
    if (id) {
      const res = await sessManager.checkHostHealth(id);
      return { [id]: res };
    }
    return sessManager.checkAllHostsHealth({ includeCredentialBacked: true });
  });
  ipcMain.handle('hosts:getSystemInfo', async (_event, id: string, forceRefresh = false) =>
    sessManager.getHostSystemInfo(id, forceRefresh === true)
  );
  ipcMain.handle('hosts:getConnectionState', async (_event, serverId: string) => sessManager.getHostConnectionState(serverId));
  ipcMain.handle('hosts:getConnectionEndpoint', async (_event, serverId: string) =>
    sessManager.getHostConnectionEndpoint(serverId)
  );
  ipcMain.handle('hosts:retryConnection', async (_event, serverId: string) => sessManager.retryHostConnection(serverId));
  ipcMain.handle('hosts:discoverExternalSessions', async (_event, serverId: string) =>
    sessManager.discoverExternalSessions(serverId)
  );

  // Project Handlers
  ipcMain.handle('projects:list', async (_event, serverId?: string) =>
    serverId ? repos.projects.findByServerId(serverId) : repos.projects.findAll()
  );
  ipcMain.handle('projects:save', async (_event, project) => repos.projects.save(project));
  ipcMain.handle('projects:delete', async (_event, id: string) => repos.projects.delete(id));
  ipcMain.handle(
    'projects:discoverBranches',
    async (_event, serverId: string, projectPath: string, preferredBranch?: string) =>
      sessManager.discoverProjectBranches(serverId, projectPath, preferredBranch)
  );
  ipcMain.handle(
    'projects:discoverWorktrees',
    async (_event, serverId: string, projectPath: string) =>
      sessManager.discoverProjectWorktrees(serverId, projectPath)
  );
  ipcMain.handle('projects:choosePath', async (_event, serverId: string, currentPath?: string) => {
    const server = await repos.servers.findById(serverId);
    if (!server) {
      return {
        canceled: false,
        error: 'Folder selection is available for local hosts only. Enter the remote path manually.',
      };
    }
    const hasDirectSshSettings = Boolean(server.sshConfigAlias || server.sshUser || server.sshPort !== 22);
    const isLocalHost = isLoopbackHost(server.host) && !hasDirectSshSettings;
    if (!isLocalHost) {
      return {
        canceled: false,
        error: 'Folder selection is available for local hosts only. Enter the remote path manually.',
      };
    }

    const result = await dialog.showOpenDialog(mainWindowRef!, {
      title: `Select project folder on ${server.name}`,
      defaultPath: currentPath?.trim() || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled
      ? { canceled: true }
      : { canceled: false, path: result.filePaths[0] };
  });

  // Agent Handlers
  ipcMain.handle('agents:list', async () => repos.agents.findAll());
  ipcMain.handle('agents:save', async (_event, agent) => repos.agents.save(agent));
  ipcMain.handle('agents:delete', async (_event, id: string) => repos.agents.delete(id));

  ipcMain.handle('shell:openConfig', async () => {
    const configPath = catManager.getCatalogPath();
    if (!existsSync(configPath)) {
      return { success: false, error: `Configuration file not found: ${configPath}` };
    }
    const error = await shell.openPath(configPath);
    return error ? { success: false, error: `Could not open configuration file: ${error}` } : { success: true };
  });
  ipcMain.handle('clipboard:writeText', async (_event, text: unknown) => {
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 1024 * 1024) {
      throw new Error('Clipboard text must be a string no larger than 1 MiB');
    }
    clipboard.writeText(text);
  });

  // CLI PATH Installer Handlers
  ipcMain.handle('app:getCliPathStatus', async (event) => {
    if (!mainWindowRef || mainWindowRef.isDestroyed() || event.sender !== mainWindowRef.webContents) {
      throw new Error('Unauthorized app:getCliPathStatus sender');
    }
    return getCliPathStatus({
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
      isPackaged: app.isPackaged,
      appImagePath: process.env.APPIMAGE,
      pathEnv: getOriginalProcessPath() ?? process.env.ORIGINAL_PATH,
    });
  });
  ipcMain.handle('app:installCliInPath', async (event) => {
    if (!mainWindowRef || mainWindowRef.isDestroyed() || event.sender !== mainWindowRef.webContents) {
      throw new Error('Unauthorized app:installCliInPath sender');
    }
    return installCliInPath({
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
      isPackaged: app.isPackaged,
      appImagePath: process.env.APPIMAGE,
      pathEnv: getOriginalProcessPath() ?? process.env.ORIGINAL_PATH,
    });
  });
  ipcMain.handle('app:getActiveProfile', async (event) => {
    if (!mainWindowRef || mainWindowRef.isDestroyed() || event.sender !== mainWindowRef.webContents) {
      throw new Error('Unauthorized app:getActiveProfile sender');
    }
    return activeProfile ?? null;
  });

  const usageService = new SubscriptionUsageService({
    getCatalog: () => catManager.getActiveCatalog(),
  });
  function assertUsageSender(event: Electron.IpcMainInvokeEvent): void {
    if (!mainWindowRef || mainWindowRef.isDestroyed() ||
        event.sender !== mainWindowRef.webContents || event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame?.url.split(/[?#]/, 1)[0] !== mainRendererUrl) {
      throw new Error('Unauthorized subscription usage request');
    }
  }
  ipcMain.handle('usage:listProviders', async (event) => {
    assertUsageSender(event);
    return usageService.listProviders();
  });
  ipcMain.handle('usage:getProvider', async (event, provider: unknown, options?: unknown) => {
    assertUsageSender(event);
    return handleUsageGetProvider(usageService, provider, options);
  });

  // Session Lifecycle & Status Supervision
  ipcMain.handle('sessions:list', async () => repos.sessions.findAll());
  ipcMain.handle('sessions:reconcile', async () => sessManager.reconcileSessions());
  ipcMain.handle('sessions:checkStatus', async (_event, sessionId: string) => supervisor.checkSession(sessionId));
  ipcMain.handle('sessions:checkAllStatuses', async () => supervisor.checkAllSessions());
  ipcMain.handle('session:getStateSnapshot', async (_event, sessionId: string) => supervisor.captureFeedbackSnapshot(sessionId));
  ipcMain.handle('session:submitStateFeedback', async (_event, report: import('@spawnea/domain').StateFeedbackReport) => supervisor.saveFeedbackReport(report));
  ipcMain.on('session:setActive', (_event, sessionId: string | null) => {
    notifications.setActiveSessionId(sessionId);
  });
  ipcMain.on('control:setUiState', (_event, state: import('@spawnea/domain').ControlUiState) => {
    controlService.setUiState(state);
  });
  ipcMain.handle('control:listFinalizationRequests', async (_event, includeResolved?: boolean) =>
    controlService.listFinalizationRequests(includeResolved)
  );
  ipcMain.handle('control:getAgentContext', async (_event, sessionId: string) =>
    controlService.getAgentContext(sessionId)
  );
  ipcMain.handle('control:getAgentContextTurn', async (_event, sessionId: string, turnId: string, mode: 'compact' | 'raw') =>
    controlService.getAgentContextTurn(sessionId, turnId, mode)
  );
  ipcMain.handle('control:resolveFinalizationRequest', async (
    _event,
    requestId: string,
    decision: 'approve' | 'reject'
  ) => controlService.resolveFinalizationRequest(requestId, decision));

  ipcMain.handle('sessions:create', async (_event, input: CreateSessionInput): Promise<Session> => {
    return sessManager.createSession(input);
  });

  ipcMain.handle('sessions:createChild', async (_event, input: CreateChildSessionInput): Promise<Session> => {
    return sessManager.createChildSession(input);
  });

  ipcMain.handle('sessions:rename', async (_event, sessionId: string, name: string): Promise<Session> => {
    return sessManager.renameSession(sessionId, name);
  });

  ipcMain.handle('sessions:adopt', async (_event, input: import('@spawnea/domain').AdoptSessionInput): Promise<Session> => {
    return sessManager.adoptSession(input);
  });

  ipcMain.handle('sessions:unadopt', async (_event, sessionId: string): Promise<boolean> => {
    return sessManager.unadoptSession(sessionId);
  });

  ipcMain.handle('sessions:attach', async (event, sessionId: string, cols?: number, rows?: number) => {
    return sessManager.attachSession(sessionId, event.sender, cols, rows);
  });

  ipcMain.handle('sessions:detach', async (_event, sessionId: string) => {
    await sessManager.detachSession(sessionId);
  });

  ipcMain.handle('sessions:stop', async (_event, sessionId: string) => {
    await sessManager.stopSession(sessionId);
  });

  ipcMain.handle('sessions:finish', async (
    _event,
    sessionId: string,
    action: import('@spawnea/domain').FinishSessionAction,
    options?: import('@spawnea/domain').FinishSessionOptions
  ) => {
    return sessManager.finishSession(sessionId, action, options);
  });

  ipcMain.handle('sessions:inspectWorktree', async (_event, sessionId: string) => {
    return sessManager.inspectManagedWorktree(sessionId);
  });

  ipcMain.handle('sessions:delete', async (_event, sessionId: string, childAction?: unknown, options?: unknown) => {
    if (
      childAction !== undefined &&
      childAction !== 'close-all' &&
      childAction !== 'leave-children' &&
      childAction !== 'close-all-preserve-mismatched'
    ) {
      throw new Error(`Unsupported parent close action: ${String(childAction)}`);
    }
    const releaseGitLocks =
      typeof options === 'object' && options !== null && (options as { releaseGitLocks?: unknown }).releaseGitLocks === true;
    return sessManager.deleteSession(sessionId, childAction, { releaseGitLocks });
  });

  ipcMain.handle('sessions:forgetLocal', async (_event, sessionId: string) => {
    return sessManager.forgetSessionLocally(sessionId);
  });

  ipcMain.handle('sessions:sendPrompt', async (event, sessionId: string, prompt: unknown) => {
    if (!mainWindowRef || mainWindowRef.isDestroyed() || event.sender !== mainWindowRef.webContents) {
      throw new Error('Unauthorized sessions:sendPrompt sender');
    }
    if (typeof prompt !== 'string') {
      throw new TypeError('Prompt must be a string');
    }
    return sessManager.sendPrompt(sessionId, prompt);
  });

  ipcMain.handle('sessions:saveLayout', async (event, sessionId: string) => {
    if (!mainWindowRef || mainWindowRef.isDestroyed() || event.sender !== mainWindowRef.webContents) {
      throw new Error('Unauthorized sessions:saveLayout sender');
    }
    return sessManager.saveSessionLayout(sessionId);
  });

  ipcMain.handle('sessions:resurrect', async (event, sessionId: string) => {
    if (!mainWindowRef || mainWindowRef.isDestroyed() || event.sender !== mainWindowRef.webContents) {
      throw new Error('Unauthorized sessions:resurrect sender');
    }
    return sessManager.resurrectSession(sessionId);
  });

  ipcMain.handle('shell:openExternalUrl', async (_event, rawUrl: string) => {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new Error('Only valid HTTP(S) URLs can be opened externally');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('Only HTTP(S) URLs can be opened externally');
    }
    await shell.openExternal(url.toString());
    return true;
  });

  // PTY Streaming Events
  ipcMain.on('pty:write', (_event, channelId: string, data: string) => {
    broker.write(channelId, data);
  });

  ipcMain.on('pty:resize', (_event, channelId: string, cols: number, rows: number) => {
    broker.resize(channelId, cols, rows);
  });

  ipcMain.on('pty:ready', (_event, channelId: string) => {
    broker.ready(channelId);
  });

  ipcMain.on('pty:ack', (_event, channelId: string, bytes: number) => {
    const validBytes =
      typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0;
    broker.ack(channelId, validBytes);
  });

  // Session Context Data Handlers (Files & Git)
  ipcMain.handle('session:getFiles', async (_event, sessionId: string, subPath?: string) => {
    return sessManager.listFiles(sessionId, subPath);
  });

  ipcMain.handle('session:listFiles', async (_event, sessionId: string, subPath?: string) => {
    return sessManager.listFiles(sessionId, subPath);
  });

  ipcMain.handle(
    'session:readFile',
    async (_event, sessionId: string, relativePath: string, maxBytes?: number) => {
      return sessManager.readFile(sessionId, relativePath, maxBytes);
    }
  );

  ipcMain.handle('session:getDiff', async (_event, sessionId: string) => {
    const res = await sessManager.getGitDiff(sessionId);
    return res.rawDiff;
  });

  ipcMain.handle('session:getGitStatus', async (_event, sessionId: string) => {
    return sessManager.getGitStatus(sessionId);
  });

  ipcMain.handle(
    'session:getGitDiff',
    async (_event, sessionId: string, options?: import('@spawnea/domain').GitDiffOptions) => {
      return sessManager.getGitDiff(sessionId, options);
    }
  );

  // Session Artifacts Handlers (Pilot 4)
  ipcMain.handle('session:getArtifacts', async (_event, sessionId: string) => {
    try {
      return await repos.artifacts.findBySessionId(sessionId);
    } catch (err) {
      logger.error('Failed to list session artifacts', err, { sessionId });
      return [];
    }
  });

  ipcMain.handle(
    'session:uploadArtifactFile',
    async (
      event,
      sessionId: string,
      localFilePath: string,
      direction?: ArtifactDirection,
      customFilename?: string
    ) => {
      try {
        logger.info('Handling session:uploadArtifactFile', { sessionId, localFilePath, direction, customFilename });
        const created = await artManager.uploadArtifactFile(sessionId, localFilePath, direction, customFilename);
        const win = BrowserWindow.fromWebContents(event.sender) || mainWindowRef;
        if (win && !win.isDestroyed()) {
          win.webContents.send('session:artifactCreated', sessionId, created);
        }
        return created;
      } catch (err) {
        logger.error('Failed to handle session:uploadArtifactFile', err, { sessionId, localFilePath });
        throw err;
      }
    }
  );

  ipcMain.handle(
    'session:uploadArtifactData',
    async (
      event,
      sessionId: string,
      buffer: Uint8Array,
      filename: string,
      mimeType: string,
      direction?: ArtifactDirection
    ) => {
      try {
        logger.info('Handling session:uploadArtifactData', {
          sessionId,
          filename,
          mimeType,
          direction,
          sizeBytes: buffer ? (buffer.byteLength || buffer.length) : 0,
        });

        let buf: Buffer;
        if (Buffer.isBuffer(buffer)) {
          buf = buffer;
        } else if (buffer instanceof Uint8Array) {
          buf = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        } else if (buffer && typeof (buffer as any) === 'object') {
          // In case structured clone passed object
          buf = Buffer.from(buffer as any);
        } else {
          buf = Buffer.from([]);
        }

        const created = await artManager.uploadArtifactBuffer(sessionId, buf, filename, mimeType, direction);
        const win = BrowserWindow.fromWebContents(event.sender) || mainWindowRef;
        if (win && !win.isDestroyed()) {
          win.webContents.send('session:artifactCreated', sessionId, created);
        }
        return created;
      } catch (err) {
        logger.error('Failed to handle session:uploadArtifactData', err, { sessionId, filename });
        throw err;
      }
    }
  );

  ipcMain.handle('session:promoteToArtifact', async (event, sessionId: string, filePath: string) => {
    try {
      logger.info('Handling session:promoteToArtifact', { sessionId, filePath });
      const created = await artManager.promoteFile(sessionId, filePath);
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindowRef;
      if (win && !win.isDestroyed()) {
        win.webContents.send('session:artifactCreated', sessionId, created);
      }
      return created;
    } catch (err) {
      logger.error('Failed to handle session:promoteToArtifact', err, { sessionId, filePath });
      throw err;
    }
  });

  ipcMain.handle(
    'session:getArtifactContent',
    async (_event, sessionId: string, artifactId: string, maxBytes?: number) => {
      try {
        return await artManager.getArtifactContent(sessionId, artifactId, maxBytes);
      } catch (err) {
        logger.error('Failed to handle session:getArtifactContent', err, { sessionId, artifactId });
        throw err;
      }
    }
  );

  ipcMain.handle('session:deleteArtifact', async (_event, sessionId: string, artifactId: string) => {
    try {
      logger.info('Handling session:deleteArtifact', { sessionId, artifactId });
      return await artManager.deleteArtifact(sessionId, artifactId);
    } catch (err) {
      logger.error('Failed to handle session:deleteArtifact', err, { sessionId, artifactId });
      throw err;
    }
  });

  ipcMain.handle('session:clearArtifacts', async (_event, sessionId: string) => {
    try {
      logger.info('Handling session:clearArtifacts', { sessionId });
      return await artManager.clearArtifacts(sessionId);
    } catch (err) {
      logger.error('Failed to handle session:clearArtifacts', err, { sessionId });
      throw err;
    }
  });

  ipcMain.handle('session:saveArtifactAs', async (event, sessionId: string, artifactId: string) => {
    try {
      const artifact = await repos.artifacts.findById(artifactId);
      if (!artifact) throw new Error(`Artifact '${artifactId}' not found`);
      const win = BrowserWindow.fromWebContents(event.sender);
      const { canceled, filePath } = await dialog.showSaveDialog(win || mainWindowRef!, {
        defaultPath: artifact.filename,
      });
      if (canceled || !filePath) return false;
      const contentRes = await artManager.getArtifactContentForExport(sessionId, artifactId);
      if (contentRes.isTruncated) {
        throw new Error(`Artifact '${artifact.filename}' exceeds the configured file limit; the complete file is unavailable for export`);
      }
      const fs = await import('node:fs/promises');
      if (contentRes.isBinary) {
        const raw = contentRes.content.includes('base64,')
          ? contentRes.content.split('base64,')[1]
          : contentRes.content;
        await fs.writeFile(filePath, Buffer.from(raw, 'base64'));
      } else {
        await fs.writeFile(filePath, contentRes.content, 'utf8');
      }
      return true;
    } catch (err) {
      logger.error('Failed to handle session:saveArtifactAs', err, { sessionId, artifactId });
      throw err;
    }
  });

  ipcMain.handle('session:openArtifactInOs', async (_event, sessionId: string, artifactId: string): Promise<ArtifactOpenResult> => {
    try {
      const target = await artManager.resolveArtifactOpenTarget(sessionId, artifactId);
      try {
        const openError = await shell.openPath(target.path);
        if (openError) throw new Error(`Unable to open artifact: ${openError}`);
      } catch (openFailure) {
        if (target.temporaryCopy) await artManager.discardTemporaryCopy(target.path);
        throw openFailure;
      }
      return { opened: true, temporaryCopy: target.temporaryCopy };
    } catch (err) {
      logger.error('Failed to handle session:openArtifactInOs', err, { sessionId, artifactId });
      throw err;
    }
  });

  ipcMain.handle('session:getLocalReferenceContext', (_event, sessionId: string) => artManager.getLocalReferenceContext(sessionId));
  ipcMain.handle('session:getLocalReferencePaths', (_event, sessionId: string, reference: string) => artManager.getLocalReferencePaths(sessionId, reference));
  ipcMain.handle('session:getLocalReferenceContent', (_event, sessionId: string, reference: string) => artManager.getLocalReferenceContent(sessionId, reference));
  ipcMain.handle('session:openLocalReference', (_event, sessionId: string, reference: string, browser: boolean) =>
    artManager.withLocalReference(sessionId, reference, async (path, mimeType, internal) => {
      if (browser === true) {
        if (!internal || mimeType !== 'text/html') throw new Error('Only workspace HTML files can be opened in the browser');
        await openWorkspaceHtml(path);
      } else {
        const error = await shell.openPath(path);
        if (error) throw new Error(`Unable to open file: ${error}`);
      }
    })
  );

  // Terminal Snippet & Text Artifact Handlers
  ipcMain.handle('terminal:openSnippetInEditor', async (_event, text: string) => {
    try {
      const snippetsDir = join(app.getPath('userData'), 'snippets');
      await mkdir(snippetsDir, { recursive: true });
      const snippetPath = join(snippetsDir, `snippet-${Date.now()}.txt`);
      await writeFile(snippetPath, text, 'utf8');
      const err = await shell.openPath(snippetPath);
      if (err) {
        logger.warn('Failed to open snippet in default editor', { error: err });
        return false;
      }
      return true;
    } catch (err) {
      logger.error('Failed to handle terminal:openSnippetInEditor', err);
      return false;
    }
  });

  ipcMain.handle(
    'session:createArtifactFromText',
    async (event, sessionId: string, filename: string, content: string) => {
      try {
        const created = await artManager.createTextArtifact(sessionId, filename, content);
        const win = BrowserWindow.fromWebContents(event.sender) || mainWindowRef;
        if (win && !win.isDestroyed()) {
          win.webContents.send('session:artifactCreated', sessionId, created);
        }
        return created;
      } catch (err) {
        logger.error('Failed to create artifact from text', err, { sessionId, filename });
        throw err;
      }
    }
  );

  ipcMain.handle('artifacts:getBlacklist', async () => {
    try {
      return await artManager.getBlacklist();
    } catch (err) {
      logger.error('Failed to get artifact blacklist', err);
      return [];
    }
  });

  ipcMain.handle('artifacts:addToBlacklist', async (_event, pattern: string) => {
    try {
      logger.info('Handling artifacts:addToBlacklist', { pattern });
      return await artManager.addToBlacklist(pattern);
    } catch (err) {
      logger.error('Failed to add to artifact blacklist', err, { pattern });
      throw err;
    }
  });

  ipcMain.handle('artifacts:removeFromBlacklist', async (_event, pattern: string) => {
    try {
      logger.info('Handling artifacts:removeFromBlacklist', { pattern });
      return await artManager.removeFromBlacklist(pattern);
    } catch (err) {
      logger.error('Failed to remove from artifact blacklist', err, { pattern });
      throw err;
    }
  });
}



/**
 * Creates and displays the application window with the configured renderer and preload script.
 */
function createWindow(): void {
  const { preloadPath, rendererPath } = resolveDesktopRuntimePaths(app.getAppPath(), existsSync);
  if (existsSync(preloadPath)) {
    logger.info('Preload script resolved at path', { path: preloadPath });
  } else {
    logger.warn('Preload script not found on disk', { path: preloadPath });
  }
  const windowTitle = activeProfile ? `Spawnea — [${activeProfile}]` : 'Spawnea';
  const mainWindow = new BrowserWindow({
    title: windowTitle,
    width: 1360,
    height: 880,
    minWidth: 1024,
    minHeight: 640,
    show: true,
    autoHideMenuBar: true,
    backgroundColor: '#0d1117',
    webPreferences: {
      preload: preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (activeProfile) {
    mainWindow.on('page-title-updated', (event) => {
      event.preventDefault();
      mainWindow.setTitle(windowTitle);
    });
  }

  // Spawnea has its own renderer UI; prevent Electron's hidden menu from reappearing on Alt.
  mainWindow.setMenu(null);


  mainWindowRef = mainWindow;
  mainWindow.once('closed', () => {
    if (mainWindowRef === mainWindow) mainWindowRef = null;
  });

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (details.url.startsWith('http://localhost') || details.url.startsWith('http://127.0.0.1')) {
      return { action: 'allow' };
    }
    if (details.url.startsWith('https://') || details.url.startsWith('http://')) {
      shell.openExternal(details.url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });



  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    logger.error('Renderer failed to load', { errorCode, errorDescription, validatedURL });
  });

  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    logger.error('Preload script failed to load', {
      preloadPath,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 2) {
      logger.warn('Renderer console message', { level, message, line, sourceId });
    }
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    logger.error('Renderer process gone', { reason: details.reason, exitCode: details.exitCode });
  });

  if (process.env['ELECTRON_RENDERER_URL']) {
    const rendererUrl = new URL(process.env['ELECTRON_RENDERER_URL']);
    rendererUrl.searchParams.set('spawneaLogFile', logFilePath);
    mainRendererUrl = rendererUrl.href.split(/[?#]/, 1)[0];
    mainWindow.loadURL(rendererUrl.toString());
  } else {
    mainRendererUrl = pathToFileURL(rendererPath).href;
    mainWindow.loadFile(rendererPath, { query: { spawneaLogFile: logFilePath } });
  }

  mainWindow.show();
  mainWindow.focus();
}


app.whenReady().then(async () => {
  try {
    const dbPath = join(app.getPath('userData'), 'spawnea.sqlite');
    logger.info('Initializing SQLite database at path', { dbPath });
    dbConnection = createDatabase({ path: dbPath, migrate: true });
    repositories = createRepositories(dbConnection.db, { logger });

    const hasExplicitUserData = Boolean(process.env.SPAWNEA_USER_DATA_DIR || smokeUserDataPath);
    const catalogPath = await initializeActiveCatalogPath(
      app.getPath('userData'),
      app.getPath('appData'),
      Boolean(activeProfile),
      hasExplicitUserData,
    );

    catalogManager = new CatalogManager({
      catalogPath,
      logger,
    });
    const catalogState = catalogManager.load();
    localDiscoveryService = new LocalDiscoveryService(catalogManager, logger.child('local-discovery'));
    if (catalogState.catalog) {
      const flat = catalogManager.getFlatLists();
      logger.info('Operational catalog loaded at startup', {
        filePath: catalogState.filePath,
        hostsCount: Object.keys(catalogState.catalog.hosts).length,
        projectsCount: flat.projects.length,
        harnessesCount: flat.agents.length,
      });

      console.log(
        `\n[Spawnea] Loaded operational config: ${catalogState.filePath}\n` +
        `           - Hosts: ${Object.keys(catalogState.catalog.hosts).length}\n` +
        `           - Projects: ${flat.projects.length}\n` +
        `           - Harnesses: ${flat.agents.length}\n`
      );

      await syncCatalogToRepositories(catalogState.catalog, repositories);
    } else {
      logger.warn('No valid operational catalog found on startup, using fallback', {
        filePath: catalogState.filePath,
        errors: catalogState.errors,
      });
      console.warn(`\n[Spawnea] Warning: operational config at ${catalogState.filePath} not found or invalid.\n`);
      await seedInitialDataIfEmpty(repositories);
    }

    // Loaded once; catalog reloads and file edits do not change the rules
    // until Spawnea restarts.
    const stateRules = initializeStateRules(app.getPath('userData'), logger.child('state-rules'));
    stateRulesStatus = stateRules.status;

    const sessionsDir = join(app.getPath('userData'), 'sessions');
    contextStore = new SessionContextStore({ storeDir: sessionsDir, logger });
    ptyBroker = new PtyBroker(logger.child('pty'));
    sessionManager = new SessionManager({
      repositories,
      catalogManager,
      contextStore,
      ptyBroker,
      logger,
      profile: activeProfile,
    });

    agentControlService = new AgentControlService({
      repositories,
      sessionManager,
      logger: logger.child('control'),
      stateDetector: stateRules.detector,
      getActiveCatalog: () => catalogManager?.getActiveCatalog() ?? null,
      notifyNavigate: (state) => {
        if (!mainWindowRef || mainWindowRef.isDestroyed()) return false;
        mainWindowRef.webContents.send('control:navigate', state);
        return true;
      },
      notifyFinalizationRequested: (request) => {
        if (!mainWindowRef || mainWindowRef.isDestroyed()) return false;
        mainWindowRef.webContents.send('control:finalizationRequested', request);
        return true;
      },
      notifyDataChanged: () => {
        if (!mainWindowRef || mainWindowRef.isDestroyed()) return false;
        mainWindowRef.webContents.send('control:dataChanged');
        return true;
      },
    });
    await agentControlService.restorePersistedHistory().catch((error: unknown) => {
      logger.error('Failed to mark active persisted turns interrupted on startup', { error });
    });

    const artifactsCacheDir = join(app.getPath('userData'), 'artifacts');
    artifactManager = new ArtifactManager({
      repositories,
      sessionManager,
      cacheDir: artifactsCacheDir,
      logger: logger.child('artifacts'),
    });
    void artifactManager.removeTemporaryCopies();
    artifactManager.removeDetectedArtifactCaches().catch((error: unknown) => {
      logger.warn('Could not clean legacy artifact cache', { error });
    });

    notificationBroker = new NotificationBroker({
      repositories,
      logger: logger.child('notifications'),
    });

    const statusCheckIntervalMs = (() => {
      const intervalMs = process.env.SPAWNEA_CHECK_INTERVAL_MS;
      if (intervalMs) {
        const ms = parseInt(intervalMs, 10);
        if (!isNaN(ms) && ms > 0) return ms;
      }
      const intervalSeconds = process.env.SPAWNEA_CHECK_INTERVAL_SECONDS
        || process.env.SPAWNEA_CHECK_INTERVAL
        || process.env.SPAWNEA_CHECK_INTERVAL_SECONDS
        || process.env.SPAWNEA_CHECK_INTERVAL;
      if (intervalSeconds) {
        const sec = parseInt(
          intervalSeconds,
          10
        );
        if (!isNaN(sec) && sec > 0) return sec * 1000;
      }
      return 10000; // 10s default
    })();

    sessionSupervisor = new SessionSupervisor({
      repositories,
      sessionManager,
      contextStore,
      ptyBroker,
      artifactManager,
      stateDetector: stateRules.detector,
      logger: logger.child('supervisor'),
      feedbackDir: join(app.getPath('userData'), 'feedback'),
      pollIntervalMs: statusCheckIntervalMs,
    });

    sessionSupervisor.setWebContentsGetter(getLiveWebContents);
    sessionManager.setWebContentsGetter(getLiveWebContents);
    sessionSupervisor.onStatusChange(async (sessionId, result) => {
      if (notificationBroker) {
        await notificationBroker.notifyStatusAlert(sessionId, result);
      }
    });

    const restoredSessions = await sessionManager.restoreSessions();
    logger.info('Restored active sessions on startup', { count: restoredSessions.length });

    registerIpcHandlers(
      repositories,
      catalogManager,
      sessionManager,
      ptyBroker,
      sessionSupervisor,
      notificationBroker,
      artifactManager,
      localDiscoveryService,
      agentControlService
    );

    // Start background supervision polling (configurable via SPAWNEA_CHECK_INTERVAL_MS / SPAWNEA_CHECK_INTERVAL_SECONDS, default 10s)
    sessionSupervisor.startPolling(statusCheckIntervalMs);
    // Start background parallel host health monitoring (default 30s)
    sessionManager.startHostHealthMonitoring();

    if (process.env.SPAWNEA_SMOKE_TEST === '1' || process.argv.includes('--smoke-test')) {
      console.log('[Spawnea Smoke Test] Bootstrap and service initialization verified successfully.');
      logger.info('Smoke test completed successfully, exiting process');
      setTimeout(async () => {
        await shutdownApplication();
        if (smokeUserDataPath) {
          await rmAsync(smokeUserDataPath, { recursive: true, force: true });
        }
        app.exit(0);
      }, 200);
      return;
    }

    createWindow();
    if (isControlEnabled()) {
      controlGateway = new ControlGateway({
        control: agentControlService,
        logger: logger.child('control'),
        profile: activeProfile,
      });
      await controlGateway.start();
    } else {
      logger.info('Spawnea control gateway is disabled by SPAWNEA_CONTROL_ENABLED');
    }

    const activeCatalog = catalogManager.getActiveCatalog();
    if (activeCatalog?.api?.enabled) {
      mobileApiServer = new MobileApiServer({
        control: agentControlService,
        sessionManager,
        repositories,
        logger: logger.child('mobile-api'),
        config: activeCatalog.api,
        profile: activeProfile,
      });
      await mobileApiServer.start().catch((err) => {
        logger.error('Failed to start Mobile API server', { error: err });
      });
    }
  } catch (error) {
    console.error('[Spawnea Bootstrap Error]:', error);
    logger.error('Failed to initialize main process application services', { error });
    if (process.env.SPAWNEA_SMOKE_TEST === '1' || process.argv.includes('--smoke-test')) {
      await shutdownApplication();
      if (smokeUserDataPath) {
        await rmAsync(smokeUserDataPath, { recursive: true, force: true });
      }
      process.exit(1);
    }
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', async () => {
  await shutdownApplication();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
