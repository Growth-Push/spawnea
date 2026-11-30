import { describe, expect, it } from 'vitest';
import { HarnessLaunchRegistry } from './harness-launch-registry.js';

describe('HarnessLaunchRegistry', () => {
  const registry = new HarnessLaunchRegistry();
  it.each(['codex.exe', 'C:\\tools\\hermes.cmd', '/opt/claude.bat'])('recognizes a configured executable suffix: %s', (command) => {
    expect(registry.promptInput(command, undefined, 'Review')).toBe('\x1b[200~Review\x1b[201~');
  });
  it.each(['agy', 'antigravity'])('replaces both model aliases for %s', (harness) => {
    expect(registry.withSelection(harness, harness, ['-m', 'old', '--model=older', '--verbose'], 'new', true))
      .toEqual(['--verbose', '--model', 'new']);
  });
  it('brackets multiline prompt text for known editors without including the submitting Enter', () => {
    expect(registry.promptInput('codex', undefined, 'one\ntwo')).toBe('\x1b[200~one\ntwo\x1b[201~');
    expect(registry.promptInput('shell', undefined, 'echo ok\n')).toBe('echo ok');
  });

  it('replaces long and equals-form model flags', () => {
    expect(registry.withSelection('codex', 'codex', ['--model=old', '-m', 'other', '--verbose'], 'new'))
      .toEqual(['--verbose', '-m', 'new']);
    expect(registry.withSelection('hermes', 'hermes', ['--model', 'old'], 'new')).toEqual(['-m', 'new']);
  });

  it.each([
    ['codex', 'codex', '-m'],
    ['claude', 'claude', '--model'],
    ['hermes', 'hermes', '-m'],
    ['agy', 'agy', '--model'],
  ])('maps %s model selection without duplicating configured flags', (harness, command, flag) => {
    expect(registry.withSelection(command, harness, [flag, 'old', '--verbose'], 'new', harness === 'agy')).toEqual([
      '--verbose', flag, 'new',
    ]);
  });

  it('preserves configured arguments when no model is requested', () => {
    expect(registry.withSelection('unknown', 'unknown', ['--flag'], undefined)).toEqual(['--flag']);
  });

  it.each([
    ['hermes-review', '/opt/agents/hermes', '-m'],
    ['codex-review', 'codex', '-m'],
    ['claude-review', 'C:\\tools\\claude.exe', '--model'],
  ])('resolves the native model option for configured profile %s', (profile, command, flag) => {
    const args = ['--profile', 'example-profile', '--model=previous-model', '--verbose'];
    expect(registry.withSelection(command, profile, args, 'Literal.v1:Org/Model_ID'))
      .toEqual(['--profile', 'example-profile', '--verbose', flag, 'Literal.v1:Org/Model_ID']);
    expect(registry.withSelection(command, profile, args, undefined)).toEqual(args);
  });

  it('recognizes agy by executable in both creation paths', () => {
    expect(registry.withSelection('agy', 'codex', [], 'model')).toEqual(['--model', 'model']);
    expect(registry.withSelection('agy', 'codex', [], 'model', true)).toEqual(['--model', 'model']);
  });

  it('rejects model selection for an unsupported harness', () => {
    expect(() => registry.withSelection('opencode', 'opencode', [], 'model')).toThrow(
      "Harness 'opencode' does not support explicit model selection"
    );
  });

  it.each(['codex', 'claude', 'hermes'])('does not infer root capability from profile key %s', (profile) => {
    expect(() => registry.withSelection('example-wrapper', profile, [], 'model')).toThrow(
      "Harness 'example-wrapper' does not support explicit model selection"
    );
    expect(registry.withSelection('example-wrapper', profile, [], 'model', true))
      .toEqual([profile === 'claude' ? '--model' : '-m', 'model']);
  });

  it('rejects extended harness model overrides for roots but preserves child adapter behavior', () => {
    expect(() => registry.withSelection('antigravity', 'antigravity', [], 'model')).toThrow(
      "Harness 'antigravity' does not support explicit model selection"
    );
    expect(registry.withSelection('antigravity', 'antigravity', ['--verbose'], 'model', true))
      .toEqual(['--verbose', '--model', 'model']);
  });

  it.each([' model', 'model ', 'mo del', ''])('rejects a non-literal model identifier: %j', (model) => {
    expect(() => registry.withSelection('codex', 'codex', [], model)).toThrow();
  });

  it.each([
    ['codex', ['-c', 'model_reasoning_effort=medium']],
    ['claude', ['--effort', 'medium']],
    ['agy', ['--effort', 'medium']],
    ['hermes', ['--cli', '--reasoning', 'medium']],
  ])('adds the invocation-only effort for %s without choosing a model', (harness, effortArgs) => {
    expect(registry.withSelection(harness, undefined, ['--model=profile', '--verbose'], undefined, false, 'medium'))
      .toEqual(['--model=profile', '--verbose', ...effortArgs]);
  });

  it('keeps a flag-shaped Claude appended prompt and the profile model during an effort override', () => {
    const args = ['--append-system-prompt', '--effort=low', '--model', 'sonnet', '--effort=low'];
    expect(registry.withSelection('claude', undefined, args, undefined, false, 'high'))
      .toEqual(['--append-system-prompt', '--effort=low', '--model', 'sonnet', '--effort', 'high']);
  });

  it('keeps a flag-shaped Claude system prompt while replacing the real model option', () => {
    const args = ['--system-prompt', '--model=literal', '--model=sonnet', '--append-system-prompt=--model=extra'];
    expect(registry.withSelection('claude-code', undefined, args, 'opus'))
      .toEqual(['--system-prompt', '--model=literal', '--append-system-prompt=--model=extra', '--model', 'opus']);
  });

  it.each(['--name', '-n'])('keeps a flag-shaped Claude %s value during an effort override', (flag) => {
    const args = [flag, '--effort=low'];
    expect(registry.withSelection('claude', undefined, args, undefined, false, 'high'))
      .toEqual([flag, '--effort=low', '--effort', 'high']);
  });

  it('distinguishes a Claude prompt containing only -- from the real option terminator', () => {
    const args = ['--append-system-prompt', '--', '--model=sonnet', '--', '--model=literal'];
    const selected = registry.withSelection('claude', undefined, args, 'opus');
    expect(registry.withSessionId('claude', undefined, selected, 'new-uuid'))
      .toEqual(['--append-system-prompt', '--', '--model', 'opus', '--session-id', 'new-uuid', '--', '--model=literal']);
  });

  it.each(['--prompt-interactive', '-prompt-interactive', '-i', '--prompt', '-prompt', '--print', '-print', '-p'])(
    'keeps the agy %s value through model and effort overrides',
    (flag) => {
      for (const prompt of ['--effort=low', '--model=literal-high']) {
        const args = [flag, prompt, '--mode', 'plan', '-model=profile-high', '-effort=high'];
        expect(registry.withSelection('agy', undefined, args, 'selected-medium', false, 'medium'))
          .toEqual([flag, prompt, '--mode', 'plan', '--model', 'selected-medium', '--effort', 'medium']);
      }
    },
  );

  it('replaces Codex effort options while preserving other config and positional arguments', () => {
    const profile = ['--config', 'model_reasoning_effort="low"', '-c', 'approval_policy="never"',
      '-c=model_reasoning_effort=high', '--config=model_reasoning_effort=xhigh', '-m', 'old',
      '--', '--model', '--effort'];
    expect(registry.withSelection('codex', 'custom', profile, 'gpt-example', true, 'medium'))
      .toEqual(['-c', 'approval_policy="never"', '-m', 'gpt-example', '-c', 'model_reasoning_effort=medium',
        '--', '--model', '--effort']);
  });

  it('replaces only the requested Hermes selection and preserves provider-qualified IDs', () => {
    const profile = ['chat', '--reasoning=low', '--model', 'profile-model', '--reasoning', 'high'];
    expect(registry.withSelection('hermes', 'custom', profile, 'provider:org/model', true))
      .toEqual(['chat', '--reasoning=low', '--reasoning', 'high', '-m', 'provider:org/model']);
    expect(registry.withSelection('hermes', 'custom', profile, 'provider:org/model', true, 'medium'))
      .toEqual(['chat', '-m', 'provider:org/model', '--cli', '--reasoning', 'medium']);
  });

  it('accepts matching agy effort and rejects contradictory explicit and profile model IDs', () => {
    expect(registry.withSelection('agy', undefined, [], 'gemini-example-high', false, 'high'))
      .toEqual(['--model', 'gemini-example-high', '--effort', 'high']);
    expect(() => registry.withSelection('agy', undefined, [], 'gemini-example-high', false, 'medium'))
      .toThrow("model ID fixes effort to 'high'");
    expect(() => registry.withSelection('agy', undefined, ['--model=gemini-example-high'], undefined, true, 'medium'))
      .toThrow("model ID fixes effort to 'high'");
  });

  it.each([['--effort', 'medium'], ['--effort=medium']])('checks retained agy effort args %j against an explicit model pin', (...args) => {
    expect(() => registry.withSelection('agy', undefined, args, 'gemini-example-high')).toThrow("model ID fixes effort to 'high'");
    expect(registry.withSelection('agy', undefined, args, 'gemini-example-medium')).toEqual([...args, '--model', 'gemini-example-medium']);
    expect(registry.withSelection('agy', undefined, args, 'gemini-example-high', false, 'high'))
      .toEqual(['--model', 'gemini-example-high', '--effort', 'high']);
  });

  it.each([
    { command: 'agy', child: false, modelArgs: ['-model', 'gemini-example-high'], effortArgs: ['-effort', 'medium'] },
    { command: 'agy', child: false, modelArgs: ['-model=gemini-example-high'], effortArgs: ['-effort=medium'] },
    { command: 'antigravity', child: true, modelArgs: ['-model', 'gemini-example-high'], effortArgs: ['-effort', 'medium'] },
    { command: 'antigravity', child: true, modelArgs: ['-model=gemini-example-high'], effortArgs: ['-effort=medium'] },
  ])('checks and replaces single-dash selection flags for $command ($modelArgs)', ({ command, child, modelArgs, effortArgs }) => {
    expect(() => registry.withSelection(command, undefined, modelArgs, undefined, child, 'medium'))
      .toThrow("model ID fixes effort to 'high'");
    expect(() => registry.withSelection(command, undefined, effortArgs, 'gemini-example-high', child))
      .toThrow("model ID fixes effort to 'high'");
    expect(registry.withSelection(command, undefined, modelArgs, undefined, child, 'high'))
      .toEqual([...modelArgs, '--effort', 'high']);
    expect(registry.withSelection(command, undefined, effortArgs, 'gemini-example-medium', child))
      .toEqual([...effortArgs, '--model', 'gemini-example-medium']);

    const positional = ['--', '-model', 'gemini-example-low', '-effort=low'];
    const profile = [...modelArgs, '--verbose', ...effortArgs, ...positional];
    expect(registry.withSelection(command, undefined, profile, 'gemini-example-medium', child, 'medium'))
      .toEqual(['--verbose', '--model', 'gemini-example-medium', '--effort', 'medium', ...positional]);
  });

  it('limits single-dash model and effort recognition to agy-compatible harnesses', () => {
    const args = ['-model=profile', '-effort', 'low'];
    expect(registry.withSelection('claude', undefined, args, 'sonnet', false, 'medium'))
      .toEqual([...args, '--model', 'sonnet', '--effort', 'medium']);
  });

  it('pins classic Hermes only for an explicit effort, before the end of options', () => {
    const args = ['chat', '--', '--tui'];
    expect(registry.withSelection('hermes', undefined, args, undefined)).toEqual(args);
    expect(registry.withSelection('hermes', undefined, args, undefined, false, 'high'))
      .toEqual(['chat', '--cli', '--reasoning', 'high', '--', '--tui']);
  });

  it.each(['--tui', '--native', '--tui-native'])('rejects Hermes effort with explicit %s and respects native --cli precedence', (flag) => {
    expect(() => registry.withSelection('hermes', undefined, ['chat', flag], undefined, false, 'high')).toThrow('requires classic chat');
    expect(registry.withSelection('hermes', undefined, ['chat', flag, '--cli'], undefined, false, 'high'))
      .toEqual(['chat', flag, '--cli', '--reasoning', 'high']);
    expect(registry.withSelection('hermes', undefined, ['chat', flag], 'org/model')).toEqual(['chat', flag, '-m', 'org/model']);
  });

  it.each(['', ' medium', 'invalid', 'ultra'])('rejects invalid Claude effort %j', (effort) => {
    expect(() => registry.withSelection('claude', undefined, [], undefined, false, effort)).toThrow('Invalid effort');
  });

  it('rejects effort on an unsupported harness even when no model was requested', () => {
    expect(() => registry.withSelection('opencode', undefined, [], undefined, true, 'medium'))
      .toThrow('does not support explicit effort selection');
  });

  describe('withSessionId', () => {
    it('appends --session-id for claude when not already present', () => {
      expect(registry.withSessionId('claude', 'claude', ['--verbose'], '11111111-1111-1111-1111-111111111111'))
        .toEqual(['--verbose', '--session-id', '11111111-1111-1111-1111-111111111111']);
      expect(registry.withSessionId('claude-code', 'claude-code', [], '22222222-2222-2222-2222-222222222222'))
        .toEqual(['--session-id', '22222222-2222-2222-2222-222222222222']);
    });

    it('preserves existing --session-id and does not duplicate', () => {
      expect(registry.withSessionId('claude', 'claude', ['--session-id', 'existing-uuid'], 'new-uuid'))
        .toEqual(['--session-id', 'existing-uuid']);
      expect(registry.withSessionId('claude', 'claude', ['--session-id=inline-uuid'], 'new-uuid'))
        .toEqual(['--session-id=inline-uuid']);
    });

    it('inserts and reads the real ID when Claude text values look like options', () => {
      const args = ['--append-system-prompt', '--', '--name', '--session-id=label'];
      expect(registry.getClaudeSessionId(args)).toBeUndefined();
      const effective = registry.withSessionId('claude', undefined, args, 'new-uuid');
      expect(effective).toEqual([...args, '--session-id', 'new-uuid']);
      expect(registry.getClaudeSessionId(effective)).toBe('new-uuid');
    });

    it.each(['--session-id=explicit-uuid', '--session-id'])('reads a genuine Claude ID from %s before the terminator', (flag) => {
      const explicit = flag === '--session-id' ? [flag, 'explicit-uuid'] : [flag];
      const args = ['-n', '--session-id=label', ...explicit, '--', '--session-id=positional'];
      expect(registry.withSessionId('claude', undefined, args, 'new-uuid')).toEqual(args);
      expect(registry.getClaudeSessionId(args)).toBe('explicit-uuid');
    });

    it.each(['--resume', '--continue', '-c', '-rother'])('ignores a Claude text value of %s while assigning an ID', (value) => {
      const args = ['--system-prompt', value, '--', '--session-id=positional'];
      const effective = registry.withSessionId('claude', undefined, args, 'new-uuid');
      expect(effective).toEqual(['--system-prompt', value, '--session-id', 'new-uuid', '--', '--session-id=positional']);
      expect(registry.getClaudeSessionId(effective)).toBe('new-uuid');
    });

    it('requires a real fork flag when resuming and ignores session IDs in positional arguments', () => {
      const args = ['--resume', 'session-123', '--name', '--fork-session', '--', '--session-id=positional'];
      expect(registry.withSessionId('claude', undefined, args, 'new-uuid')).toEqual(args);
      expect(registry.getClaudeSessionId(args)).toBeUndefined();
      const fork = ['--fork-session', ...args];
      expect(registry.getClaudeSessionId(registry.withSessionId('claude', undefined, fork, 'new-uuid'))).toBe('new-uuid');
    });

    it('ignores non-claude harnesses', () => {
      expect(registry.withSessionId('codex', 'codex', ['-m', 'o1'], 'some-uuid'))
        .toEqual(['-m', 'o1']);
      expect(registry.withSessionId('bash', 'shell', [], 'some-uuid'))
        .toEqual([]);
      expect(registry.withSessionId('bash', 'claude', ['-l'], '11111111-1111-1111-1111-111111111111'))
        .toEqual(['-l']);
      expect(registry.withSessionId('my-wrapper', 'claude', ['--verbose'], '11111111-1111-1111-1111-111111111111'))
        .toEqual(['--verbose']);
    });

    it('does not append --session-id for --continue or --resume without --fork-session', () => {
      expect(registry.withSessionId('claude', 'claude', ['--continue'], 'new-uuid'))
        .toEqual(['--continue']);
      expect(registry.withSessionId('claude', 'claude', ['-c'], 'new-uuid'))
        .toEqual(['-c']);
      expect(registry.withSessionId('claude', 'claude', ['--resume', 'session-123'], 'new-uuid'))
        .toEqual(['--resume', 'session-123']);
      expect(registry.withSessionId('claude', 'claude', ['-r', 'session-123'], 'new-uuid'))
        .toEqual(['-r', 'session-123']);
      expect(registry.withSessionId('claude', 'claude', ['-rsession-123'], 'new-uuid'))
        .toEqual(['-rsession-123']);
      expect(registry.withSessionId('claude', 'claude', ['--resume=session-123'], 'new-uuid'))
        .toEqual(['--resume=session-123']);
      expect(registry.withSessionId('claude', 'claude', ['--resume', 'session-123', '--fork-session'], 'new-uuid'))
        .toEqual(['--resume', 'session-123', '--fork-session', '--session-id', 'new-uuid']);
    });

    it('inserts --session-id before the end-of-options separator --', () => {
      expect(registry.withSessionId('claude', 'claude', ['--', 'Review this repository'], 'new-uuid'))
        .toEqual(['--session-id', 'new-uuid', '--', 'Review this repository']);
      expect(registry.withSessionId('claude', 'claude', ['-p', 'agent', '--', '--continue'], 'new-uuid'))
        .toEqual(['-p', 'agent', '--session-id', 'new-uuid', '--', '--continue']);
    });
  });
});
