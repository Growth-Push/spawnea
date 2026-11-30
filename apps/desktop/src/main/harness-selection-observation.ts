import { normalizeHarnessExecutable } from '@spawnea/domain';
import type { TmuxPaneScreen } from '@spawnea/hosts';

export interface ObservedHarnessSelection {
  effectiveModel?: string;
  effectiveEffort?: string;
}

const EFFORT = 'none|minimal|low|medium|high|xhigh|max|ultra';
const effortPattern = new RegExp(`^(?:${EFFORT})$`, 'i');
const codexModelId = '([A-Z0-9][A-Z0-9_.:/-]{0,239})';
const codexModelWithEffort = new RegExp(`^((?:gpt-[1-9]\\d*(?:\\.\\d+)*|o[1-9]\\d*)(?:-[a-z0-9]+)*)\\s+(${EFFORT})$`, 'i');
const labelledCodexModel = new RegExp(`^model:\\s*${codexModelId}$`, 'i');
const claudeLabel = '(?:(?:Opus|Sonnet|Haiku|Fable)(?: [0-9]+(?:\\.[0-9]+)*)?|claude-[a-z0-9_.-]+)';
const claudeSelection = new RegExp(`^(${claudeLabel})(?: with (${EFFORT}) effort| · (${EFFORT}))?$`, 'i');
const labelledEffort = new RegExp(`^effort:\\s*(${EFFORT})$`, 'i');
const rule = /^─{8,}$/;

function observed(model: string | undefined, effort?: string): ObservedHarnessSelection {
  const result: ObservedHarnessSelection = {};
  if (model && !model.includes('…') && !model.includes('...')) result.effectiveModel = model;
  if (effort && effortPattern.test(effort)) result.effectiveEffort = effort.toLowerCase();
  return result;
}

const claudeEffortBadge = /^[○◐●◕◉] (low|medium|high|xhigh|max) · \/effort$/;

function readClaudeStatusRow(line: string) {
  const fields = line.trim().split(' | ');
  const selection = fields[0].match(claudeSelection);
  const efforts = [selection?.[2] ?? selection?.[3], ...fields.map((field) => field.match(labelledEffort)?.[1])];
  return { model: observed(selection?.[1]).effectiveModel, efforts: efforts.flatMap((effort) => effort?.toLowerCase() ?? []) };
}

function readClaudeStartupBanner(screen: TmuxPaneScreen, badge: string | undefined): ObservedHarnessSelection {
  const { lines, cursorRow, alternateScreen } = screen;
  if (!alternateScreen && screen.cursorColumn !== 2) return {};
  const header = lines.slice(0, 4).findIndex((line) => /^\s*▐▛███▛█\s+Claude Code v\d+\.\d+/.test(line));
  if (header === -1 || !/^\s*▝▝\s+▝▝\s+/.test(lines[header + 2] ?? '')) return {};
  if (!alternateScreen && lines.slice(0, header).some((line) => line.trim())) return {};

  const label = lines[header + 1]?.match(/^\s*▝▜██████▀\s+(.+)$/)?.[1];
  const selection = label?.split(' · ', 1)[0].match(claudeSelection);
  if (!selection) return {};
  const startup = observed(selection[1], selection[2]);
  // Inline startup can push shell output into history. In that case the
  // composer control must also confirm the banner's effort in the live frame.
  if (badge && badge !== startup.effectiveEffort) return {};
  if (!alternateScreen && screen.historySize !== 0 && !badge) return {};

  const startupNotices = [
    /^▎ (?:Auto mode is now Claude Code's default permission mode\.|Auto mode lets Claude handle permission prompts automatically\.|runs the ones it assesses as lower-risk|https:\/\/code\.claude\.com\/docs\/en\/permission-modes)/,
    /^tmux focus-events off ·/,
    /^\d+ more notices? hidden \(ctrl\+o to expand\)$/,
    /^⚠ \d+ MCP servers? need authentication · run \/mcp$/,
    /^▎ \[✻\] \[✻\] \[✻\] · Share Claude Code and earn \$\d+ in usage credits · \/passes$/,
  ];
  const preludeEnd = cursorRow - (badge ? 2 : 1);
  const prelude = lines.slice(header + 3, preludeEnd).map((line) => line.trim()).filter(Boolean);
  if (prelude.some((line) => !startupNotices.some((notice) => notice.test(line)))) return {};
  return startup;
}

/** Match live UI chrome. Banners in scrollback and submitted slash-command output can become stale. */
export function readHarnessSelection(harness: string, screen: TmuxPaneScreen): ObservedHarnessSelection {
  const command = normalizeHarnessExecutable(screen.command);
  const belowCursor = screen.lines.slice(screen.cursorRow + 1).map((line) => line.trim()).filter(Boolean);
  const footer = belowCursor.at(-1) ?? '';
  switch (harness) {
    case 'codex': {
      const composer = screen.lines[screen.cursorRow]?.trimStart() ?? '';
      const spacer = screen.lines[screen.cursorRow + 1]?.trim();
      const status = screen.lines[screen.cursorRow + 2]?.trim();
      if (command !== 'codex' || !/^›(?:\s|$)/.test(composer) || spacer !== '' || !status
        || belowCursor.length > 2) return {};
      // Narrow panes can hide the shortcut hint while leaving the warning widget.
      if (belowCursor.length === 2 && !/^(?:(?:← for agents · )?\? for shortcuts(?:\s|$)|⚠\s+\d+ warnings? · f2 to view$)/.test(footer)) return {};
      const models = new Set<string>();
      const efforts = new Set<string>();
      for (const segment of status.split(' · ')) {
        const widget = segment.trim();
        const explicitModel = widget.match(labelledCodexModel)?.[1];
        const explicitEffort = widget.match(labelledEffort)?.[1];
        const combined = explicitModel || explicitEffort ? null : widget.match(codexModelWithEffort);
        // Unlabeled widgets can contain project names. Require a versioned model shape and effort together.
        const model = explicitModel ?? combined?.[1];
        const effort = explicitEffort ?? combined?.[2];
        if (model) models.add(model);
        if (effort) efforts.add(effort.toLowerCase());
      }
      return observed(models.size === 1 ? [...models][0] : undefined, efforts.size === 1 ? [...efforts][0] : undefined);
    }
    case 'claude':
    case 'claude-code': {
      if (command !== 'claude' && command !== 'claude-code') return {};
      const { lines, cursorRow } = screen;
      const composer = lines[cursorRow]?.trimStart() ?? '';
      if (!/^❯(?:\s|$)/.test(composer) || !rule.test(lines[cursorRow - 1]?.trim() ?? '')
        || !rule.test(lines[cursorRow + 1]?.trim() ?? '') || belowCursor.length > 4
        || belowCursor.some((line) => /esc to interrupt/i.test(line))) return {};

      // Claude renders its configured status line directly below the input box.
      // Read only recognized model/effort fields, leaving any hidden field unknown.
      const statusRows = lines.slice(cursorRow + 2, cursorRow + 4).map(readClaudeStatusRow);
      const models = [...new Set(statusRows.flatMap((row) => row.model ?? []))];
      const badge = lines[cursorRow - 2]?.trim().match(claudeEffortBadge)?.[1];
      const efforts = [...new Set([...statusRows.flatMap((row) => row.efforts), ...(badge ? [badge] : [])])];
      const live = observed(models.length === 1 ? models[0] : undefined, efforts.length === 1 ? efforts[0] : undefined);
      if ((models.length && efforts.length) || models.length > 1 || efforts.length > 1) return live;

      const startup = readClaudeStartupBanner(screen, badge);
      if ((live.effectiveModel && startup.effectiveModel && live.effectiveModel !== startup.effectiveModel)
        || (live.effectiveEffort && startup.effectiveEffort && live.effectiveEffort !== startup.effectiveEffort)) return live;
      return observed(live.effectiveModel ?? startup.effectiveModel, live.effectiveEffort ?? startup.effectiveEffort);
    }
    case 'agy':
    case 'antigravity': {
      if ((command !== 'agy' && command !== 'antigravity') || !rule.test(belowCursor.at(-2) ?? '')) return {};
      const status = footer.match(/^\? for shortcuts\s{2,}(?:auto|accept-edits|plan|manual|yolo) · ([^·]+?)(?: · ([^·]+))?$/);
      return status ? observed(status[1].trim(), status[2]?.trim()) : {};
    }
    case 'hermes': {
      if (command !== 'hermes' && !/^python(?:\d+(?:\.\d+)?)?$/.test(command)) return {};
      const { lines, cursorRow } = screen;
      const composer = lines[cursorRow]?.trimStart() ?? '';
      if (!/^❯(?:\s|$)/.test(composer) || !rule.test(lines[cursorRow - 1]?.trim() ?? '')) return {};
      const bottomRule = rule.test(lines[cursorRow + 1]?.trim() ?? '');
      // Classic renders its bar before the composer and hides the bottom rule on narrow screens.
      // Modern renders the bar below the framed composer.
      const statusLine = belowCursor.length === 2 && bottomRule
        ? lines[cursorRow + 2]?.trim()
        : belowCursor.length === 0 || (belowCursor.length === 1 && bottomRule)
          ? lines[cursorRow - 2]?.trim()
          : undefined;
      const model = statusLine?.match(/^☤\s+(.+?)(?:\s+[·│]\s+|\s{2,}|$)/)?.[1];
      return observed(model);
    }
    default:
      return {};
  }
}
