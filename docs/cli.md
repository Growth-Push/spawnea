# Spawnea Control CLI (`spawnea`)

The `spawnea` CLI is a fast, standalone command-line tool that communicates directly with Spawnea's local control domain socket. It enables operators and terminal AI agents (Codex, Hermes, Claude Code, AGY) to orchestrate sessions, create child sub-agents, submit prompts, and wait for results with atomic execution and standard UNIX exit codes.

The `spawnea` CLI is atomic per command: connect, request, output response, and exit.

## Prerequisites

1. Spawnea desktop app is running on the local machine.
2. The CLI discovers the running instance via `${XDG_RUNTIME_DIR}/spawnea/control-runtime.json` (or `/run/user/<uid>/spawnea/control-runtime.json` or `~/.config/spawnea/control-runtime.json` on Linux, and `~/Library/Application Support/Spawnea/control-runtime.json` on macOS).

## Commands

### `spawnea list [--json]`
Lists all active Spawnea sessions and their runtime states.

```bash
# Human-readable table:
spawnea list

# Raw JSON:
spawnea list --json
```

### `spawnea status <session-id> [--json]`
Inspects detailed metadata for a session, including worktree path, git branch, harness, and lifecycle status.

```bash
spawnea status sess-123
spawnea status sess-123 --json
```

Status labels the recorded model as requested, not effective. If no model choice
was recorded, human-readable status shows `Harness default / not recorded`;
JSON preserves the absent field for historical records.

### `spawnea session create --project <project-id> --task "<description>" [options]`
Creates a new independent root session.

Options:
- `--project <id>`: Target project ID (required)
- `--task "<description>"`: Task description (required)
- `--agent <id>`: Harness identifier (e.g. `codex`, `local:codex`)
- `--model <id>`: Exact requested model ID for Hermes, Codex, or Claude; omit to use the configured harness default
- `--server <id>`: Host server (default: `local`)
- `--branch <branch>`: Base git branch
- `--no-worktree`: Do not create an isolated managed worktree
- `--worktree-path <path>`: Adopt an existing Git worktree path for the session instead of creating a new managed worktree

### `spawnea child create --parent <id> --task "<description>" [options]`
Creates an isolated child session under an existing root parent session.

Options:
- `--parent <id>`: Parent session ID (defaults to `$SPAWNEA_SESSION_ID` if set)
- `--task "<description>"`: Subtask description (required)
- `--agent <id>`: Harness identifier (defaults to parent's harness)
- `--model <id>`: Exact model ID for the child's harness (omit for the harness default). Passed as the harness's model flag (`-m` for codex and hermes, `--model` for claude and agy). Hermes accepts `<provider>:<model>`, e.g. `openai-codex:gpt-6.2-sol` or `vertex:google/gemini-4-hydrogen`.
- `--workspace <type>`: `same-project` (shared directory) or `new-worktree` (isolated git worktree)
- `--branch <branch>`: Explicit base branch on origin; requires `--workspace new-worktree` and overrides the project's configured base branch.
- `--name <title>`: Display title for the child session

```bash
# Create a child reviewer in the same working directory:
spawnea child create --parent root-1 --task "Review changes" --agent codex --workspace same-project

# Create a Hermes child on a specific provider and model:
spawnea child create --parent root-1 --task "Judge PR" --agent hermes-child --model vertex:google/gemini-4-neon

# Create a child in a new worktree:
spawnea child create --parent root-1 --task "Investigate bug" --workspace new-worktree

# Create a child in a new worktree from an explicit origin branch:
spawnea child create --parent root-1 --task "Feature review" --workspace new-worktree --branch develop
```

New worktrees fetch the selected origin branch with a 60-second timeout and
return its refreshed SHA as `baseCommit`. Creation fails if no base is configured
or supplied, or if origin, the branch, or fetch is unavailable; there is no local
fallback. `--branch` with the default `same-project` workspace is rejected.
A single `origin/` prefix is optional; use `origin/origin/topic` for a remote branch
named `origin/topic`. Primary checkouts and local base branches stay unchanged.
Remote-only bases support inspection and safe close. Integration still requires
the parent branch to match the recorded base and a local base branch checked out
in the primary checkout; it never retargets automatically.

### `spawnea prompt send --session <id> "<prompt>"`
Submits text directly into the session's terminal.

```bash
spawnea prompt send --session child-1 "Run test suite and report results"
```

### `spawnea prompt wait --turn <turnId> [--timeout <sec>] [--json]`
Polls and waits for a turn to reach completion or require input.

```bash
spawnea prompt wait --turn "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11" --timeout 120
```

### `spawnea prompt send-and-wait --session <id> "<prompt>" [--timeout <sec>] [--json]`
Convenience command that submits prompt text, monitors the turn until completion, and outputs the assistant's final response to stdout.

```bash
spawnea prompt send-and-wait --session child-1 "Run tests and summarize findings"
```

### `spawnea session close <session-id> [--force] [--json]`
Cleanly terminates and removes a session or child.

```bash
spawnea session close child-1
spawnea session close child-1 --force
```

### `spawnea catalog [--json]`
Inspects configured projects, available agent harnesses, and configured hosts in Spawnea. Allows terminal agents to discover project IDs, root directory paths, base branches, and available harnesses dynamically.

```bash
# Human-readable summary tables:
spawnea catalog

# Raw JSON format:
spawnea catalog --json
```

### `spawnea completion [bash|zsh]`
Generates shell tab auto-completion scripts for Bash or Zsh. To enable tab completion in your interactive shell sessions, add the evaluation snippet to your shell configuration profile (`~/.bashrc` or `~/.zshrc`):

```bash
# Bash (add to ~/.bashrc):
eval "$(spawnea completion bash)"

# Zsh (add to ~/.zshrc):
eval "$(spawnea completion zsh)"
```

### `spawnea skill prompt [--json]`
Generates a self-contained, universal markdown instruction prompt explaining Spawnea CLI commands, child delegation workflows, and operating rules. In the Desktop App setup modal, the prompt is enriched with the live environment catalog (available projects, harnesses, and hosts); via the standalone CLI, it outputs the universal orchestration instructions offline without requiring an active daemon connection.

Can be piped directly to an AI agent, saved as a reusable skill reference (e.g. at `.agents/skills/spawnea-orchestration/SKILL.md`), or inspected by terminal agents:

```bash
# Output markdown prompt to stdout:
spawnea skill prompt

# Machine-readable JSON output:
spawnea skill prompt --json
```

### `spawnea hash-key [options] [key]`
Generates an Argon2id password hash for configuring authentication in the private mobile HTTP API (`config.yaml`). Operates completely offline without requiring a running Spawnea instance or daemon connection. Keys must be at least 32 characters long.

Piping the key via standard input is recommended to avoid writing secrets to shell history or process tables.

Options:
- `--key <secret>`: Plaintext secret key to hash (minimum 32 characters)
- `--json`: Output machine-readable JSON containing `{ "hash": "$argon2id$..." }`

```bash
# Piped via stdin (recommended):
printf '%s' "$MOBILE_SECRET_KEY" | spawnea hash-key

# Passing key as argument:
spawnea hash-key "your-32-plus-char-mobile-key-here"

# JSON output for scripting:
printf '%s' "$MOBILE_SECRET_KEY" | spawnea hash-key --json
```

## Global Options

- `--profile <name>`: Target an isolated named Spawnea profile (or set `SPAWNEA_PROFILE=<name>`).
- `--runtime-file <path>`: Explicit path to `control-runtime.json`.
- `--json`: Format command output as machine-readable JSON.
- `-h, --help`: Show CLI help.
- `-v, --version`: Print version.
