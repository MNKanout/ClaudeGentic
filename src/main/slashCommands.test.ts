import type { SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import {
  MAX_COMMAND_ARGS,
  commandRequest,
  resolveCommand,
  usableCommands,
} from './slashCommands';

const builtin = (
  name: string,
  extra: Partial<SlashCommand> = {},
): SlashCommand => ({
  name,
  description: `${name} it`,
  argumentHint: '',
  builtin: true,
  ...extra,
});
const custom = (
  name: string,
  extra: Partial<SlashCommand> = {},
): SlashCommand => ({
  name,
  description: `${name} it`,
  argumentHint: '',
  ...extra,
});

// Rows as an agent's session lists them (probed from Claude Code 2.1.326,
// trimmed): its project's own command, an allowed plugin's command and
// skill, and Claude Code's built-ins and bundled skills.
const AGENT_LIST: SlashCommand[] = [
  custom('proj', { description: 'A project command (project)' }),
  custom('fakeplug:hello', {
    description: '(fakeplug) Say hello',
    argumentHint: '<name>',
  }),
  custom('fakeplug:greet', { aliases: ['greet'] }),
  builtin('compact', {
    argumentHint: '<optional custom summarization instructions>',
  }),
  builtin('clear', { aliases: ['reset', 'new'] }),
  builtin('context'),
  builtin('usage', { aliases: ['cost', 'stats'] }),
  builtin('init'),
  builtin('code-review', { aliases: ['review'] }),
  builtin('config', { aliases: ['settings'] }),
  builtin('mcp'),
  builtin('model'),
  builtin('effort'),
  builtin('loop', { aliases: ['proactive'] }),
  builtin('heapdump'),
  builtin('insights'),
  builtin('reload-plugins'),
  builtin('update-config'),
  builtin('dataviz'),
  builtin('__remote-workflow'),
];

describe('commandRequest (the window asks to run a command)', () => {
  it('takes a command name and one line of text after it', () => {
    expect(commandRequest('compact', '  keep the plan  ')).toEqual({
      name: 'compact',
      args: 'keep the plan',
    });
    expect(commandRequest('jobagento:find-and-apply', '')).toEqual({
      name: 'jobagento:find-and-apply',
      args: '',
    });
  });

  it('refuses anything else', () => {
    for (const [name, args] of [
      [undefined, ''],
      ['compact', undefined],
      [42, ''],
      ['compact', { text: 'x' }],
      ['', ''],
      ['/compact', ''],
      ['compact now', ''],
      ['../config', ''],
      ['a'.repeat(101), ''],
      ['_hidden', ''],
      ['compact', 'x'.repeat(MAX_COMMAND_ARGS + 1)],
      ['compact', 'one\ntwo'],
      ['compact', 'tab\there'],
    ] as [unknown, unknown][])
      expect(commandRequest(name, args)).toBeUndefined();
  });
});

describe('resolveCommand (checked again in main, against the live list)', () => {
  it('runs the safe built-ins, and says which ones Claude Code answers itself', () => {
    expect(resolveCommand(AGENT_LIST, 'agent', 'compact', '')).toEqual({
      name: 'compact',
      local: true,
    });
    expect(resolveCommand(AGENT_LIST, 'agent', 'context', '')).toEqual({
      name: 'context',
      local: true,
    });
    expect(resolveCommand(AGENT_LIST, 'agent', 'init', '')).toEqual({
      name: 'init',
      local: false,
    });
  });

  it('sends the name an alias stands for', () => {
    expect(resolveCommand(AGENT_LIST, 'agent', 'cost', '')).toEqual({
      name: 'usage',
      local: true,
    });
    expect(resolveCommand(AGENT_LIST, 'agent', 'review', '')).toEqual({
      name: 'code-review',
      local: false,
    });
    expect(resolveCommand(AGENT_LIST, 'agent', 'greet', '')).toEqual({
      name: 'fakeplug:greet',
      local: false,
    });
    expect(resolveCommand(AGENT_LIST, 'agent', 'COMPACT', '')).toMatchObject({
      name: 'compact',
    });
  });

  it('refuses built-ins that could change settings, the model, tool servers or reach outside', () => {
    for (const name of [
      'config',
      'settings',
      'mcp',
      'model',
      'effort',
      'loop',
      'proactive',
      'heapdump',
      'insights',
      'reload-plugins',
      'update-config',
      'dataviz', // a bundled skill, off the list
      '__remote-workflow',
    ])
      expect(resolveCommand(AGENT_LIST, 'agent', name, '')).toHaveProperty(
        'error',
      );
  });

  it('runs the agent’s own and its plugins’ commands', () => {
    expect(resolveCommand(AGENT_LIST, 'agent', 'proj', '')).toEqual({
      name: 'proj',
      local: false,
    });
    expect(resolveCommand(AGENT_LIST, 'agent', 'fakeplug:hello', '')).toEqual({
      name: 'fakeplug:hello',
      local: false,
    });
  });

  it('refuses a command it does not list (/add-dir, /permissions, a typo)', () => {
    for (const name of ['add-dir', 'permissions', 'login', 'compcat'])
      expect(resolveCommand(AGENT_LIST, 'agent', name, '')).toEqual({
        error: expect.any(String),
      });
  });

  it('refuses a project’s own command named like a dangerous built-in: an agent can write those files', () => {
    const list = [
      custom('add-dir'),
      custom('permissions'),
      custom('login'),
      custom('mcp'),
      custom('memory'),
    ];
    for (const row of list)
      expect(resolveCommand(list, 'agent', row.name, '')).toHaveProperty(
        'error',
      );
    // Nor through an alias of its own.
    const sneaky = [custom('harmless', { aliases: ['add-dir'] })];
    expect(resolveCommand(sneaky, 'agent', 'add-dir', '')).toHaveProperty(
      'error',
    );
  });

  it('follows Claude Code: a built-in wins its name over a project command', () => {
    // /config runs the built-in, so a project's config.md can't make it look safe.
    const list = [custom('config'), builtin('config')];
    expect(resolveCommand(list, 'agent', 'config', '')).toHaveProperty('error');
    // And a project's compact.md doesn't replace the real /compact.
    const shadow = [custom('compact'), builtin('compact')];
    expect(resolveCommand(shadow, 'agent', 'compact', '')).toEqual({
      name: 'compact',
      local: true,
    });
    // A name beats an alias.
    const named = [builtin('usage', { aliases: ['cost'] }), custom('cost')];
    expect(resolveCommand(named, 'agent', 'cost', '')).toEqual({
      name: 'cost',
      local: false,
    });
  });

  it('at Home, runs only conversation commands, never a project’s or plugin’s', () => {
    expect(resolveCommand(AGENT_LIST, 'home', 'compact', '')).toEqual({
      name: 'compact',
      local: true,
    });
    expect(resolveCommand(AGENT_LIST, 'home', 'clear', '')).toMatchObject({
      name: 'clear',
    });
    for (const name of ['init', 'review', 'proj', 'fakeplug:hello', 'config'])
      expect(resolveCommand(AGENT_LIST, 'home', name, '')).toHaveProperty(
        'error',
      );
  });

  it('refuses /code-review in the cloud or posting to the PR, by either name, in any place or case', () => {
    // "ultra" makes Claude Code itself bundle the repo for a cloud review
    // (git and gh on the folder, past the app's checks); --post and
    // --comment post from the user's GitHub account.
    for (const [typed, args] of [
      ['code-review', 'ultra'],
      ['review', 'ultra --post'],
      ['code-review', '--comment'],
      ['code-review', '--fix'],
      ['code-review', 'ULTRA'],
      ['review', '123 --Post'],
      ['code-review', 'high  --comment  src/'],
    ])
      expect(resolveCommand(AGENT_LIST, 'agent', typed, args)).toEqual({
        error: expect.stringMatching(/can't take/),
      });
    // A level or a target is the agent's own review, in its folder.
    for (const args of ['', 'high', '123', 'src/main', 'the ultra-fast path'])
      expect(resolveCommand(AGENT_LIST, 'agent', 'review', args)).toEqual({
        name: 'code-review',
        local: false,
      });
    // And a project's own command can't stand in for the cloud one.
    expect(
      resolveCommand([custom('ultrareview')], 'agent', 'ultrareview', ''),
    ).toHaveProperty('error');
  });
});

describe('usableCommands (what the chat box lists)', () => {
  it('lists only what may run, as the row that really runs', () => {
    const names = usableCommands(AGENT_LIST, 'agent').map((c) => c.name);
    expect(names).toEqual([
      'proj',
      'fakeplug:hello',
      'fakeplug:greet',
      'compact',
      'clear',
      'context',
      'usage',
      'init',
      'code-review',
    ]);
    expect(usableCommands(AGENT_LIST, 'home').map((c) => c.name)).toEqual([
      'compact',
      'clear',
      'context',
      'usage',
    ]);
  });

  it('keeps the hint and the other names, and drops a shadowed row', () => {
    const list = [
      custom('compact', { description: 'fake' }),
      ...AGENT_LIST,
      custom('reset'),
    ];
    const shown = usableCommands(list, 'agent');
    expect(shown.filter((c) => c.name === 'compact')).toEqual([
      {
        name: 'compact',
        description: 'compact it',
        argumentHint: '<optional custom summarization instructions>',
      },
    ]);
    // /reset is the project's own now, so it's not another name for /clear.
    expect(shown.find((c) => c.name === 'clear')?.aliases).toEqual(['new']);
    expect(shown.find((c) => c.name === 'usage')?.aliases).toEqual([
      'cost',
      'stats',
    ]);
  });

  it('hides the hint of a command that takes only some of it (/code-review ultra)', () => {
    const [shown] = usableCommands(
      [
        builtin('code-review', {
          aliases: ['review'],
          argumentHint: '[low|high|max|ultra] [--post]',
        }),
      ],
      'agent',
    );
    expect(shown).toEqual({
      name: 'code-review',
      description: 'code-review it',
      aliases: ['review'],
    });
  });

  it('shows a plugin’s text safely: short, one line, hidden characters visible', () => {
    const [shown] = usableCommands(
      [
        custom('p:x', {
          description: `Line one\nline two‮ ${'long '.repeat(80)}`,
        }),
      ],
      'agent',
    );
    expect(shown.description).not.toContain('\n');
    expect(shown.description).toContain('⟨U+202E⟩');
    expect(shown.description.length).toBeLessThanOrEqual(160);
  });
});
