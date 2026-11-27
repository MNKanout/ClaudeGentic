// The chat box's slash command menu: typing "/" at the start lists the
// commands of whom it talks to (its running agent's, or Home's), filtered
// as the user types. Up and Down move, Enter or Tab pick, Escape closes;
// a click picks too. Picking fills the box with "/name "; sending it runs
// the command. Main decides what may run: the window only lists what main
// sent it, and main checks every command again.
import type { AgentStatus, SlashCommandView } from '../shared/types';

// The draft as a command: "/name" and the text after it. undefined: not
// a command ("/Users/me/notes.txt is wrong" is a path, sent as text).
export function parseCommand(
  draft: string,
): { name: string; args: string } | undefined {
  const match = /^\/([A-Za-z0-9][\w.:-]*)(?:\s+(.*))?$/s.exec(draft.trimEnd());
  return match ? { name: match[1], args: match[2] ?? '' } : undefined;
}

// The command sending the draft runs, if any. Only one the list has (by
// name or another name for it): "/tmp is full, clean it" goes as text
// instead of being refused and lost. With no list yet (it is loading, or
// no agent runs), a command still goes, so main says why it can't run,
// and no lead is started with "/compact" as its task.
export function commandToRun(
  draft: string,
  commands: readonly SlashCommandView[] | undefined,
): { name: string; args: string } | undefined {
  const command = parseCommand(draft);
  if (!command || !commands) return command;
  const typed = command.name.toLowerCase();
  return commands.some((c) => names(c).includes(typed)) ? command : undefined;
}

// What the user typed after "/" while still typing a command's name
// (maybe nothing yet). undefined: the menu isn't for this draft.
export function menuQuery(draft: string): string | undefined {
  return /^\/([\w.:-]*)$/.exec(draft)?.[1];
}

const names = (command: SlashCommandView) =>
  [command.name, ...(command.aliases ?? [])].map((n) => n.toLowerCase());

// The commands that match what was typed: the one named exactly that (or
// with it as another name) first, so Enter runs a name typed in full even
// when a longer one comes first in the list ("/init" before "/init-db");
// then those whose name starts with it, then those that have it anywhere
// ("hello" finds "myplugin:hello").
export function filterCommands(
  commands: readonly SlashCommandView[],
  query: string,
): SlashCommandView[] {
  const q = query.toLowerCase();
  if (!q) return [...commands];
  const exact = commands.filter((c) => names(c).includes(q));
  const starts = commands.filter(
    (c) => !exact.includes(c) && names(c).some((n) => n.startsWith(q)),
  );
  const has = commands.filter(
    (c) =>
      !exact.includes(c) &&
      !starts.includes(c) &&
      names(c).some((n) => n.includes(q)),
  );
  return [...exact, ...starts, ...has];
}

export type MenuAction =
  // Highlight another command.
  | { kind: 'move'; index: number }
  // Fill the box with it.
  | { kind: 'pick'; index: number }
  // Let Enter send the box as it is: the command is typed in full.
  | { kind: 'send' }
  | { kind: 'close' }
  // Not the menu's key: it does what it always does.
  | { kind: 'none' };

// What a key does while the menu is open, with `active` highlighted among
// `items`, for the name typed so far (`query`).
export function menuKey(
  key: string,
  active: number,
  items: readonly SlashCommandView[],
  query: string,
): MenuAction {
  const count = items.length;
  switch (key) {
    case 'ArrowDown':
      return count ? { kind: 'move', index: (active + 1) % count } : none;
    case 'ArrowUp':
      return count
        ? { kind: 'move', index: (active - 1 + count) % count }
        : none;
    case 'Tab':
      return count ? { kind: 'pick', index: active } : none;
    case 'Enter':
      // With nothing to pick, Enter sends, and main says why it can't run.
      if (!count) return none;
      // Typed in full ("/compact"): Enter runs it, as in Claude Code.
      if (names(items[active]).includes(query.toLowerCase()))
        return { kind: 'send' };
      return { kind: 'pick', index: active };
    case 'Escape':
      return { kind: 'close' };
  }
  return none;
}
const none: MenuAction = { kind: 'none' };

// The line the menu shows above its list, if any: why there are no
// commands yet, or that the agent is busy.
export function menuHint(props: {
  // undefined: main sent none (no agent runs, or they aren't listed yet).
  commands?: readonly SlashCommandView[];
  matches: number;
  query: string;
  // The project or agent picked, if any (undefined: Home).
  target?: string;
  // Its running agent, if one runs.
  agent?: { name: string; status: AgentStatus; helpersWorking?: boolean };
}): string | undefined {
  const { agent } = props;
  if (props.target && !agent)
    return `Start ${props.target} first: send it a message, then its commands show here.`;
  if (!props.commands) return 'Loading commands…';
  if (agent && (agent.status !== 'idle' || agent.helpersWorking))
    return `${agent.name} is working. Its commands run once it's done.`;
  if (!props.matches)
    return props.query
      ? `No command matches /${props.query}.`
      : 'No commands here.';
  return undefined;
}

// The menu itself, above the chat box. The box keeps the focus (it points
// at the highlighted option with aria-activedescendant).
export function SlashMenu(props: {
  id: string;
  items: readonly SlashCommandView[];
  active: number;
  hint?: string;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
}) {
  return (
    <div className="slash-menu" data-testid="slash-menu">
      {props.hint && (
        <p className="slash-menu-hint" role="status">
          {props.hint}
        </p>
      )}
      {props.items.length > 0 && (
        <ul
          className="slash-menu-list"
          role="listbox"
          id={props.id}
          aria-label="Commands"
        >
          {props.items.map((command, i) => (
            <li
              key={command.name}
              id={`${props.id}-${i}`}
              role="option"
              aria-selected={i === props.active}
              className={`slash-option${i === props.active ? ' active' : ''}`}
              // Keep the focus in the chat box.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => props.onPick(i)}
              onMouseEnter={() => props.onHover(i)}
              data-testid={`slash-option-${command.name}`}
            >
              <span className="slash-option-name">
                /{command.name}
                {command.argumentHint && (
                  <span className="slash-option-hint">
                    {' '}
                    {command.argumentHint}
                  </span>
                )}
              </span>
              {command.description && (
                <span className="slash-option-desc">{command.description}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
