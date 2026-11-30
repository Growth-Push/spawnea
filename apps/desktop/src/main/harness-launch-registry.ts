import { getRootModelFlag, MODEL_ID_PATTERN, normalizeHarnessExecutable, type Agent, type CatalogHost } from '@spawnea/domain';

const MODEL_FLAGS: Record<string, string> = {
  codex: '-m',
  claude: '--model',
  'claude-code': '--model',
  hermes: '-m',
  antigravity: '--model',
  agy: '--model',
};

const COMMON_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_OPTIONS: Record<string, { flag: string; levels: string[] }> = {
  codex: { flag: '-c', levels: ['none', 'minimal', ...COMMON_LEVELS, 'ultra'] },
  claude: { flag: '--effort', levels: COMMON_LEVELS },
  'claude-code': { flag: '--effort', levels: COMMON_LEVELS },
  agy: { flag: '--effort', levels: COMMON_LEVELS },
  antigravity: { flag: '--effort', levels: COMMON_LEVELS },
  hermes: { flag: '--reasoning', levels: ['none', 'minimal', ...COMMON_LEVELS, 'ultra'] },
};

const CLAUDE_TEXT_OPTIONS = new Set(['--system-prompt', '--append-system-prompt', '--name', '-n']);
const AGY_PROMPT_OPTIONS = new Set([
  '--prompt-interactive', '-prompt-interactive', '-i',
  '--prompt', '-prompt', '--print', '-print', '-p',
]);

function findOptionTerminator(args: string[], textOptions: ReadonlySet<string> | undefined): number {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--') return index;
    if (textOptions?.has(args[index])) index += 1;
  }
  return -1;
}

function readClaudeSessionOptions(args: string[]) {
  const separator = findOptionTerminator(args, CLAUDE_TEXT_OPTIONS);
  const end = separator === -1 ? args.length : separator;
  let hasSessionId = false;
  let sessionId: string | undefined;
  let resumes = false;
  let forks = false;
  for (let index = 0; index < end; index += 1) {
    const arg = args[index];
    if (CLAUDE_TEXT_OPTIONS.has(arg)) {
      index += 1;
    } else if (arg === '--session-id' || arg.startsWith('--session-id=')) {
      hasSessionId = true;
      sessionId = arg === '--session-id'
        ? (index + 1 < end ? args[++index] : undefined)
        : arg.slice('--session-id='.length);
    } else if (arg === '--fork-session') {
      forks = true;
    } else if (arg === '--continue' || arg === '-c' || arg === '--resume'
      || arg.startsWith('--resume=') || (arg.startsWith('-r') && !arg.startsWith('--'))) {
      resumes = true;
    }
  }
  return { end, hasSessionId, sessionId, resumes, forks };
}

export function resolveHarnessLaunchProfile(
  catalogHost: CatalogHost | undefined,
  agentId: string,
  stored: Agent | null | undefined,
  defaultShell = 'sh',
) {
  const rawId = agentId.includes(':') ? agentId.split(':')[1] : agentId;
  const configured = catalogHost?.harnesses[rawId];
  const command = configured?.command || stored?.command || defaultShell;
  return {
    command,
    identity: configured?.id || stored?.harness || command,
    args: configured?.args || stored?.argsTemplate || [],
    name: configured?.name || stored?.name || 'Harness',
  };
}

export function resolveSelectionHarness(command: string, harness: string | undefined, allowExtendedHarness: boolean): string {
  const executable = normalizeHarnessExecutable(command);
  return allowExtendedHarness && !Object.hasOwn(MODEL_FLAGS, executable)
    ? harness?.toLowerCase() || executable
    : executable;
}

export class HarnessLaunchRegistry {
  promptInput(command: string | undefined, harness: string | undefined, prompt: string): string {
    const name = (harness || command?.split(/[\\/]/).at(-1)?.replace(/\.(?:exe|cmd|bat)$/i, '') || '').toLowerCase();
    const text = prompt.replace(/\r?\n$/, '').replace(/\r$/, '');
    // Known interactive editors support bracketed paste. Keep embedded newlines
    // as text and send the submitting Enter separately after the paste settles.
    return ['codex', 'hermes', 'claude', 'claude-code', 'antigravity', 'agy'].includes(name)
      ? `\x1b[200~${text.split('\x1b[200~').join('').split('\x1b[201~').join('')}\x1b[201~` : text;
  }

  withSelection(
    command: string,
    harness: string | undefined,
    args: string[],
    model: string | undefined,
    allowExtendedHarness = false,
    effort?: string,
  ): string[] {
    if (model === undefined && effort === undefined) return [...args];
    if (model !== undefined && !MODEL_ID_PATTERN.test(model)) {
      throw new Error('Model must contain only safe model identifier characters and cannot start with a dash');
    }
    // Child profiles have historically supported explicit harness aliases for wrappers.
    const identity = resolveSelectionHarness(command, harness, allowExtendedHarness);
    const modelFlag = allowExtendedHarness
      ? (Object.hasOwn(MODEL_FLAGS, identity) ? MODEL_FLAGS[identity] : undefined)
      : getRootModelFlag(command);
    if (model !== undefined && !modelFlag) {
      throw new Error(`Harness '${identity}' does not support explicit model selection`);
    }
    const effortOption = Object.hasOwn(EFFORT_OPTIONS, identity) ? EFFORT_OPTIONS[identity] : undefined;
    if (effort !== undefined && !effortOption) {
      throw new Error(`Harness '${identity}' does not support explicit effort selection`);
    }
    if (effort !== undefined && !effortOption?.levels.includes(effort)) {
      throw new Error(`Invalid effort for '${identity}'. Expected one of: ${effortOption?.levels.join(', ')}`);
    }

    const isAgy = identity === 'agy' || identity === 'antigravity';
    const isClaude = identity === 'claude' || identity === 'claude-code';
    const textOptions = isAgy ? AGY_PROMPT_OPTIONS : isClaude ? CLAUDE_TEXT_OPTIONS : undefined;
    const separator = findOptionTerminator(args, textOptions);
    const options = separator === -1 ? args : args.slice(0, separator);
    if (identity === 'hermes' && effort !== undefined && !options.includes('--cli')
      && options.some((arg) => ['--tui', '--native', '--tui-native'].includes(arg))) {
      throw new Error('Invalid effort for Hermes: --reasoning requires classic chat; the profile explicitly selects TUI mode');
    }
    const result: string[] = [];
    let profileEffort: string | undefined;
    let profileModel: string | undefined;
    for (let index = 0; index < options.length; index += 1) {
      const arg = options[index];
      const [spelling] = arg.split('=', 1);
      const flag = isAgy && (spelling === '-model' || spelling === '-effort') ? `-${spelling}` : spelling;
      const separateValue = arg === spelling;
      if (textOptions?.has(arg) && index + 1 < options.length) {
        result.push(arg, options[++index]);
        continue;
      }
      if (flag === '-m' || flag === '--model') {
        const modelArgs = separateValue && index + 1 < options.length
          ? [arg, options[++index]]
          : [arg];
        profileModel = separateValue ? modelArgs[1] : arg.slice(spelling.length + 1);
        if (model === undefined) result.push(...modelArgs);
        continue;
      }
      if (isAgy && flag === '--effort') {
        profileEffort = separateValue ? options[index + 1] : arg.slice(spelling.length + 1);
      }
      if (effort !== undefined && effortOption) {
        if (identity === 'codex') {
          const config = flag === '--config' || flag === '-c'
            ? (arg === flag ? options[index + 1] : arg.slice(flag.length + 1))
            : arg.startsWith('-cmodel_reasoning_effort') ? arg.slice(2) : undefined;
          if (config && /^model_reasoning_effort\s*=/.test(config)) {
            if (arg === flag) index += 1;
            continue;
          }
        } else if (flag === effortOption.flag) {
          if (separateValue) index += 1;
          continue;
        }
      }
      result.push(arg);
    }
    if (isAgy) {
      const chosenEffort = effort ?? profileEffort;
      const pinned = (model ?? profileModel)?.match(/-(low|medium|high|xhigh|max)$/)?.[1];
      if (pinned && chosenEffort !== undefined && pinned !== chosenEffort) {
        throw new Error(`Invalid effort for '${identity}': model ID fixes effort to '${pinned}'`);
      }
    }
    if (model !== undefined && modelFlag) result.push(modelFlag, model);
    if (effort !== undefined && effortOption) {
      if (identity === 'hermes' && !options.includes('--cli')) result.push('--cli');
      result.push(effortOption.flag, identity === 'codex' ? `model_reasoning_effort=${effort}` : effort);
    }
    if (separator !== -1) result.push(...args.slice(separator));
    return result;
  }

  withSessionId(command: string, _harness: string | undefined, args: string[], sessionId: string): string[] {
    const commandName = normalizeHarnessExecutable(command);
    if (commandName !== 'claude' && commandName !== 'claude-code') {
      return [...args];
    }
    const options = readClaudeSessionOptions(args);
    if (options.hasSessionId || (options.resumes && !options.forks)) return [...args];
    return [...args.slice(0, options.end), '--session-id', sessionId, ...args.slice(options.end)];
  }

  getClaudeSessionId(args: string[]): string | undefined {
    return readClaudeSessionOptions(args).sessionId || undefined;
  }
}
