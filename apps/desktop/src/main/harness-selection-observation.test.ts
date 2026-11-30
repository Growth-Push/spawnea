import { describe, expect, it } from 'vitest';
import { readHarnessSelection } from './harness-selection-observation.js';

describe('native harness selection observations', () => {
  it.each([false, true])('reads Codex selections from a live footer on alternate=%s', (alternateScreen) => {
    const screen = {
      command: 'codex', alternateScreen, cursorRow: 2,
      lines: ['>_ OpenAI Codex (v0.172.0)', 'gpt-stale high', '› Ask Codex to do anything', '',
        '  GPT-6.2-Sol medium · Context: 100%', '  ← for agents · ? for shortcuts', ''],
    };
    expect(readHarnessSelection('codex', screen)).toEqual({ effectiveModel: 'GPT-6.2-Sol', effectiveEffort: 'medium' });
    screen.lines[5] = '                                   ⚠ 1 warning · f2 to view';
    expect(readHarnessSelection('codex', screen)).toEqual({ effectiveModel: 'GPT-6.2-Sol', effectiveEffort: 'medium' });
    screen.lines[5] = '';
    expect(readHarnessSelection('codex', screen)).toEqual({ effectiveModel: 'GPT-6.2-Sol', effectiveEffort: 'medium' });
    screen.lines[4] = '  GPT-6.1-Terra';
    expect(readHarnessSelection('codex', screen)).toEqual({});
    screen.lines[4] = '  Fast · Context: 100%';
    expect(readHarnessSelection('codex', screen)).toEqual({});
  });

  it.each(['gpt-tools', 'codex-tools', 'tools high', 'gpt-tools high'])('ignores an ambiguous Codex project widget named %s', (project) => {
    const screen = {
      command: 'codex', alternateScreen: false, cursorRow: 0,
      lines: ['› Ask Codex', '', project, '? for shortcuts'],
    };
    expect(readHarnessSelection('codex', screen)).toEqual({});
    screen.lines[2] = `${project} · GPT-6.2-Sol medium`;
    expect(readHarnessSelection('codex', screen)).toEqual({ effectiveModel: 'GPT-6.2-Sol', effectiveEffort: 'medium' });
  });

  it.each([
    ['gpt-tools · Effort: high', { effectiveEffort: 'high' }],
    ['Model: GPT-6.2-Sol · high', { effectiveModel: 'GPT-6.2-Sol' }],
    ['Model: GPT-6.2-Sol · Effort: high', { effectiveModel: 'GPT-6.2-Sol', effectiveEffort: 'high' }],
    ['gpt-5.3-codex-spark high', { effectiveModel: 'gpt-5.3-codex-spark', effectiveEffort: 'high' }],
    ['GPT-6.2-Sol medium · Effort: high', { effectiveModel: 'GPT-6.2-Sol' }],
    ['GPT-6.2-Sol medium · Model: GPT-6.1-Terra', { effectiveEffort: 'medium' }],
  ])('reports independent nonconflicting Codex footer fields for %s', (status, expected) => {
    const screen = {
      command: 'codex', alternateScreen: false, cursorRow: 0,
      lines: ['› Ask Codex', '', status, '? for shortcuts'],
    };
    expect(readHarnessSelection('codex', screen)).toEqual(expected);
  });

  it('ignores Codex footer text outside the cursor-bound composer and during redraw', () => {
    const screen = {
      command: 'codex', alternateScreen: false, cursorRow: 2,
      lines: ['› Ask Codex', 'GPT-6.2-Sol medium', 'Working…', 'GPT-6.2-Sol medium', '? for shortcuts'],
    };
    expect(readHarnessSelection('codex', screen)).toEqual({});
    screen.lines[2] = '› Ask Codex';
    screen.lines.splice(3, 0, '');
    screen.lines.push('Generating output');
    expect(readHarnessSelection('codex', screen)).toEqual({});
  });

  const separator = '─'.repeat(20);
  it('reads the ordinary Claude footer with the banner out of view and observes a selection change', () => {
    const screen = {
      command: 'claude', alternateScreen: false, cursorRow: 3,
      lines: ['old chat output', '▝▜██████▀  Haiku 5.5 with high effort · Claude Pro',
        separator, '❯ input', separator, '  Sonnet 5.5 | effort: medium', '  ⏵⏵ auto mode on (shift+tab to cycle)'],
    };
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Sonnet 5.5', effectiveEffort: 'medium' });
    screen.lines[5] = '  Haiku 5.5 | effort: high';
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Haiku 5.5', effectiveEffort: 'high' });
    screen.lines[5] = '  Sonnet 5.5 | demo-project | main';
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Sonnet 5.5' });
    screen.lines[5] = '  Effort: low';
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveEffort: 'low' });
    screen.lines[6] = '  esc to interrupt';
    expect(readHarnessSelection('claude', screen)).toEqual({});
    expect(readHarnessSelection('claude', { ...screen, command: 'bash' })).toEqual({});
  });

  it.each([
    ['Sonnet 5.5', 'Effort: high'],
    ['Effort: high', 'Sonnet 5.5'],
    ['Current project', 'Sonnet 5.5 | effort: high'],
  ])('reads Claude selections independently across two live rows (%s / %s)', (first, second) => {
    const screen = {
      command: 'claude', alternateScreen: false, cursorRow: 2,
      lines: ['Effort: low', separator, '❯ input', separator, first, second, '⏵⏵ auto mode on (shift+tab to cycle)'],
    };
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Sonnet 5.5', effectiveEffort: 'high' });
    screen.lines[5] = 'Haiku 5.5 | effort: high';
    screen.lines[4] = 'Sonnet 5.5';
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveEffort: 'high' });
    screen.lines[5] = 'Effort: high';
    screen.lines[4] = 'Sonnet 5.5 | effort: medium';
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Sonnet 5.5' });
    screen.lines[6] = 'esc to interrupt';
    expect(readHarnessSelection('claude', screen)).toEqual({});
  });

  it.each(['Custom model… | Effort: high', 'demo-project | effort: high', 'Effort: high'])(
    'observes Claude labelled effort without a recognized model in %s', (line) => {
      const screen = {
        command: 'claude', alternateScreen: false, cursorRow: 2,
        lines: ['Old selection', separator, '❯ input', separator, line],
      };
      expect(readHarnessSelection('claude', screen)).toEqual({ effectiveEffort: 'high' });
    },
  );

  it.each(['', '  Sonnet 5.5 | qa-project | main'])(
    'fills the fresh ordinary Claude startup fields with status line %j', (statusLine) => {
      const screen = {
        command: 'claude', alternateScreen: false, cursorRow: 8, cursorColumn: 2, historySize: 4,
        lines: ['', ' ▐▛███▛█   Claude Code v2.1.332', '▝▜██████▀  Sonnet 5.5 with medium effort · Claude Pro',
          ' ▝▝   ▝▝   /tmp/qa', '  1 more notice hidden (ctrl+o to expand)', '',
          '   ◐ medium · /effort', separator, '❯ Try "add a test"', separator, statusLine,
          '  ⏵⏵ auto mode on (shift+tab to cycle)'],
      };
      const live = statusLine ? { effectiveModel: 'Sonnet 5.5' } : {};
      expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Sonnet 5.5', effectiveEffort: 'medium' });
      expect(readHarnessSelection('claude', { ...screen, cursorColumn: 5 })).toEqual({ ...live, effectiveEffort: 'medium' });
      screen.lines[5] = '  ⎿ Set effort level to high (this session only)';
      screen.lines[6] = '   ● high · /effort';
      expect(readHarnessSelection('claude', screen)).toEqual({ ...live, effectiveEffort: 'high' });
      screen.lines[5] = '';
      expect(readHarnessSelection('claude', screen)).toEqual({ ...live, effectiveEffort: 'high' });
      screen.lines[6] = '';
      expect(readHarnessSelection('claude', screen)).toEqual(live);
      expect(readHarnessSelection('claude', { ...screen, historySize: 0 }))
        .toEqual({ effectiveModel: 'Sonnet 5.5', effectiveEffort: 'medium' });
      screen.lines[0] = 'Transcript output quoting the following banner';
      expect(readHarnessSelection('claude', { ...screen, historySize: 0 })).toEqual(live);
    },
  );

  it('keeps the live Claude model when it differs from the startup banner', () => {
    const screen = {
      command: 'claude', alternateScreen: false, cursorRow: 6, cursorColumn: 2, historySize: 4,
      lines: ['', ' ▐▛███▛█   Claude Code v2.1.332', '▝▜██████▀  Sonnet 5.5 with medium effort · Claude Pro',
        ' ▝▝   ▝▝   /tmp/qa', '   ◐ medium · /effort', separator, '❯ input', separator, '  Haiku 5.5 | qa-project'],
    };
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Haiku 5.5', effectiveEffort: 'medium' });
  });

  it('reports effort from a framed Claude composer without a banner and preserves the model when live efforts conflict', () => {
    const screen = {
      command: 'claude', alternateScreen: false, cursorRow: 3,
      lines: ['Past transcript', '   ● high · /effort', separator, '❯ input', separator, '', ''],
    };
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveEffort: 'high' });
    screen.lines[5] = 'Sonnet 5.5 | Effort: high';
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Sonnet 5.5', effectiveEffort: 'high' });
    screen.lines[5] = 'Sonnet 5.5 | Effort: medium';
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Sonnet 5.5' });
    screen.lines[1] = 'Past transcript quoting ● high · /effort';
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Sonnet 5.5', effectiveEffort: 'medium' });
    screen.lines[5] = 'Sonnet 5.5 with high effort | Effort: medium';
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Sonnet 5.5' });
    screen.lines[5] = 'claude-custom... | Effort: medium';
    screen.lines[6] = 'Sonnet 5.5';
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Sonnet 5.5', effectiveEffort: 'medium' });
    screen.lines[1] = '   ◐ medium · /effort';
    screen.lines[2] = 'No composer border';
    expect(readHarnessSelection('claude', screen)).toEqual({});
  });

  it('accepts the Claude alternate startup panel and ignores old or quoted banners', () => {
    const screen = {
      command: 'claude', alternateScreen: true, cursorRow: 6,
      lines: ['', ' ▐▛███▛█   Claude Code v2.1.332', '▝▜██████▀  Haiku 5.5 with medium effort · Claude Pro',
        ' ▝▝   ▝▝   /tmp/qa', '', separator, '❯ input', separator, '  ⏵⏵ auto mode on (shift+tab to cycle)'],
    };
    expect(readHarnessSelection('claude', screen)).toEqual({ effectiveModel: 'Haiku 5.5', effectiveEffort: 'medium' });
    expect(readHarnessSelection('claude', { ...screen, alternateScreen: false })).toEqual({});
    screen.lines[4] = 'Some response quoting the banner above';
    expect(readHarnessSelection('claude', screen)).toEqual({});
    screen.lines[4] = '';
    screen.lines[1] = '> ▐▛███▛█   Claude Code v2.1.332';
    expect(readHarnessSelection('claude', screen)).toEqual({});
  });

  it('reads agy’s ready footer and supports a model without an effort label', () => {
    const screen = {
      command: 'agy', alternateScreen: false, cursorRow: 0,
      lines: ['> input', '────────────────────', '? for shortcuts     accept-edits · Gemini 4 Hydrogen · high', ''],
    };
    expect(readHarnessSelection('agy', screen)).toEqual({ effectiveModel: 'Gemini 4 Hydrogen', effectiveEffort: 'high' });
    screen.lines[2] = '? for shortcuts     accept-edits · Gemini 4 Hydrogen';
    expect(readHarnessSelection('agy', screen)).toEqual({ effectiveModel: 'Gemini 4 Hydrogen' });
    screen.lines[2] = '? for shortcuts     accept-edits · Gemini 4 Hydro… · high';
    expect(readHarnessSelection('agy', screen)).toEqual({ effectiveEffort: 'high' });
    screen.lines = ['Choose your color scheme', '↑/↓ Navigate · enter Confirm', 'auto · Gemini 4 Hydrogen · high'];
    expect(readHarnessSelection('agy', screen)).toEqual({});
  });

  it.each([
    ['☤ gpt-6.2-sol │ ctx -- │ 2s', separator],
    ['☤ gpt-6.2-sol · -- · 2s', separator],
    ['☤ gpt-6.2-sol · 2s', ''],
  ])('reads the classic Hermes bar above its live composer (%s)', (footer, bottomRule) => {
    const screen = {
      command: 'python3', alternateScreen: false, cursorRow: 3,
      lines: ['Reasoning effort: high', footer, separator, '❯ input', bottomRule, ''],
    };
    expect(readHarnessSelection('hermes', screen)).toEqual({ effectiveModel: 'gpt-6.2-sol' });
    screen.lines[2] = '';
    expect(readHarnessSelection('hermes', screen)).toEqual({});
  });

  it.each([
    '☤ gpt-6.2-sol · ctx -- · / commands',
    '☤ gpt-6.2-sol │ ctx -- │ 2s',
    '☤ gpt-6.2-sol · 2s',
    '☤ gpt-6.2-sol',
    '☤ gpt-6.2-sol            Session title',
  ])('reads Hermes selection from the live footer %s', (footer) => {
    const screen = {
      command: 'python3', alternateScreen: false, cursorRow: 3,
      lines: ['⚙️  /reasoning', 'Reasoning effort: high', '─'.repeat(35), '❯ input',
        '─'.repeat(35), footer],
    };
    expect(readHarnessSelection('hermes', screen)).toEqual({ effectiveModel: 'gpt-6.2-sol' });
    screen.lines[5] = ' ☤ truncated-long... · ctx -- · / commands';
    expect(readHarnessSelection('hermes', screen)).toEqual({});
    screen.lines[5] = footer;
    screen.lines[3] = 'Working…';
    expect(readHarnessSelection('hermes', screen)).toEqual({});
    screen.lines[3] = '❯ input';
    screen.lines.splice(4, 0, '');
    expect(readHarnessSelection('hermes', screen)).toEqual({});
    expect(readHarnessSelection('hermes', { ...screen, command: 'bash' })).toEqual({});
  });
});
