# Spawnea Architecture Specification

## 1. Executive Summary & Architectural Vision

Spawnea is a local-first desktop IDE designed to operate AI coding agents across multiple local and remote machines.

The product treats **persistent `tmux` sessions** as the execution surface, while the **active session** serves as the master context driver for the entire application—simultaneously synchronizing the terminal PTY, worktree files, Git diff inspection, session artifacts, and attention state.

### Core Architectural Axioms
1. **tmux as the Execution Core (Crash-proof & Zero Lock-in):** Long-running agents live inside native `tmux` sessions on standard Linux/SSH machines. Closing, updating, or crashing Spawnea does not kill running agents.
2. **Zero Required Remote Installation:** Spawnea operates on remote hosts without installing Spawnea software, background daemons, packages, plugins, hooks, or global configuration modifications (`~/.codex/`, `~/.claude/`, `~/.config/opencode/`, shell rc files, `/etc/`). For an already reachable SSH host, Spawnea-managed sessions require only `tmux` on the target; the configured agent command and its dependencies remain user-managed. Spawnea uses standard SSH, tmux, ps, POSIX utilities, and non-invasive inspections such as `tmux capture-pane`. No resident Spawnea process runs on the remote host.
3. **Zero Stored Credentials (Strict Security):** Spawnea **never** stores SSH private keys, server passwords, or secrets. All authentication delegates to `~/.ssh/config`, configured `IdentityAgent` or `SSH_AUTH_SOCK` sockets (SSH Agent / 1Password / GPG), and OS-level authentication. SSH server identity is verified strictly against the user's `~/.ssh/known_hosts`; unknown or changed keys fail the connection.
4. **Strict Process & Layer Isolation:** The Electron renderer is pure presentation (React UI). All filesystem, SSH, SQLite, PTY, and child process logic lives exclusively in the Electron Main process behind typed IPC boundaries.
5. **Multi-Agent TDD Baseline:** Because the codebase is developed by AI coding agents, all domain logic, state machines, database models, and adapter contracts are covered by automated unit/contract tests to prevent regressions.

Per-session launch choices pass through the CLI and control API to
`SessionManager`. The launch registry translates optional model and effort
overrides into harness-native arguments. Each omitted option preserves the
profile's behavior. Root model capability follows the executable, including
when a catalog profile has a custom ID. Children also retain the existing
harness aliases for configured wrappers.

SQLite and session context files retain only the explicit requests as
`requestedModel` and `requestedEffort`. Legacy records can omit either field.
The detailed control status separately observes the current foreground
harness pane on a local host. A pane-local tmux option records the launch
identity and pane process at launch, so status can reject a replacement pane
and use the same harness adapter as creation. The observation reads live UI
chrome without sending input or using scrollback, and it is never saved for
replay.

---

## 2. System Component Diagram

```mermaid
graph TD
    subgraph UI ["Electron Renderer Process (React 19 + TypeScript + Tailwind)"]
        Nav[Sidebar & Navigation Rail]
        SessionContext[Active Session Context State]
        XTermPanel[@xterm/xterm Terminal View]
        FilePanel[Dired-Style File Tree]
        DiffPanel[Git Diff Viewer]
        ArtifactPanel[Artifact & Image Inspector]
        AttentionBadge[Attention State Badge]
    end

    subgraph Bridge ["Context-Isolated Preload Layer"]
        IPCBridge["window.spawneaApi (Typed IPC)"]
    end

    subgraph Main ["Electron Main Process (Node.js Core)"]
        subgraph CoreManagers ["Application Core"]
            SM[SessionManager]
            SD[StateDetector & Attention Engine]
            AM[ArtifactManager]
        end

        subgraph Adapters ["Interface Adapters"]
            HA[HostAdapter: LocalHost / SSHHost]
            WM[WorkspaceManager: GitWorktree]
            PTY[PTY Stream Broker & FlowControl]
        end

        subgraph Storage ["Local Persistence"]
            DB[(SQLite / better-sqlite3 + Drizzle)]
        end
    end

    subgraph TargetHost ["Target Execution Environment (Local or Remote Linux via SSH)"]
        SSHServer[OpenSSH Server]
        TMUX[Persistent tmux Sessions / Windows]
        WORKTREE[Git Worktrees / Repositories]
        AGENTS[AI Agents: Claude Code, Codex, Hermes, Shell]
    end

    UI --> SessionContext
    SessionContext --> XTermPanel
    SessionContext --> FilePanel
    SessionContext --> DiffPanel
    SessionContext --> ArtifactPanel
    SessionContext --> AttentionBadge

    UI <==>|Typed IPC Messages| IPCBridge
    IPCBridge <==>|IPC Main Handlers| SM
    IPCBridge <==>|Binary PTY Streams| PTY

    SM --> DB
    SM --> HA
    SM --> WM
    SM --> SD
    SM --> AM

    HA <==>|SSH2 / SFTP| SSHServer
    PTY <==>|SSH Channel / PTY| TMUX
    WM <==>|CLI Execution| WORKTREE
    TMUX --> AGENTS
```

---

## 3. Monorepo Package Boundaries (`pnpm workspaces`)

The codebase is organized into isolated, single-responsibility packages:

```text
spawnea/
├── apps/
│   └── desktop/                 # Electron application (Main process, Preload script, React Renderer)
│       ├── src/
│       │   ├── main/            # Electron lifecycle, IPC registration, service bootstrap
│       │   ├── preload/         # Typed contextBridge exposure
│       │   └── renderer/        # React 19 UI (Tabs, XTerm, FileTree, DiffView, Artifacts)
│
├── packages/
│   ├── domain/                  # Pure types, Zod schemas, constants (Zero external framework deps)
│   ├── db/                      # SQLite database connection, Drizzle schema, migrations, repositories
│   ├── hosts/                   # HostAdapter interface + LocalHost & SSHHost implementations (ssh2)
│   └── state/                   # Attention state detector and harness output parsers
│
├── docs/                        # Architecture specs, build strategy, backlog, task files
└── tooling/                     # Shared TypeScript configuration
```

### Module Dependency Hierarchy (Strict Unidirectional Flow)
* `apps/desktop` $\longrightarrow$ `packages/db`, `packages/hosts`, `packages/state`, `packages/domain`
* `packages/db`, `packages/hosts`, `packages/state` $\longrightarrow$ `packages/domain`
* `packages/domain` $\longrightarrow$ **No dependencies** (Pure TypeScript + Zod)

---

## 4. Domain Model & Entities

All domain models are defined in `packages/domain` with corresponding Zod validation schemas.

```mermaid
erDiagram
    SERVER ||--o{ PROJECT : contains
    SERVER ||--o{ SESSION : executes
    PROJECT ||--o{ SESSION : contains
    AGENT ||--o{ SESSION : launches
    SESSION ||--o{ SESSION : contains
    SESSION ||--o{ ARTIFACT : owns

    SERVER {
        string id PK
        string name
        string host
        string ssh_user
        int ssh_port
        string ssh_config_alias
        boolean enabled
        datetime created_at
    }

    PROJECT {
        string id PK
        string server_id FK
        string name
        string root_path
        string repo_url
        datetime created_at
    }

    AGENT {
        string id PK
        string name
        string harness
        string command
        string args_template
        json env_vars
        datetime created_at
    }

    SESSION {
        string id PK
        string name
        string parent_session_id FK
        string child_alias
        string server_id FK
        string project_id FK
        string agent_id FK
        string task
        string worktree_path
        string branch
        string base_branch
        string base_commit
        boolean managed_worktree
        string tmux_session_name
        string tmux_window_name
        string status
        datetime created_at
        datetime last_activity_at
    }

    ARTIFACT {
        string id PK
        string session_id FK
        string direction
        string remote_path
        string cached_local_path
        string filename
        string mime_type
        int size_bytes
        datetime created_at
    }
```

### Domain Types (`packages/domain/src/index.ts`)

```typescript
export type SessionStatus =
  | 'starting'
  | 'working'
  | 'needs_input'
  | 'idle'
  | 'done'
  | 'error'
  | 'disconnected';

export type ArtifactDirection = 'input' | 'output';

export interface Server {
  id: string;
  name: string;
  host: string;
  sshUser?: string;
  sshPort: number;
  sshConfigAlias?: string;
  enabled: boolean;
  createdAt: Date;
}

export interface Project {
  id: string;
  serverId: string;
  name: string;
  rootPath: string;
  repoUrl?: string;
  createdAt: Date;
}

export interface Agent {
  id: string;
  name: string;
  harness: string; // e.g. 'claude', 'codex', 'hermes', 'opencode', 'shell'
  command: string; // e.g. 'claude', 'hermes'
  argsTemplate?: string[]; // e.g. ['agent', 'example-agent-profile']
  envVars?: Record<string, string>;
  createdAt: Date;
}

export interface Session {
  id: string;
  name: string;
  parentSessionId?: string;
  childAlias?: string;
  serverId: string;
  projectId: string;
  agentId: string;
  task: string;
  worktreePath: string;
  branch: string;
  baseBranch?: string;
  baseCommit?: string;
  managedWorktree?: boolean;
  tmuxSessionName: string;
  tmuxWindowName?: string;
  status: SessionStatus;
  createdAt: Date;
  lastActivityAt: Date;
}

export interface Artifact {
  id: string;
  sessionId: string;
  direction: ArtifactDirection;
  /** Real path on the session host. Detected artifacts point at the original file. */
  remotePath: string;
  /** Only set for uploaded or pasted inputs; detected artifacts never have a cached copy. */
  cachedLocalPath?: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: Date;
}
```

### Artifact pointers and external files

Artifacts detected from terminal output or promoted from the workspace are
**pointers** to the original file on the session host (host, real path, name,
type, size). Spawnea copies no content at detection time and writes no artifact
cache for them; previews read the original on demand and show its current state.
A file that is deleted or no longer readable makes its preview fail as
unavailable; there is no snapshot. Upload and paste inputs are unchanged and
keep their cached copy. Cache files written by earlier versions for detected
artifacts are removed at startup, while the existing records keep working.

Detection scans a separate capture of the last 250 terminal lines; status
detection keeps its own unchanged 50-line capture. The host `$HOME` is queried once per host, and paths that are already registered are skipped before any `realpath` call. The host `realpath` of every candidate decides how it is treated, so a
symlink is judged by its real target:

* Inside the project: any type already accepted is kept, and files tracked by Git
  stay ignored.
* Outside the project: only absolute paths and `~/` (resolved with the session
  host's real `$HOME`) are considered; relative `../` paths are rejected. Accepted
  types are png, jpg/jpeg, gif, webp, pdf, md, txt, yaml/yml, json, toml, csv, ini,
  and conf. Content is validated (image/PDF signature, or non-binary UTF-8 text);
  external SVG is not accepted. The existing exclusion list applies; no new
  credential list exists. Missing, unreadable, or unsupported files never become
  previews, and no permissions are escalated.

"Open in default app" opens the original file for local hosts. For remote hosts it
downloads a temporary copy at that moment and tells the user it is a copy. The copy lives in a Spawnea-owned directory at a stable path per artifact (overwritten on each open), is deleted if the download or the open fails, and any leftovers are removed at startup.

The pointer model goes through the common host interface, but only local hosts are
validated. SSH hosts are not validated for this behavior yet.

### Context-aware reference actions

Terminal references are recognized lexically from public xterm buffer cells, including wrapped rows and wide characters. Recognition is bounded to 64 rows per logical line; oversized wrapped lines are not recognized. A pointer-free overlay keeps references underlined without modifying PTY output or selection; the link provider supplies the hover cursor. Highlight updates are coalesced per animation frame, scan each visible logical line once, and preserve unchanged overlay nodes. Highlighting and menu display do not read target content or download files. The clicked reference wins over an unrelated selection or clipboard; a selection under the click must contain exactly one reference. Paths with spaces require quotes or a complete selection. Ambiguous selections retain text actions only, including the explicitly named snippet action.

HTTP(S) references offer copying and explicit browser opening on local and remote sessions through the existing protocol-validated handler. Local terminal and Artifacts menus additionally resolve full and workspace-relative paths, preview the original through the inert artifact viewer, or explicitly open the original with the system default app. Previewing an explicit reference creates no artifact record or cache. Tracked files are eligible without changing automatic detection. `~/` uses the session host's home. External relative paths can be copied (including `../`) but not opened. Opening revalidates existence, readability, size, exclusions, real paths and the existing external type/content policy. Symlinks are resolved and their actual destinations must satisfy that policy. Workspace HTML has an explicit browser action; on Linux it queries the configured browser with `xdg-settings` and launches that desktop application with `gtk-launch`, independently of HTML file associations. Missing facilities or unsupported platforms produce an explicit error rather than falling back to a file-type handler. External HTML remains excluded and previews never execute HTML. New file actions are local-only; remote artifact downloads and temporary-copy notices are unchanged.

### Session dashboard

The sidebar's explicit Dashboard action expands current work into an in-app Host → Project → Root → Children hierarchy. Current work means all session records currently held by the renderer, including done and disconnected records until removed. Children remain beneath their real parent even across host/project boundaries; cross-host/project child rows explicitly label their own host and project, and missing parents/catalog entries have visible fallbacks. Keyboard-accessible group disclosure controls and session buttons support complete keyboard navigation. The dashboard shares App session state and the sidebar's ancestry and attention helpers; it adds no host/tmux polling. Attention means `needs_input` or `error`; filtering retains ancestors of matches. Summary and distribution always count all current records once, independently of tree filters.

Return preserves the mounted workspace, active tab and sidebar preferences; selecting a dashboard row opens that exact session's existing terminal. The Harness/Project/Host doughnut is a current all-session snapshot using each child's own identifiers. The activity chart persists aggregate observations through typed IPC and supports bounded history navigation, as described in [Dashboard activity history](#dashboard-activity-history). It does not add host polling or monitoring while the application is closed.

### Markdown document previews

Workspace-file and artifact previews share a read-only React Markdown renderer
with GitHub-flavored tables, task lists, nested lists, and fenced code. Reading
styles use 16px body text and a bounded line length, with horizontally scrollable
tables and code blocks. Raw views and copying preserve the original source.
Raw HTML is displayed as text, images are represented by their descriptions,
and link destinations are shown as text without navigation. Previewing a document
therefore does not fetch embedded media or execute document HTML.

### Named profile storage

Named desktop profiles use trimmed, lowercase identities so case variants select
the same user-data directory, control runtime paths, and session prefix. Windows
reserved device names are rejected on Windows. Existing directories are not
automatically migrated. Profiles select separate user-data directories, control
runtime paths, and tmux session name prefixes. Harness environments inherit the profile selector.
A missing profile-specific catalog is initialized once from the default catalog
using a private copy published atomically without overwriting an existing catalog.
Each profile owns subsequent catalog writes. An explicit user-data directory
disables default-catalog copying; without a default catalog, normal catalog
creation uses the profile path. Database and session context remain profile-specific.

### Child worktree bases

Child `new-worktree` creation fetches the destination project's selected origin
branch with a 60-second timeout, then creates the managed worktree from the exact
resolved SHA recorded as `baseCommit`. An explicit base overrides configuration;
missing bases and fetch failures abort before child creation without local fallback.
Only GitService removes the optional leading `origin/`. Root and shared-directory
creation keep their existing behavior; an explicit child base requires new-worktree.
Inspection and close allow remote-only bases without mutating local base branches.
Integration retains its local-base and matching-parent-branch requirements.

### Local control boundary

The local control gateway remains a main-process adapter, not a renderer or host concern. It is enabled by default on Unix-like systems and can be disabled explicitly for diagnostics or environments that do not want a local control socket; Windows remains disabled until named-pipe transport is implemented. The `spawnea` CLI authenticates to an owner-only Unix-domain socket and sends named operations that the gateway validates and delegates to `SessionApplicationService` (exported from the existing control-service module). Overlapping renderer file, Git, and artifact reads use the same boundary. Read DTOs are deliberately narrower than persisted host records and omit connection targets and credentials.

`SessionApplicationService` also retains a bounded, in-memory record of scoped control calls for the read-only Agent Context tab. Requests and responses are recursively bounded and secret-shaped fields are redacted. This context is deliberately lost on restart; the UI reports that loss instead of reconstructing a transcript.

Root and child prompt orchestration is tracked as bounded turns in Main. Connections scoped to a root through its injected `SPAWNEA_SESSION_ID` are child-only for prompt delivery, because allowing them to write into their own tmux pane would create reentrant terminal input. Known interactive editors receive bracketed paste followed by a separate delayed Enter through PTY or tmux; callers never need a second submission key. Prompt delivery captures an initial non-mutating tmux cursor, and `spawnea_get_turn` returns incremental output with an opaque replacement cursor, version, page-continuation `truncated` (false at EOF), additive `retainedTruncated`, `cursorStatus`, `cursorExpired`, `archived`, and `interrupted` metadata. A live turn completes only on positive evidence: a response delimiter, an `idle` state rule (including completion markers), process exit, or a stable screen, which is the fallback `idle` on a turn with output whose evaluated window stayed identical for at least 30 seconds of elapsed time. A fallback `idle` alone leaves the turn `unknown`. Completed turns stop capturing later terminal activity. Bounded long polling wakes on output or state changes. Turn state (`256 KiB` output, `200` turns per session, `1,000` turns globally, `7`-day retention within a `32 MiB` aggregate serialized payload budget) and bounded request metadata (`50` entries per session storing verbatim accepted `clientRequestId` values, SHA-256 fingerprint hashes, and delivery status) are persisted locally in SQLite without continuously recording PTY streams; on restart, previously active turns (`working`, `needs_input`, `unknown`) are marked `interrupted` and archived for read-only inspection (preserving their prior `changedAt` retention timestamp rather than extending the 7-day TTL, with owning-session scope checks enforced before retrieval), never auto-completed or auto-resumed, while in-memory replay caches remain volatile.

When a connection carries a `SPAWNEA_SESSION_ID`, the gateway performs bounded rechecks within the authentication timeout and requires that identity to resolve to an enabled, active local root (or a child session acting on itself) before exposing scoped operations. An empty identity is rejected immediately during authentication. Spawnea persists a root session's identity before launching its harness; if tmux startup fails, session and context persistence are rolled back.

Destructive operations use an explicit finalization mode. Integration and scoped discard require trusted renderer approval. A preserving close may carry `confirmation: "llm-validated"`; Main delegates to `SessionManager.finishSession` with its existing lifecycle guards. Same-project children have a separate close operation that preserves shared files. Integration preflight uses Git merge-tree to report conflicts before stopping a child or merging its branch. Some scoped operations (finalization, child file/Git/artifact inspection, rename, activate) exist on the socket without CLI subcommands. The contract and threat model are documented in [`control-api.md`](control-api.md).

### Private mobile HTTP adapter

Spawnea provides an optional, disabled-by-default HTTP API adapter in Electron Main for mobile client supervision (e.g. Spawnea Mobile). The adapter is a thin layer directly over the existing `AgentControlService` and `SessionManager`, avoiding parallel implementations.

- **Strict loopback binding:** The server binds strictly to `127.0.0.1` on a configurable port (defaulting to 5757). It cannot be configured to listen on external or wildcard interfaces. Network exposure to mobile clients must be routed through Tailscale Serve outside Spawnea; Tailscale Funnel is strictly unsupported.
- **Argon2id authentication:** Clients authenticate with `Authorization: Bearer <key>`. The desktop stores only an Argon2id hash generated by `spawnea hash-key`. Authentication verification is timing-safe, and 401 responses never echo or log the key. Missing or invalid authentication configuration prevents the listener from opening.
- **Polling only:** Mobile clients query sessions, output, and history via polling. No WebSockets or background push daemons are introduced.
- **Retained pull requests:** Mobile session detail adds canonical pull request URLs from a read-only view of the authorized session's retained references. The HTTP adapter shares link normalization with Desktop and returns the existing origin issue separately. If the retained links cannot be read, the original session fields remain available and the pull request field is omitted. See [Mobile API](mobile-api.md#2-session-detail).
- **Operations & delivery rules:** Exposes list sessions, session detail, current terminal output, conversation history (last 20 exchanges via `SessionHistoryService`), and prompt submission. Prompts accept any active root or child session with the same rules as the CLI. Delivery uses `clientRequestId` for idempotency; if submission is uncertain, the adapter returns `unknown` and never resends.
- **Bounded snapshot recovery across restarts:** Live terminal output and screen-parsed history remain authoritative when the session is active, while Spawnea replaces a bounded per-session SQLite screen snapshot (`64 KiB` output / `50` trailing parsed items drained across bounded screen pages, `7`-day TTL measured from `capturedAt`—the last successful observation—within the `32 MiB` aggregate payload budget; `updatedAt`/`version` stay unchanged for identical text and failed/empty captures never overwrite or refresh `capturedAt`). Similarly, failed terminal captures during active turn polling leave retained in-memory and persisted turn output untouched rather than overwriting it with empty text, while still applying authoritative terminal session statuses (`done`, `error`, `disconnected`) when already observed on the session. After an application restart or capture failure, legacy `/output` and `/history` fields (`available: false`, `status: 'unavailable'`, `output: null`, `items: []`) never masquerade as fresh live content, while additive `lastOutput` / `storedItems` and explicit freshness/cursor metadata (`freshness`, `stale`, `stored`, `updatedAt`, `capturedAt`, `version`, `cursorStatus`, `cursorExpired`) expose retained historical state. Terminal snapshots are stored locally without redaction guarantees and can contain sensitive user data.
- **Bounds & rate limits:** Requests are bounded to 128 KiB with dual-tier rate limiting (default 300 authenticated requests per minute, 10 failed authentication attempts per minute).

---

## 5. Adapter Interfaces (`packages/*`)

### 5.1 Host Abstraction (`packages/hosts`)
The `HostAdapter` interface hides whether operations run on the local machine or a remote machine over SSH.

```typescript
export interface FileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  isFile: boolean;
  size: number;
  modifiedAt: Date;
}

export interface FileStat {
  size: number;
  isDirectory: boolean;
  isFile: boolean;
  modifiedAt: Date;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface PtyStream {
  id: string;
  onData(callback: (data: string) => void): () => void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

export interface HostAdapter {
  readonly serverId: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  execute(command: string, options?: { cwd?: string; env?: Record<string, string> }): Promise<ExecResult>;
  openPty(command: string, options: { cols: number; rows: number; cwd?: string; env?: Record<string, string> }): Promise<PtyStream>;
  upload(localPath: string, remotePath: string): Promise<void>;
  download(remotePath: string, localPath: string): Promise<void>;
  list(dirPath: string): Promise<FileEntry[]>;
  read(filePath: string): Promise<Buffer>;
  stat(filePath: string): Promise<FileStat>;
}
```

### 5.2 Git and tmux services
Git worktree operations and tmux lifecycle operations are implemented by services in `packages/hosts`; session orchestration lives in the Electron Main process.

The current implementation exposes these operations through `GitService`, `TmuxManager`, and `SessionManager`; there is no standalone `WorkspaceManager` package in the repository.

### 5.3 Attention State Detector (`packages/state`)

The `StateDetector` evaluates multi-source observable signals to infer normalized session attention state without requiring permanent remote software installation.

```text
SessionSignals
├── runtime / tmux state (session exists, pane dead/alive, foreground command, host reachable)
├── foreground process (agent process alive, shell process active, pid)
├── PTY activity (lastOutputAt, lastInputAt, recentOutputBytes)
├── terminal output snapshot (tmux capture-pane tail: prompt detection, generic/harness patterns)
├── process exit result (exit code, pane_dead)
└── no remote harness hook or event process required

SessionSignals ──► StateDetector ──► SessionStatusResult (status, confidence, source, detectedPrompt)
```

```typescript
export type StatusSource =
  | 'tmux'
  | 'process'
  | 'pty_activity'
  | 'terminal_prompt'
  | 'process_exit';

export interface SessionSignals {
  sessionId: string;
  hostReachable: boolean;
  tmuxSessionExists: boolean;
  paneExists: boolean;
  paneDead: boolean;
  paneCurrentCommand?: string;
  panePid?: number;
  isPtyAttached: boolean;
  lastOutputAt?: Date;
  lastInputAt?: Date;
  recentOutputBytes?: number;
  tailLines?: string[];
  matchedPrompt?: string;
  detectedPromptKind?: 'confirmation' | 'choice' | 'text_input' | 'shell_prompt' | 'none';
  exitCode?: number;
}

export interface SessionStatusResult {
  status: SessionStatus;
  confidence: number; // 0.0 to 1.0
  source: StatusSource;
  detectedPrompt?: string;
  reason: string;
  updatedAt: Date;
}

export interface StateDetector {
  detectStatus(signals: SessionSignals): SessionStatusResult;
}
```

The domain retains event-related source values for adapter and fixture compatibility, but the current desktop supervisor supplies no harness events. The runtime path is tmux/process inspection, PTY activity, and parsed terminal output.

```typescript
// Added to SessionStatusResult by the rule engine.
interface StateRuleReference { file: 'factory' | 'user'; harness: string; position: number }
// matchedRule?: StateRuleReference  -- the rule that decided the status
// fallback?: boolean                -- no rule matched; the activity fallback decided
// windowFingerprint?: string        -- digest of the evaluated window, never its text
```

#### Decision order and configurable rules

Each harness's patterns live in an ordered YAML rule list (see
[State Rules](state-rules.md)). Spawnea bundles factory rules and combines them
with an optional `<userData>/state-rules.yaml`: per harness, user rules are
evaluated before factory rules, and a harness only the user defines is added. An
invalid user file is ignored completely; the factory rules apply, the renderer
shows a banner with the file, harness, and rule position, and the error is
logged. Main loads, validates, and compiles the rules once at startup and shares
one `StateDetector` (and so one rule set) between the session supervisor and the
control service. There is no reloading, polling, or file watching; changes apply
after a restart, and catalog reloads do not affect rules.

```text
1. connection and process: disconnected, done, error by exit code (no patterns)
        ↓
2. harness preparation step (TypeScript, context-dependent line trimming)
   → evaluated window: last 10 non-blank lines
   → ordered rules for the harness; the first matching rule wins
        ↓
3. fallback: PTY output within ~3 s, or a foreground command other than the
   harness or a shell → working; otherwise idle
```

A live harness process is no longer evidence of work. Rules carry no
confidence: rule matches report 0.9, the activity fallback 0.75 (PTY) or 0.65
(foreground command), and the quiet fallback 0.5. The window size is a starting
value under review with real captures.

#### PTY activity and attach redraws

Attaching a PTY to tmux, and resizing it, makes tmux repaint the whole screen even when the agent is idle. `PtyBroker` therefore forwards that output to the terminal but, inside a short window after registration and after each resize (2 seconds by default), does not count a brief output burst in `lastOutputAt` or `recentOutputBytes`. Typed input on the channel (text, Enter, Ctrl-C, or anything left after removing escape sequences) closes the window, so a response to it counts; the terminal's automatic replies to tmux queries (device attributes, version, mode, color, cursor-position and focus reports) do not. Output that keeps arriving for 400 ms (chunks less than 250 ms apart) counts as agent work, and resizes in quick succession cannot extend the window beyond 3 seconds from the first trigger. Only counted output feeds the `pty_activity` signal, so opening or resizing a terminal no longer reports an idle session as `working`. Polling intervals are unchanged.

Known limit: slow output inside that window (chunks more than 250 ms apart during the first 2 seconds after an attach or resize) is still discarded as a repaint. The terminal-tail detectors still apply to it, and the output counts again once the window ends.

#### Status refresh signal

`SessionSupervisor` sends `session:checkStateChanged(sessionId, checking)` when a status inspection starts and ends. The renderer shows a neutral rotating border around the status icon only when an inspection lasts more than about 300 ms, and keeps it for at least about 600 ms. The icon itself changes only on `session:statusChanged`.

---

## 6. Sequence: First Vertical Slice Execution & Reconnection

This sequence diagram illustrates the lifecycle of creating a session, attaching the terminal, closing the desktop app, reopening it, and reconnecting to the running agent.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant UI as React Renderer
    participant IPC as Preload / IPC Bridge
    participant SM as SessionManager (Main)
    participant HA as SSHHost Adapter
    participant TMUX as Remote tmux
    participant AGENT as Agent (e.g. Claude Code)

    %% Session Creation
    User->>UI: Click "New Session" (Server + Project + Agent + Task)
    UI->>IPC: invoke('session:create', payload)
    IPC->>SM: createSession(payload)
    SM->>HA: connect(Server)
    SM->>HA: execute("tmux new-session -d -s <session> -c <path>")
    HA->>TMUX: Create persistent tmux session
    TMUX-->>HA: Workspace ready at /path/to/project
    SM->>HA: openPty("tmux attach-session -t <session>")
    HA->>TMUX: Attach PTY channel to tmux session
    SM->>TMUX: Send agent launch command (e.g., "claude")
    TMUX->>AGENT: Agent process begins running
    SM-->>IPC: Session entity + PTY channel ID
    IPC-->>UI: Session active
    UI->>UI: Bind @xterm/xterm to PTY channel

    %% Interactive Terminal Flow
    User->>UI: Type command / keyboard input
    UI->>IPC: send('pty:write', { channelId, data })
    IPC->>HA: ptyStream.write(data)
    HA->>TMUX: stdin bytes
    AGENT->>TMUX: stdout bytes
    TMUX->>HA: PTY output stream
    HA->>IPC: send('pty:data', { channelId, data })
    IPC->>UI: xterm.write(data)

    %% App Restart / Reconnect Flow
    Note over User, UI: User closes Spawnea desktop app
    UI->>SM: App terminating
    SM->>HA: Detach PTY & close SSH connection
    Note over TMUX, AGENT: tmux session & Agent keep running on server!

    Note over User, UI: User launches Spawnea again
    User->>UI: Opens Spawnea
    UI->>IPC: invoke('session:list')
    IPC->>SM: listSessions()
    SM-->>UI: List of saved sessions (Status: Disconnected)
    User->>UI: Clicks previous Session
    UI->>IPC: invoke('session:attach', { sessionId })
    IPC->>SM: attachSession(sessionId)
    SM->>HA: connect(Server)
    SM->>HA: openPty("tmux attach-session -t task-123")
    HA->>TMUX: Attach to existing running tmux session
    TMUX-->>HA: Live buffer & running agent prompt
    SM-->>UI: PTY channel re-established
    UI->>UI: Terminal stream resumes seamlessly!
```

---

### Session removal safety

When 1Password credential resolution or SSH authentication fails, automatic
terminal and host reconnection stop. A manual reconnect clears only the
selected host's in-process credential failure gate and makes one new attempt.
Explicit session creation also retries the selected project's credentials.
Project-path reads used by Files and Git remain recoverable on a later read.
"Forget locally" removes metadata and context without contacting the host, but
refuses sessions with children or a shared worktree. Remote tmux processes and
worktrees may remain. Normal Delete requires verified remote termination.

`SessionManager` uses a shared host/path ownership check for managed-worktree
finalization and deletion. Close and integration refuse to mutate a workspace
referenced by another session, including an unmanaged same-project child.
Deletion with surviving children preserves that directory and transfers managed
ownership. Independent-worktree children are promoted without stopping them.
When a managed worktree directory is already absent on host disk, `finishSession` with
action `close` safely finalizes the session, cleans up any stale Git registration
(preserving locked worktrees), and deletes session records without failing on missing
files; stashing changes is rejected as unfeasible without directory contents.
When a managed worktree branch differs from the recorded branch, destructive cleanup
and integration remain strictly blocked by identity guards. Closing an affected session
requires explicit user confirmation (`preserveWorktree: true` or parent
`close-all-preserve-mismatched`), which stops runtime processes and deletes session
records while preserving the worktree directory, both recorded and actual branches, and
all tracked, untracked, and ignored files.
Implicit parent cleanup of an ordinary child rechecks Git cleanliness after verified runtime termination and aborts if changes appeared or status cannot be read.

A per-session removal guard prevents overlapping removal, unadoption, and new child creation.
Stash, discard and worktree removal also require a conclusive lock-free inspection of the target Git administrative directory, including retained registrations for missing directories. Spawnea never removes locks on its own or classifies them as stale; an operator-confirmed UI close may back up and release the linked worktree's lock files after the runtime stops. Clean close skips reset/clean only after a fresh status including ignored files; dirty close retains its explicit policy. Runtime `done` is not finalization success: cleanup errors retain the session for retry, and only completed resource and record cleanup reports removal. See [Git locks and incomplete finalization](control-api.md#git-locks-and-incomplete-finalization).
Child creation holds its counter until startup succeeds or rollback finishes;
removal waits on a per-parent completion signal before inspecting workspace users.
The wait fails after 30 seconds or is cancelled on shutdown. No cleanup begins on
that failure, and the guard remains until all active creations complete or roll
back. Other failure paths release the guard and every acquired path lease.
Verified tmux termination is required before destructive Git operations;
command/connection errors cannot be
treated as evidence that a process is absent. Partial-finalization retries repeat
ownership and termination checks and skip only persisted completed cleanup steps.

## 7. SQLite Schema & Migration Architecture

Spawnea uses `better-sqlite3` and `drizzle-orm` in the Electron Main process. Migrations run automatically on application startup.

### Strict Security Rule: Zero Credential Storage
* The database stores **only connection descriptors** (`host`, `ssh_user`, `ssh_port`, `ssh_config_alias`).
* **Passwords, private SSH keys, and tokens are strictly excluded from the schema.**
* Authentication uses OpenSSH agent forwarding or existing system keys via OpenSSH config.

```sql
-- Schema Definition (packages/db/src/schema.ts)

CREATE TABLE IF NOT EXISTS servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    ssh_user TEXT,
    ssh_port INTEGER NOT NULL DEFAULT 22,
    ssh_config_alias TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    root_path TEXT NOT NULL,
    repo_url TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    harness TEXT NOT NULL,
    command TEXT NOT NULL,
    args_template TEXT, -- JSON Array
    env_vars TEXT,       -- JSON Object
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE RESTRICT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
    task TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    tmux_session_name TEXT NOT NULL,
    tmux_window_name TEXT,
    status TEXT NOT NULL DEFAULT 'disconnected',
    created_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    direction TEXT NOT NULL, -- 'input' | 'output'
    remote_path TEXT NOT NULL,
    cached_local_path TEXT,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_server_id ON sessions(server_id);
CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_session_id ON artifacts(session_id);
```

---

## 8. IPC Contracts (Main $\longleftrightarrow$ Renderer)

Communication between the React UI and the Main process passes through a strongly typed interface exposed via `contextBridge`.

### IPC Channel Catalog (`packages/domain/src/ipc.ts`)

```typescript
export interface IpcChannels {
  // Server Management
  'servers:list': () => Promise<Server[]>;
  'servers:save': (server: Omit<Server, 'createdAt'>) => Promise<Server>;
  'servers:delete': (id: string) => Promise<void>;
  'servers:test': (id: string) => Promise<{ success: boolean; error?: string }>;

  // Project Management
  'projects:list': (serverId?: string) => Promise<Project[]>;
  'projects:save': (project: Omit<Project, 'createdAt'>) => Promise<Project>;
  'projects:delete': (id: string) => Promise<void>;

  // Agent Launch Configs
  'agents:list': () => Promise<Agent[]>;
  'agents:save': (agent: Omit<Agent, 'createdAt'>) => Promise<Agent>;
  'agents:delete': (id: string) => Promise<void>;

  // Session Lifecycle
  'sessions:list': () => Promise<Session[]>;
  'sessions:create': (input: {
    serverId: string;
    projectId: string;
    agentId: string;
    task: string;
    baseBranch?: string;
  }) => Promise<Session>;
  'sessions:attach': (sessionId: string) => Promise<{ ptyChannelId: string }>;
  'sessions:detach': (sessionId: string) => Promise<void>;
  'sessions:stop': (sessionId: string) => Promise<void>;

  // Session Context Data
  'session:getFiles': (sessionId: string, subPath?: string) => Promise<FileEntry[]>;
  'session:getDiff': (sessionId: string) => Promise<string>;
  'session:getArtifacts': (sessionId: string) => Promise<Artifact[]>;
  'session:uploadArtifact': (sessionId: string, localFilePath: string) => Promise<Artifact>;
  'session:pasteImage': (sessionId: string, imageBuffer: Uint8Array) => Promise<Artifact>;

  // Subscription Usage
  'usage:listProviders': () => Promise<SubscriptionUsageProviderId[]>;
  'usage:getProvider': (
    provider: SubscriptionUsageProviderId,
    options?: { forceRefresh?: boolean },
  ) => Promise<SubscriptionProviderUsageResult>;

  // PTY Streaming Events (Bidirectional via webContents / ipcRenderer)
  'pty:write': (channelId: string, data: string) => void;
  'pty:resize': (channelId: string, cols: number, rows: number) => void;
  'pty:data': (callback: (channelId: string, data: string) => void) => () => void;
  'pty:exit': (callback: (channelId: string, exitCode: number) => void) => () => void;

  // Attention & Status Events
  'session:statusChanged': (callback: (sessionId: string, status: SessionStatus) => void) => () => void;
}
```

---

### Subscription usage

The desktop Usage modal lists enabled local harnesses. The main process accepts requests from the trusted main window document and queries Codex quota windows over the app-server stdio protocol using bounded output.

The main process caches results in memory for 60 seconds. Opening the modal uses the cache, and Refresh bypasses it or joins a matching query already in progress. Configured Claude, Antigravity, and Hermes harnesses show `not-available`. Codex harnesses with project-relative commands or profile or configuration overrides also show `not-available` until usage can be tied to the selected account.

## 9. Terminal Data Flow

The PTY broker forwards output and input between the host adapter and the renderer, while recording only transient activity metrics (`lastOutputAt`, `lastInputAt`, and byte counts) for status detection:
1. **Open-source terminal emulator:** The renderer uses `@xterm/xterm` for terminal emulation and `@xterm/addon-fit` for sizing. `node-pty` provides the PTY bridge and `ssh2` provides SSH transport.
2. **Resize synchronization:** The React UI sends dimensions via IPC to the Main process, which resizes the PTY/tmux attachment.

### 9.1 Terminal data retention boundary

PTY bytes are forwarded to the renderer for live display and used transiently for activity metrics without uploading terminal output or continuously recording raw PTY streams or full provider transcripts. Even when the Mobile HTTP adapter is disabled, Desktop status checks automatically replace a bounded latest screen snapshot per session (`64 KiB` output / up to `50` parsed items, `7`-day TTL from `capturedAt`), and control/CLI prompt orchestration persists bounded turn state/output (`256 KiB` turn output, `200` per session, `1,000` globally, plus `50` request-delivery metadata records per session, `7`-day TTL, `32 MiB` aggregate serialized budget) locally in SQLite with cascade deletion on session removal and retention pruning enforced at startup, on retained writes/lookups, and hourly by Desktop supervision independently of active sessions or terminal capture success. Persisted snapshots and turns are stored locally in unredacted cleartext readable by the local OS user and authorized callers; on supported POSIX systems (Linux and macOS), writable SQLite database files and their `-wal`/`-shm`/`-journal` sidecars enforce owner-only permissions (`0600`, failing closed before migrations or retention writes if protection cannot be established), whereas Windows relies on user profile ACLs. Volatile live replay/retry deduplication caches and `Agent Context` call records remain strictly in-memory only. Explicit state-feedback reports may persist a recent tail when the user submits a diagnostic report, and artifact actions may persist files the user uploads; the detector registers only pointers to original files and copies no content. Diagnostic logs use structured metadata, are stored in private application user-data storage by default, and use bounded asynchronous rotation; an explicit `SPAWNEA_LOG_FILE` override is the caller's responsibility to keep private.

### 9.2 Claude turn completion

Claude's `✻ <verb> for <duration> · done <time>` terminal marker indicates an
`idle` agent ready for another turn, even while its process remains alive or the
marker reports a background shell still running. An
editable `❯` draft, input separators, up to two configured status-line rows
directly below the input box, and mode footer may follow the marker. A row there
that is a transcript entry or matches a built-in prompt, error, or activity rule
is newer output, not status chrome. An unsent draft is not active work. Draft
continuation lines inside the input separators also preserve completion evidence.
An active interrupt hint such as `esc to interrupt` indicates `working`, including
when it appears in the mode footer before the spinner. The working spinner is
recognized on every animation frame (`·`, `✢`, `*`, `✳`, `✶`, `✻`, `✽`) when it
starts at column 0 with a verb and ellipsis, optionally followed by an elapsed
summary, so a capture does not report `idle` merely because it landed on an
uncommon glyph. A column-0 spinner status line without an ellipsis, such as
`✻ Waiting for API response · will retry in 2m 40s`, is also `working`; only the
`· done` marker ends a turn. Indented transcript or draft lines such as Markdown
bullets are not spinners. A background-command result or other output after the marker
begins a newer turn. Newer output invalidates
the completion evidence; prompts and activity from
before the marker are historical. `done` remains reserved for session termination
or a successful process exit. These are TypeScript preparation steps that trim
the lines; the patterns themselves are state rules, and user rules evaluate the
remaining lines before factory rules.

### 9.3 Codex live signals and turn failures

Codex status is decided only from live transcript and UI lines. Two regions are
quoted content and carry no completion, working, input-request, failure, or
recovery signal:

- Tool content: the command text after a `• Ran`, `• Running`, `• Called`, or
  `• Calling` header (the header verb, and a running tool's trailing live
  `(<elapsed> • esc to interrupt)` suffix, remain an agent entry), `│` command
  continuation lines, and an indented `└` output block with the deeper-indented
  (four or more spaces) lines that continue it, such as results that quote a
  prompt, a status line, or a `Worked for` marker. The filter runs over the whole
  captured tail before the inspection window is taken, so a long block keeps its
  `└` opener; a capture that already starts inside an unmarked continuation
  cannot be recognized as tool output.
- The editable input: when the last column-0 line is the `›` prompt (not a
  numbered `› 1.` menu selector), its draft text, its indented draft lines, and
  the footer below it. Placeholder, empty, and draft prompts are equivalent
  ready prompts. A menu or approval that replaces the input prompt is still
  evaluated, including an indented dialog with a numbered selector below a
  submitted prompt when no composer footer (`? for shortcuts`) follows the
  selector. A quoted dialog inside a draft keeps the footer below it and stays
  draft text.

Agent prose continuation (two-space indent) is not quoted content, so an
indented `Worked for` completion marker in the transcript still ends a turn.

Codex prints a failed turn as a column-0 `■ <message>` line, such as a model
capacity failure, and then redraws its ready prompt. The failure ends the
previous turn, so working or approval evidence from before it is historical.
The latest unresolved failure reports `error` with the message as its reason.
A later column-0 agent entry (`•`), a submitted prompt (an earlier column-0 `›`
line), or a `Worked for` completion marker resolves it, and newer work or input
is then reported normally. Indented lines are wrapped, quoted, or draft content
and count as neither a failure nor a recovery. Interrupt notices that share the
glyph are not failures.

### 9.4 Session history hybrid model

Spawnea provides structured session conversation history through a per-harness reader interface (`HarnessHistoryReader`), combining direct agent transcript reading with terminal screen capture fallback:

- **Local Claude sessions:** Launched with `--session-id <uuid>`, generating a random UUID (`randomUUID` at session creation) stored in session metadata and context files. History is streamed from `~/.claude/projects/<sanitized-cwd>/<uuid>.jsonl`, mapping user prompts, assistant text, tool usage blocks, and tool results to normalized history items with bounded text and incremental byte cursors (`offset:<bytes>`). The project directory sanitizes the project root path by replacing non-alphanumeric characters with `-`.
- **Local Codex sessions:** The active transcript is resolved dynamically by inspecting open file descriptors of the pane's process tree in Linux `/proc/<pid>/fd`, matching `~/.codex/sessions/.../rollout-*.jsonl`. Turn boundaries are marked by Codex `task_started` and `task_complete` events. Tool calls (`custom_tool_call`, `function_call`) and responses are mapped to structured tool history items.
- **Graceful screen fallback:** When transcript files are absent, rotated, unreadable, or truncated, or when sessions are remote (SSH), pre-existing, or running other harnesses (such as Hermes, OpenCode, Shell, or Antigravity), Spawnea falls back to the screen history reader without raising errors. Live operational status (`working`, `idle`, `needs_input`, `error`) continues to be driven exclusively by the real-time screen parser.
- **Data boundaries & pagination:** History items are strictly bounded in length (`maxItemChars` UTF-16 characters, with `textTruncated: true`), support limit-based pagination, and provide resumption cursors. Each item indicates its role (`user`, `agent`, `tool`), bounded content, timestamp, turn boundary (`start`, `end`, `single`), `turnId`, and data source (`transcript` or `screen`).

---

## 10. Security Architecture & Dependency Verification

### 10.1 Zero Credential Policy
* Spawnea **never** prompts for or stores private SSH keys or passwords in application storage.
* Remote connections rely on OpenSSH config aliases (`~/.ssh/config`) and SSH Agent sockets from `IdentityAgent` or `SSH_AUTH_SOCK`, compatible with 1Password, GPG, and system keychains.
* File transfers (clipboard screenshots and drag-and-drop artifacts) are isolated to `/tmp/spawnea/<session-id>/` on the target host.

### 10.2 Local Operational Configuration

Operational catalogs are per-user runtime data. The desktop application resolves its default config.yaml inside the Electron user-data directory; command-line overrides may select another user-owned path. The source tree contains only fictional examples and is never searched for an active catalog. Smoke tests use a fresh temporary user-data directory and must not read or mutate normal user state.

Absolute project and worktree paths are valid runtime values because Spawnea operates real local and remote filesystems. Repository-authored defaults and fixtures must remain machine-independent. See [public-source-privacy.md](public-source-privacy.md).

### 10.3 CI & Dependency Security Strategy
Because code will be contributed by AI agents, continuous integration must run:
1. **Dependency Audit:** `pnpm audit --audit-level=high` to reject vulnerable upstream packages.
2. **Secret Leak Scanning:** CI checks (via `gitleaks` / regex scanner) to ensure no API keys, private keys, or host tokens are ever committed.
3. **License Verification:** Automated check ensuring all newly introduced dependencies use permissive licenses (MIT, Apache 2.0, BSD, ISC) and reject viral copyleft (GPL, AGPL).

---

## 11. Multi-Agent Test-Driven Development (TDD) Strategy

To ensure multiple coding agents can implement features without regressions:

### 11.1 Test Layering
* **Unit Tests (Vitest):**
  * `packages/domain`: Validation tests for Zod schemas and domain models.
  * `packages/state`: Pure unit tests verifying prompt pattern matching and status state transitions (`working` $\to$ `needs_input` $\to$ `idle` $\to$ `done`).
* **Database & Repository Tests:**
  * `packages/db`: In-memory SQLite (`:memory:`) migrations, foreign key cascading, and CRUD repository operations.
* **Mocked Adapter Tests:**
  * `packages/hosts`: Mock `ssh2` server/client interactions testing connect, disconnect, execute, upload, download, and reconnection backoff.
  * `packages/hosts`: Mocked CLI responses for `git` and tmux commands, plus local and SSH host behavior.
* **Contract Tests:**
  * IPC handler validation ensuring main process handlers strictly match renderer channel schemas.

### 11.2 Agent Development Protocol
* Before implementing a task, agents must create or update test suites.
* Every task must pass `pnpm test`, `pnpm typecheck`, and `pnpm lint` before marking acceptance criteria complete.

---

## 12. Explicit Deferred Decisions

To keep the initial MVP tight and reliable, the following areas are intentionally deferred:
1. **Custom Remote Server Daemon:** Remote execution uses vanilla SSH/tmux; no custom Spawnea daemon is built for MVP.
2. **Multi-User / Cloud Collaboration:** Spawnea is 100% local-first desktop. No cloud syncing or multi-user access is designed.
3. **Full In-App Code Editor / LSP:** Spawnea provides Dired-style file navigation and visual Git diffs, delegating in-depth code editing to external editors or the agents themselves.
4. **Issue Tracker Synchronization:** Mandatory or bidirectional synchronization with issue trackers is out of scope for the MVP.

### Dashboard activity history

The desktop stores local aggregate observations of sessions in `working` or
`starting`, separated into parents and children. Observations begin when the
feature is enabled; no prior activity or terminal output is reconstructed.
An unobserved marker separates app openings, hidden periods, delayed samples,
and persistence failures. A range inside an unobserved period remains marked
unknown. The Dashboard reads bounded time buckets from SQLite and labels
buckets containing multiple observations. The chart bounds, zoom queries and
observation browser include only samples recorded by the current Desktop
process. An indexed temporary table on its SQLite connection isolates these
reads from earlier launches and concurrent processes, even if the system clock
changes. Observations retain their original timestamps and stay in SQLite
across launches. Both stepped series break
at gaps, including summarized buckets containing a gap. Both series use solid
steps. Only summarized points and step segments are faded. Pointer and keyboard
inspection identifies gaps, summarized buckets and the recorded counts for
observed points. Ranges without counts keep their time labels and show an
explicit empty or unobserved state without a count axis. Sub-day ranges that
cross a local day boundary include the date on the time axis. Axis marks use a
uniform, clock-aligned step. Continuous steps omit per-sample dots, and
isolated observations remain visible and inspectable. Drag the zoomed chart or
use Left and Right while the timeline is focused to pan.
The activity card exposes the closed-session count and opens the observation
browser for the selected range. The browser pages through that range, including observations
with identical timestamps, without loading the entire history into the renderer.

A separate counter records sessions removed by confirmed close or finalization.
The counter increments in the same SQLite transaction as the session deletion;
retries after deletion cannot increment it again. Creation rollback, forgetting
local metadata and releasing an external session do not count as closures. This
counter starts at feature activation and is separate from the current session
count. Storage and clipboard errors are reported on the Dashboard without
blocking terminal use. Copied session details contain only name, ID, host,
project, harness, state, branch, worktree and tmux identifiers.

### Contextual GitHub references

Session context files and SQLite retain canonical repository, issue and PR identities and their task, prompt, or output provenance, not terminal transcripts. Task references are also admitted when saved contexts are restored and external sessions are adopted, using the same bounded metadata policy. The workspace displays deduplicated contextual buttons only when references exist; opening uses the validated external URL boundary. The optional originating issue is distinguished from incidental references and is never sent as issue content to the harness. Capture examines the most recent bounded window of tmux output while Spawnea is running and can miss output that scrolls away or appears while the application is closed.

Each session retains at most 128 canonical identities and three provenance records per identity; task takes priority over prompt and output, with stable older-first admission within a priority. A higher-priority identity may displace a lower-priority one; the separate originating issue is never evicted by this policy. Extraction examines at most 32,768 characters and accepts raw and canonical URLs of at most 2,048 characters, without accepting a truncated token. SQLite admission, direct insertion, bounded reads and recovery normalize the same policy, and context mutations serialize accepted snapshots without recreating deleted files. Legacy link metadata is normalized on read. Context files larger than 8 MiB are reported and left intact rather than loaded or partially rewritten; this limit does not bound SSH transport or guarantee recovery of arbitrarily large contexts.

Before normalization, an indexed probe checks at most 4,097 link rows for the session. Legacy metadata exceeding 4,096 rows is preserved and reported as requiring explicit recovery; no new metadata is admitted until it is recovered. Normal bounded sessions remain below this technical recovery limit.

When the workspace is active and visible, contextual issue and PR chips can
show read-only GitHub status from the desktop's existing local `gh`
authentication. Main resolves the session's stored links and originating
issue through typed IPC. Each lookup sends the canonical owner, repository,
and issue or PR number to GitHub.com. Surrounding terminal text stays local.
Status is held in memory. The chips still open their existing URLs when
status is stale or unavailable.

The PR and CI signals are independent. A merged PR can display failing CI.
CI is the GitHub GraphQL check and status rollup of the last PR commit in
the PR's repository context. Its commit OID must equal the PR's head OID
from the same response, including for forked and merged PRs. Checks on
other commits are excluded. Checks on the same OID can come from different
branches or triggers, including a target-branch push. Empty rollups
show no checks. If more than 100 contexts are returned, the head cannot be
verified, or GitHub denies access to the rollup, CI is unavailable.
For complete rollups, the highest-priority result is shown in this order:
failure, unknown result, pending or running, cancellation, skipped or
neutral, success. A mix of successful and skipped checks therefore displays
the skipped indicator.

Visible workspaces poll every 10 seconds. Main allows one serial batch
of up to four lookups at a time, prioritizing links with the oldest or no
attempts, with at least 10 seconds between batch starts. Each lookup has a
five-second deadline and a link is eligible again after 60 seconds. A failed
read or a result older than that refresh window is marked stale if a previous
value is available. Otherwise the status is unavailable. The renderer uses
the deadline from the last successful observation, including while a
refresh is pending after the workspace resumes. Rate limits pause lookups
for at least one minute or until GitHub's later retry or reset time. A valid
response that exhausts the rate limit still updates the chip. Hiding,
deactivating, or switching the workspace stops queued lookups and discards
late renderer responses. A lookup already sent to GitHub may still finish.
If retained links require explicit recovery, the separately stored origin
issue remains eligible for lookup.
