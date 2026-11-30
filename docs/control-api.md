# Spawnea local control API

Spawnea exposes a local control API so operators and terminal agents can create
sessions, inspect them, submit prompts, read turns, and request guarded
finalization. The supported client is the [`spawnea` CLI](cli.md); this document
describes the contract behind it.

There is no MCP server or stdio bridge. The CLI talks to the
running desktop app over an owner-only Unix-domain socket. For mobile companion clients,
Spawnea additionally provides an optional, disabled-by-default private HTTP API
listening exclusively on loopback (127.0.0.1).

## Compatibility

- MCP clients that used the removed `spawnea-mcp` helper cannot connect; use the
  `spawnea` CLI instead.
- The wire protocol is not backward compatible with the earlier MCP-based
  gateway. The CLI and the desktop app must come from the same build; restart the
  app after updating. `apiVersion: "v1"` names the result schema, not the
  transport.
- The persisted session creation source `mcp` is rewritten to `control` by
  migration `0010_rename_mcp_creation_source`. There is no reverse migration, so
  returning to an older build requires restoring a database backup.

## Runtime discovery and profiles

The desktop app writes a protected runtime descriptor and opens the socket under
`${XDG_RUNTIME_DIR}/spawnea/` (or `${XDG_RUNTIME_DIR}/spawnea/profiles/<profile>/`
for a named profile). The descriptor contains the socket path, the app PID, the
API version, and a random 256-bit token. Named profiles (`--profile <name>` or
`SPAWNEA_PROFILE`) keep their database, artifacts, logs, snippets, and control
socket separate from the default profile and from each other. Set
`SPAWNEA_CONTROL_RUNTIME_FILE` or pass `--runtime-file` only when a non-default
descriptor is required.

The gateway starts with the desktop app on Unix-like systems. It is disabled on
Windows until named-pipe transport is implemented. Set
`SPAWNEA_CONTROL_ENABLED=0` (or `false`, `off`, `no`, `disabled`) to disable it
elsewhere. Stopping the app removes the descriptor and socket; a detached
same-user watchdog removes them after an abrupt exit, but only while the
descriptor still names the exited PID.

## Wire protocol

After connecting, the client sends one authentication line, then newline-delimited
JSON requests. Each request is answered by one JSON line with the same `id`.

```json
{"type":"spawnea-auth","token":"<descriptor token>","sessionId":"<optional session id>"}
{"id":1,"method":"spawnea_list_sessions","params":{}}
{"id":1,"result":{"apiVersion":"v1","sessions":[]}}
{"id":2,"error":{"code":"not_found","message":"Session 'x' not found"}}
```

Error codes are `not_found`, `unauthorized`, `conflict`, `needs_human`,
`invalid_request`, and `operation_failed`. Requests are validated against strict
schemas before the control service can touch a host adapter, tmux, or Git, and a
request line is limited to 2 MiB. A line above the limit is answered with
`invalid_request` and `id: null`; requests already dispatched on that connection
still receive their replies (for up to 150 seconds), requests after the oversized
line are ignored, and the connection is then closed. All structured results include
`apiVersion: "v1"`.

## Connection scope

- **Operator connection** (no `sessionId`): used by the CLI from a normal
  terminal. It can discover the catalog, create independent root sessions, and
  manage children and sessions of the installation.
- **Session-scoped connection** (`sessionId`, injected into harnesses as
  `SPAWNEA_SESSION_ID`): the session must be an active local root, or a child
  that may act on itself. Requests targeting another root or an unrelated session
  are rejected as `unauthorized`. A scoped connection cannot create root
  sessions, and prompt delivery from it is restricted to direct children so a
  harness cannot write input into its own tmux pane while executing a command.
  Scope is revalidated on every operation. An empty `SPAWNEA_SESSION_ID` is an
  invalid identity and is rejected rather than treated as an operator connection.

Any process running as the same OS user can normally interact with that user's
files and desktop applications. The token and file permissions keep other users
and accidental unauthenticated connections out; they are not a sandbox against a
malicious process already running as the operator.

## Operations

Available to every connection:

| Operation | Purpose |
| --- | --- |
| `spawnea_list_sessions` | List sessions (a scoped connection sees its root and direct children, with `parentSessionId` and `childAlias`). |
| `spawnea_catalog` | Projects, harnesses, and hosts that can be launched. |
| `spawnea_status` | Detailed view of one session by ID, unique ID prefix, or name. |
| `spawnea_create_session` | Create one independent root session (operator connections only). |
| `spawnea_create_child_session` | Create a direct child under a parent session. |
| `spawnea_send_prompt` | Submit prompt text to a session or child terminal. |
| `spawnea_get_turn` | Read output produced after a prompt, with cursors and bounded long polling. |
| `spawnea_close_session` | Close a session; scoped connections close children. |
| `spawnea_get_state` | Full state: sessions, hosts, projects, harnesses, recent errors. |

Available only to session-scoped connections. These operations are part of the
socket contract but have no `spawnea` subcommands yet; they are reachable only
by a client that speaks the protocol above:

| Operation | Purpose |
| --- | --- |
| `spawnea_inspect_worktree` | Non-destructive managed-worktree inspection. |
| `spawnea_rename_session` | Change only the display title (1-120 characters). |
| `spawnea_activate` | Select a session and optionally a workspace tab in the live UI. |
| `spawnea_preflight_integration` | Predict merge conflicts for a local managed child without touching either checkout. |
| `spawnea_request_finalization` | Request guarded integrate or close of a child worktree. |
| `spawnea_get_finalization_request` | Query pending, executing, completed, rejected, or failed status. |
| `spawnea_close_shared_child` | Stop a same-project child while preserving shared files. |
| `spawnea_list_child_files`, `spawnea_read_child_file` | Bounded file listing and reading inside a child workspace. |
| `spawnea_get_child_git_status`, `spawnea_get_child_git_diff` | Bounded Git inspection of a child workspace. |
| `spawnea_list_child_artifacts` | Detected artifacts of a child session. |

### Root session creation

`spawnea_create_session` takes `projectId` and `task`, and optionally `agentId`,
`serverId`, `baseBranch`, `useWorktree`, `clientRequestId`, `model`, and `effort`. IDs come
from `spawnea_catalog`. `task` becomes the recorded task and display name; it is
not typed into the harness terminal. Exact retries with the same
`clientRequestId` and input return the original session with `replayed: true`
and do not launch another tmux session or worktree; reusing an ID with different
input is a conflict. Request records live in memory for the lifetime of the
desktop process.

Model and effort can be supplied independently. Model accepts an ID or alias
understood by the harness, including Hermes provider-qualified IDs. An explicit
override replaces the corresponding launch argument in the profile. The
supported executables and their native flags are listed in the
[CLI reference](cli.md#model-and-effort). Invalid levels, unsupported overrides
and conflicting agy model/effort pairs are rejected before creating a session
or worktree.

`spawnea_status` returns `requestedModel` and `requestedEffort` when those
choices were recorded explicitly. Local sessions can also return
`effectiveModel` and `effectiveEffort` from the current native panel. Effective
fields are independent, may differ from the request, and may use the
harness's display label. An absent field means the value is unconfirmed.
Status reads live data on each call. Old records keep their existing optional
fields, and restart recovery preserves recorded choices.

### Child creation

`spawnea_create_child_session` takes `parentSession`, `task`, and optionally
`name`, `workspace` (`same-project` or `new-worktree`), `agentId`, `serverId`,
`projectId`, `model`, `effort`, `initialPrompt`, `baseBranch`, and `clientRequestId`. Without `agentId`,
the child inherits the parent's harness profile; an unavailable harness fails
explicitly and is never replaced silently. Children cannot create
grandchildren. A different-host child requires `serverId`, `projectId`, and
`workspace: "new-worktree"`. For `workspace: "new-worktree"`, the child defaults
to the destination project's configured base branch or uses the explicit
`baseBranch`, fetching that branch from `origin`, pinning the fetched commit as
`baseCommit`, and creating the worktree directly from that commit. Missing
remote, branch, or fetch failure aborts creation without creating a partial child
or falling back to local branches. Fetch execution has a 60-second timeout.
Creation also fails if neither an explicit nor a configured base is available.
`baseBranch` is valid only with explicit `workspace: "new-worktree"`; omitting
workspace defaults to `same-project` and rejects an explicit base. The explicit
base overrides configuration. A single leading `origin/` is optional; for a
remote branch named `origin/topic`, use `origin/origin/topic`.
The recorded `baseBranch` is the remote branch name without that optional prefix;
no local base branch is created or updated. Both primary checkout HEAD and its
checked-out branch remain unchanged. With `initialPrompt`, Spawnea waits a bounded
time for the session to leave `starting` and reports `promptStatus` and `turnId`
separately from creation success.

### Prompts and turns

`spawnea_send_prompt` waits briefly for a `starting` session, captures an initial
terminal cursor, and submits at most 32,000 characters through the PTY or tmux.
Known interactive editors receive bracketed paste followed by a separate Enter,
so callers must not send another key to submit. Delivery reports terminal writes,
not proof that the harness has started answering. A second unrelated prompt is
rejected while the turn is working; an answer is accepted after `needs_input`. If
text delivery succeeds but Enter cannot be confirmed, the response reports
`delivered: false` and `status: "unknown"`; do not resend the prompt.

`spawnea_get_turn` takes a `turnId` and returns bounded output after the initial
or supplied cursor, a replacement cursor, version, `truncated` (true only while
additional unread output pages remain after the returned cursor, false at EOF),
additive `retainedTruncated` (true when persisted retention caps such as the
`256 KiB` turn output limit trimmed earlier bytes), `cursorExpired`,
`cursorStatus` (`initial`, `valid`, `eof`, `expired`, `invalid`, `mismatched`,
`restarted`), `archived`, and `interrupted`. If `maxBytes` is smaller than the
next UTF-8 character at the current cursor, `spawnea_get_turn` fails with
`invalid_request` instead of returning an empty page. `waitMs` is bounded to 30 seconds
and wakes on output or when the turn reaches `needs_input`, `completed`,
`failed`, or `interrupted`. A turn completes on a
response delimiter, an `idle` state rule, process exit, or a screen that stayed
unchanged for at least 30 seconds after producing output; a quiet screen that no
rule recognizes is otherwise reported as `unknown` (see [State Rules](state-rules.md)). `compact` output applies the
harness adapter's extraction; `raw` returns captured terminal output. Spawnea
persists bounded turn state and output (`256 KiB` turn output, `200` turns per
session, `1,000` turns globally, `7`-day TTL inside a `32 MiB` aggregate
serialized payload budget) plus bounded request metadata (`50` entries per
session with bounded `clientRequestId`, SHA-256 fingerprint hashes, and delivery
status) locally in cleartext SQLite without continuously recording PTY streams (with owner-only `0600` permissions enforced on writable POSIX SQLite and WAL/SHM/journal sidecar files before writes, failing closed if protection cannot be established; Windows relies on user profile ACLs). Note that
persisted turn output comes from rendered terminal text and can contain
sensitive user data readable by the local OS user and authorized callers. On Desktop restart, previously active persisted turns
(`working`, `needs_input`, `unknown`) transition to `interrupted`, increment
`outputGeneration`, preserve the prior retention timestamp (`changedAt`), and remain read-only (`archived: true`, never auto-completed
or auto-resumed); owning-session authorization is validated before returning any
persisted turn, while live replay deduplication caches and `Agent Context`
call records remain strictly volatile and are lost when Spawnea restarts.

The desktop workspace includes a read-only **Agent Context** tab (`Alt+6`) with
the bounded calls made through scoped connections. It is never written as a
transcript and is reported unavailable after restart.

### Finalization

Integration always creates a pending request and waits for trusted UI approval.
Close requests must state `dirtyChanges` as `stash` or `discard`. A caller whose
agent has explicitly approved a close may add `"confirmation": "llm-validated"`;
for `stash` that selects `mode: "agent-validated"` and executes through the
existing `SessionManager.finishSession` guards without a dialog. `discard` always
requires the dialog, and the signal cannot authorize `integrate`. Only the
renderer preload can approve or reject pending requests. Results remain queryable
after the child is removed, and a pending request is never a success.

Close and integration refuse to proceed while another session on the same host
uses the worktree. A failed or inconclusive tmux termination check fails the
operation before merge, stash, discard, or worktree removal. Integration is
accepted only for a local managed-worktree child whose parent is local, and the
parent's branch must equal the child's recorded `baseBranch` and be checked out
in the project's primary checkout. A child created from a different base cannot
be integrated through this flow; Spawnea does not retarget or merge it automatically.
Inspection and safe close support a base that exists only on `origin` without
creating or updating a local base branch. Close retains task ownership, registry,
path, dirty-change policy, shared-worktree and verified termination checks.
Integration still requires a local base branch and all existing integration guards.
When a managed worktree directory is already missing on disk, close with discard
completes safely without failing on missing paths, whereas stash is rejected.

### Git locks and incomplete finalization

Before stash, discard, or worktree removal, Spawnea checks the target worktree's Git administrative directory for locks, including when its working directory is missing. A lock or inconclusive inspection blocks cleanup and the error carries the `[git-lock-blocked]` marker. Spawnea never removes locks on its own or infers staleness. In the desktop Finish dialog the operator can confirm **Back Up Locks, Unlock & Close** (`releaseGitLocks: true`, honored only for UI close requests): after the runtime is stopped, Spawnea moves every `*.lock` file of the linked worktree's Git administrative directory into `<git-common-dir>/spawnea-lock-backups/<worktree>-<timestamp>/`, then continues the selected close policy and keeps the task branch. The result reports `lockBackupPath`. Locks of the primary checkout are never touched. The control API and agent-validated closes cannot request lock release. When a parent's **Close All** is blocked by a child's lock, the parent-close dialog offers the same confirmation (**Back Up Locks, Unlock & Retry**), which passes `releaseGitLocks` through `sessions:delete` to each managed-worktree child close; preserved mismatched children are never unlocked. A verified clean worktree (including ignored files) skips reset and clean; dirty worktrees retain the selected stash/discard policy.

Runtime status `done` does not mean finalization succeeded. The API's `active` field indicates UI selection (`activeSessionId`), not whether the runtime is running or stopped. On cleanup failure the session remains recoverable; callers must treat the close error or failed finalization request as failure, not the runtime status or UI selection as success. Finalization succeeds only after worktree cleanup and session-record removal. Close retains the task branch. The modal's sharing policy is informational; only the Main-process ownership check establishes a sharing block.

## Plain shell harness

An explicit plain shell can be configured as a harness in `config.yaml`:

```yaml
hosts:
  local:
    name: Local Workstation
    enabled: true
    harnesses:
      shell:
        name: Interactive Shell
        command: bash
        args: []
        enabled: true
```

Spawnea also provides a default interactive shell (`<hostId>:shell`) for enabled
hosts when no custom shell entry is configured.

## Threat-model decisions

| Threat | Boundary / mitigation |
| --- | --- |
| Network exposure | Unix-domain socket only; no TCP/HTTP listener. |
| Integration not wanted | `SPAWNEA_CONTROL_ENABLED=0` disables the gateway. |
| Other local users | Owner-only runtime directory, socket, descriptor, and per-run random token. |
| Malformed or oversized input | Authentication line limit, request size limit, strict schemas. |
| Credential disclosure | Sanitized DTOs omit connection targets and all credential fields. |
| Reentrant root input | Scoped connections prompt direct children only. |
| Retry creates duplicates | Request IDs plus payload fingerprints; exact replay returns the original result. |
| Autonomous destructive Git | Integrate and unvalidated requests require trusted UI approval; validated close still passes the finalization guards. |
| Accidental dirty-work loss | Close requires an explicit `stash` or `discard` choice; branch mismatches block destructive cleanup and require explicit preservation. |
| False success | Finalization status and the actual result or error remain queryable. |

## Manual smoke checklist

Use a disposable Git repository and a disposable Spawnea session.

1. Start Spawnea; run `spawnea catalog --json` and confirm no host addresses or credentials appear.
2. Create a root with `spawnea session create --project <id> --task "..." --no-worktree`; repeat the same request ID and confirm `replayed: true` and one session.
3. Create a child, send a prompt, and read the turn with `spawnea prompt wait`.
4. From inside the root harness (with `SPAWNEA_SESSION_ID`), confirm `spawnea list` shows only that root and its children and a root self-prompt is rejected.
5. Request a `close` with `dirtyChanges: "discard"` and no confirmation; confirm nothing is mutated while the dialog is pending, reject it, and check status `rejected`.
6. Request a `close` with `dirtyChanges: "stash"` and `confirmation: "llm-validated"`; confirm no dialog opens and the result matches the session state.
7. Stop Spawnea and verify `spawnea list` reports that the app is not running.

### Originating issue

`spawnea_create_session` and `spawnea_create_child_session` accept an optional `originIssueUrl` containing a complete HTTPS github.com issue URL. The CLI exposes the same field as `--origin-issue <url>` on `session create` and `child create`. A child does not inherit this association automatically. The issue can belong to another repository and is independent of task and initial prompt; its contents are not submitted to the agent. Existing requests without the field remain valid.

## Private mobile HTTP API

Spawnea provides an optional, private HTTP API adapter over `AgentControlService` and `SessionManager` for mobile companion clients (such as Spawnea Mobile).

- **Disabled by default:** Configured in `config.yaml` under `api:`. If omitted or `enabled: false`, no listener is opened.
- **Strict loopback binding:** Listens strictly on `127.0.0.1` (configurable port, defaulting to 5757). Network exposure to mobile devices must be routed through Tailscale Serve outside Spawnea; never expose via Tailscale Funnel.
- **Argon2id authentication:** The key is generated with `spawnea hash-key` and stored only as an Argon2id hash in `config.yaml`. Requests pass `Authorization: Bearer <key>`. Failed authentication attempts return `401 Unauthorized` and never echo or log the candidate key. If authentication configuration is missing or invalid, Spawnea never opens a listener.
- **Endpoints:**
  - `GET /api/v1/sessions` — list active sessions and their normalized status.
  - `GET /api/v1/sessions/:id` — session detail.
  - `GET /api/v1/sessions/:id/output` — current terminal output (query parameter `lines`, bounded).
  - `GET /api/v1/sessions/:id/history` — conversation history (query parameter `limit`, defaulting to 20 exchanges).
  - `POST /api/v1/sessions/:id/message` — send a message to any active root or child session.
- **Polling only:** No WebSockets or persistent push connections.
- **Idempotency & uncertain delivery:** Bounded `clientRequestId` deduplication replays exact matches and rejects conflicts. If prompt delivery is uncertain, the API returns status `unknown` and `delivered: false`, advising callers not to resend.
- **Bounded historical snapshots & turns:** When no valid live capture is available (such as for an inactive session after a restart or on capture failure), `/output` and screen-only `/history` keep legacy live fields unavailable (`available: false`, `status: "unavailable"`, `output: null`, `items: []`) and expose any retained SQLite snapshot via `lastOutput` or `storedItems` with explicit snapshot `freshness`, never presenting stale data as live; once live capture succeeds again on an active session, endpoints return live data (`available: true`, and `status: "live"` with `output` on `/output`). Separately, persisted control turns read through `spawnea_get_turn` use their own fields (`output`, `status`, `version`, `cursor`, `archived`, `interrupted`): previously active turns (`working`, `needs_input`, `unknown`) become `interrupted` on restart while already `completed` turns remain `completed` (`archived: true`, `interrupted: false`; see [Prompts and turns](#prompts-and-turns)).
- **Request limits:** Requests are bounded to 128 KiB with dual-tier rate limiting (default 300 authenticated requests per minute, 10 failed authentication attempts per minute).

See [Mobile API Guide](mobile-api.md) for full enablement, key generation, rotation, and Tailscale Serve configuration instructions.
