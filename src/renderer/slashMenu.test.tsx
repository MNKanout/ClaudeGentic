import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SlashCommandView } from '../shared/types';
import {
  SlashMenu,
  commandToRun,
  filterCommands,
  menuHint,
  menuKey,
  menuQuery,
  parseCommand,
} from './slashMenu';
import { Transcript } from './Transcript';

const COMMANDS: SlashCommandView[] = [
  { name: 'compact', description: 'Free up context', argumentHint: '<how>' },
  { name: 'context', description: 'Show context usage' },
  { name: 'usage', description: 'Show cost', aliases: ['cost', 'stats'] },
  { name: 'code-review', description: 'Review the diff', aliases: ['review'] },
  { name: 'fakeplug:hello', description: '(fakeplug) Say hello' },
];
const names = (list: SlashCommandView[]) => list.map((c) => c.name);

describe('the chat box draft as a command', () => {
  it('reads "/name" and the text after it', () => {
    expect(parseCommand('/compact')).toEqual({ name: 'compact', args: '' });
    expect(parseCommand('/compact keep the plan  ')).toEqual({
      name: 'compact',
      args: 'keep the plan',
    });
    expect(parseCommand('/fakeplug:hello Ana')).toEqual({
      name: 'fakeplug:hello',
      args: 'Ana',
    });
  });

  it('leaves text that only starts with a slash as text', () => {
    for (const draft of [
      'compact',
      ' /compact',
      '/',
      '/ compact',
      '/Users/me/notes.txt is wrong',
      '/etc/hosts',
      '//compact',
    ])
      expect(parseCommand(draft)).toBeUndefined();
  });

  it('runs it only when the list has that name: other text goes as text', () => {
    expect(commandToRun('/compact keep it', COMMANDS)).toEqual({
      name: 'compact',
      args: 'keep it',
    });
    // By another name, in any case.
    expect(commandToRun('/COST', COMMANDS)).toEqual({ name: 'COST', args: '' });
    // Not a command here: sent as the user wrote it, not lost.
    expect(commandToRun('/tmp is full, can you clean it?', COMMANDS)).toBe(
      undefined,
    );
    expect(commandToRun('/model opus', COMMANDS)).toBeUndefined();
    expect(commandToRun('hello', COMMANDS)).toBeUndefined();
    // No list yet: main says why it can't run (and starts no lead with it).
    expect(commandToRun('/compact', undefined)).toEqual({
      name: 'compact',
      args: '',
    });
  });

  it('opens the menu only while the name is typed', () => {
    expect(menuQuery('/')).toBe('');
    expect(menuQuery('/com')).toBe('com');
    expect(menuQuery('/fakeplug:he')).toBe('fakeplug:he');
    expect(menuQuery('/compact ')).toBeUndefined();
    expect(menuQuery('hello /com')).toBeUndefined();
    expect(menuQuery('/Users/me')).toBeUndefined();
  });
});

describe('filterCommands', () => {
  it('shows everything for a bare slash', () => {
    expect(names(filterCommands(COMMANDS, ''))).toEqual(names(COMMANDS));
  });

  it('puts names that start with the text first, then the rest that have it', () => {
    expect(names(filterCommands(COMMANDS, 'co'))).toEqual([
      'compact',
      'context',
      'usage', // through "cost"
      'code-review',
    ]);
    expect(names(filterCommands(COMMANDS, 'REV'))).toEqual(['code-review']);
    expect(names(filterCommands(COMMANDS, 'hello'))).toEqual([
      'fakeplug:hello',
    ]);
    expect(filterCommands(COMMANDS, 'zzz')).toEqual([]);
  });

  it('puts the name typed in full first, so Enter runs it', () => {
    // A project's commands come before the built-ins in the session's list.
    const list: SlashCommandView[] = [
      { name: 'init-db', description: 'Seed the database' },
      { name: 'review-pr', description: 'Review a PR' },
      ...COMMANDS,
      { name: 'init', description: 'Write CLAUDE.md' },
    ];
    const init = filterCommands(list, 'init');
    expect(names(init)).toEqual(['init', 'init-db']);
    expect(menuKey('Enter', 0, init, 'init')).toEqual({ kind: 'send' });
    // Another name for it counts as its name.
    expect(names(filterCommands(list, 'review'))).toEqual([
      'code-review',
      'review-pr',
    ]);
  });
});

describe('menuKey', () => {
  const items = filterCommands(COMMANDS, 'co');

  it('moves with Up and Down, round the ends', () => {
    expect(menuKey('ArrowDown', 0, items, 'co')).toEqual({
      kind: 'move',
      index: 1,
    });
    expect(menuKey('ArrowDown', 3, items, 'co')).toEqual({
      kind: 'move',
      index: 0,
    });
    expect(menuKey('ArrowUp', 0, items, 'co')).toEqual({
      kind: 'move',
      index: 3,
    });
  });

  it('picks with Tab or Enter, and Enter runs a name typed in full', () => {
    expect(menuKey('Tab', 2, items, 'co')).toEqual({ kind: 'pick', index: 2 });
    expect(menuKey('Enter', 1, items, 'co')).toEqual({
      kind: 'pick',
      index: 1,
    });
    const full = filterCommands(COMMANDS, 'compact');
    expect(menuKey('Enter', 0, full, 'compact')).toEqual({ kind: 'send' });
    // Another name for it counts too.
    expect(
      menuKey('Enter', 0, filterCommands(COMMANDS, 'cost'), 'cost'),
    ).toEqual({ kind: 'send' });
  });

  it('closes on Escape, and leaves other keys (and an empty list) alone', () => {
    expect(menuKey('Escape', 0, items, 'co')).toEqual({ kind: 'close' });
    expect(menuKey('a', 0, items, 'co')).toEqual({ kind: 'none' });
    for (const key of ['ArrowDown', 'ArrowUp', 'Tab', 'Enter'])
      expect(menuKey(key, 0, [], 'zzz')).toEqual({ kind: 'none' });
  });
});

describe('menuHint', () => {
  const idle = { name: 'Whirly', status: 'idle' as const };

  it('says to start the agent first when none runs for the target', () => {
    expect(
      menuHint({
        commands: undefined,
        matches: 0,
        query: '',
        target: 'billing',
      }),
    ).toBe(
      'Start billing first: send it a message, then its commands show here.',
    );
  });

  it('says when the list is loading, the agent is busy, or nothing matches', () => {
    expect(menuHint({ matches: 0, query: '' })).toBe('Loading commands…');
    expect(
      menuHint({
        commands: COMMANDS,
        matches: 5,
        query: '',
        target: 'billing',
        agent: { ...idle, status: 'working' },
      }),
    ).toBe("Whirly is working. Its commands run once it's done.");
    expect(
      menuHint({
        commands: COMMANDS,
        matches: 5,
        query: '',
        target: 'billing',
        agent: { ...idle, helpersWorking: true },
      }),
    ).toMatch(/is working/);
    expect(
      menuHint({
        commands: COMMANDS,
        matches: 0,
        query: 'zz',
        target: 'b',
        agent: idle,
      }),
    ).toBe('No command matches /zz.');
    expect(
      menuHint({
        commands: COMMANDS,
        matches: 5,
        query: '',
        target: 'b',
        agent: idle,
      }),
    ).toBeUndefined();
    // Home: no target, the orchestrator's own list.
    expect(
      menuHint({ commands: COMMANDS, matches: 2, query: 'c' }),
    ).toBeUndefined();
  });
});

describe('SlashMenu', () => {
  it('is a listbox of options, the highlighted one selected', () => {
    const html = renderToStaticMarkup(
      <SlashMenu
        id="m"
        items={COMMANDS.slice(0, 3)}
        active={1}
        onPick={() => {}}
        onHover={() => {}}
      />,
    );
    expect(html).toContain('role="listbox" id="m" aria-label="Commands"');
    expect(html.match(/role="option"/g)).toHaveLength(3);
    expect(html).toMatch(
      /id="m-1" role="option" aria-selected="true" class="slash-option active"/,
    );
    expect(html).toMatch(/id="m-0" role="option" aria-selected="false"/);
    expect(html).toContain(
      '/compact<span class="slash-option-hint"> &lt;how&gt;</span>',
    );
    expect(html).toContain('Show context usage');
    expect(html).not.toContain('role="status"');
  });

  it('shows only its line when there is nothing to pick', () => {
    const html = renderToStaticMarkup(
      <SlashMenu
        id="m"
        items={[]}
        active={0}
        hint="Start billing first: send it a message, then its commands show here."
        onPick={() => {}}
        onHover={() => {}}
      />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('Start billing first');
    expect(html).not.toContain('role="listbox"');
  });
});

describe('the chat box with commands', () => {
  it('is a combobox that points at nothing while the menu is closed', () => {
    const html = renderToStaticMarkup(
      <Transcript
        entries={[]}
        busy={false}
        availableModels={[]}
        commands={COMMANDS}
        onSend={() => {}}
        onCommand={() => {}}
      />,
    );
    expect(html).toMatch(
      /<input role="combobox" aria-autocomplete="list" aria-expanded="false"[^>]*data-testid="composer-input"/,
    );
    expect(html).not.toContain('aria-activedescendant');
    expect(html).not.toContain('slash-menu');
  });
});
