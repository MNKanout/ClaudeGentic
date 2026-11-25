// Slash commands (/compact, a plugin's /jobagento:find-and-apply) the user
// may run from the chat box, and only from there.
//
// A message whose text starts with "/" runs that command in a Claude Code
// session. So every other message an agent or the orchestrator gets goes as
// plain text (userMessage in sdk.ts): the orchestrator's tasks and
// follow-ups, a lead's report, spoken turns, anything a model wrote. Only
// the chat box's own command request (main.ts, run-command) builds one that
// runs (commandMessage), after the checks here.
//
// What may run:
// - Claude Code's own (built-in) commands only from a short list of safe
//   ones: conversation commands, and a few prompts that work like a task
//   (each tool call they lead to asks as usual). Anything that could widen
//   the folder lock, change permissions, settings, the model or tool
//   servers, sign in or out, install things, reach outside the folder or
//   keep running on its own is never sent. Nor is a safe one with words
//   that would do that (/code-review ultra).
// - Commands and skills of the agent's own (its project's .claude/commands,
//   an allowed plugin's): they are prompts, and run under the usual checks.
//   Plugins come from the session, which only loads the ones the user
//   allowed for agents.
// - At Home only a few conversation commands: the orchestrator has no
//   files and no plugins.
// A name on the blocked list is refused even when a project or a plugin
// defines a command by it: the project's commands are files an agent can
// write.
import type { SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import type { SlashCommandView } from '../shared/types';
import { visible } from './permissions';

export type CommandScope = 'agent' | 'home';

// What a built-in does when run. local: Claude Code answers it itself
// (/compact, /context): not a piece of the agent's work, so nothing is
// reported up or read out for it.
type Rule = { local: boolean };

// The built-ins an agent may run.
const AGENT_BUILTINS = new Map<string, Rule>([
  ['compact', { local: true }],
  ['clear', { local: true }],
  ['context', { local: true }],
  // Aliases cost and stats.
  ['usage', { local: true }],
  ['recap', { local: true }],
  // Prompts: the agent works on them like on a task, in its folder.
  ['init', { local: false }],
  // Alias review.
  ['code-review', { local: false }],
  ['security-review', { local: false }],
  ['simplify', { local: false }],
]);

// Words a built-in may not be given here, as Claude Code reads its text.
// /code-review (and /review): "ultra" starts a review in the cloud, which
// Claude Code runs itself (it calls git and gh on the folder and uploads
// the repo), past the app's checks; --post and --comment post to the PR
// from the user's GitHub account; --fix goes with them. A level ("high")
// or a target stays: the agent reviews in its folder, under the usual
// checks.
const REFUSED_WORDS = new Map<string, ReadonlySet<string>>([
  ['code-review', new Set(['ultra', '--post', '--comment', '--fix'])],
]);

// At Home: conversation commands that touch no files and no plugins.
const HOME_BUILTINS = new Map<string, Rule>([
  ['compact', { local: true }],
  ['clear', { local: true }],
  ['context', { local: true }],
  ['usage', { local: true }],
]);

// Never sent, whoever defines a command by the name: they could widen the
// folder lock, change permissions, settings, the model or tool servers,
// sign in or out, install things, reach other sessions or folders, or keep
// running on their own. (Built-ins off the lists above are refused anyway.)
const BLOCKED = new Set([
  'add-dir',
  'agents',
  'allowed-tools',
  'auto-mode-setup',
  'autocompact',
  'batch',
  'bug',
  'config',
  'debug',
  'design',
  'design-consent',
  'design-revoke',
  'design-sync',
  'doctor',
  'checkup',
  'effort',
  'exit',
  'fast',
  'feedback',
  'fewer-permission-prompts',
  'goal',
  'heapdump',
  'hooks',
  'ide',
  'insights',
  'install-github-app',
  'install-slack-app',
  'list-agents',
  'peers',
  'login',
  'logout',
  'loop',
  'proactive',
  'marketplace',
  'mcp',
  'memory',
  'migrate-installer',
  'model',
  'output-style',
  'permissions',
  'plugin',
  'plugin-authoring',
  'plugins',
  'privacy-settings',
  'reload-plugins',
  'reload-skills',
  'remote-env',
  'resume',
  'sandbox',
  'settings',
  'statusline',
  'team-onboarding',
  'teleport',
  'terminal-setup',
  // /code-review ultra's own command: a project's ultrareview.md must not
  // make it look allowed.
  'ultrareview',
  'update-config',
  'upgrade',
]);

// A command name as Claude Code writes them: letters, digits, "-", "_",
// "." and ":" (a plugin's "jobagento:find-and-apply"). Nothing else is
// ever sent after a slash.
const NAME = /^[A-Za-z0-9][\w.:-]{0,99}$/;

// The longest text after a command's name.
export const MAX_COMMAND_ARGS = 2000;

const MAX_DESCRIPTION = 160;
const MAX_HINT = 80;

// The run-command request from the window: a command name, and the text
// after it on one line. undefined: not a valid request.
export function commandRequest(
  name: unknown,
  args: unknown,
): { name: string; args: string } | undefined {
  if (typeof name !== 'string' || typeof args !== 'string') return undefined;
  if (!NAME.test(name) || args.length > MAX_COMMAND_ARGS) return undefined;
  // The chat box is one line: a line break or another control character
  // was not typed there.
  if (/\p{Cc}/u.test(args)) return undefined;
  return { name, args: args.trim() };
}

// The row "/typed" runs, the way Claude Code picks it: a built-in by that
// name, else another command by that name, else one that has it as an
// alias.
function rowFor(
  list: readonly SlashCommand[],
  typed: string,
): SlashCommand | undefined {
  const key = typed.toLowerCase();
  const named = list.filter((c) => c.name.toLowerCase() === key);
  return (
    named.find((c) => c.builtin) ??
    named[0] ??
    list.find((c) => c.aliases?.some((a) => a.toLowerCase() === key))
  );
}

// Whether the user may run `row` (typed as `typed`) here.
function verdict(
  row: SlashCommand,
  typed: string,
  scope: CommandScope,
): { name: string; local: boolean } | { error: string } {
  const refused = {
    error: `/${typed} can't be used in this app: it could change what the agent may do or reach.`,
  };
  if (
    !NAME.test(row.name) ||
    BLOCKED.has(typed.toLowerCase()) ||
    BLOCKED.has(row.name.toLowerCase())
  )
    return refused;
  if (row.builtin) {
    const rule = (scope === 'home' ? HOME_BUILTINS : AGENT_BUILTINS).get(
      row.name,
    );
    if (!rule) return scope === 'home' ? { error: homeOnly(typed) } : refused;
    return { name: row.name, local: rule.local };
  }
  // A project's or plugin's own command: at Home there are none (it has no
  // files and no plugins).
  if (scope === 'home') return { error: homeOnly(typed) };
  return { name: row.name, local: false };
}

const homeOnly = (typed: string) =>
  `/${typed} isn't available at Home. Here you can use /compact, /clear, /context and /usage; pick a project or chat for its own commands.`;

// The command the user typed, and the text after it, checked against the
// session's own list (as it is now) and what the app allows here: its
// exact name, and whether Claude Code answers it itself. Or why it can't
// run.
export function resolveCommand(
  list: readonly SlashCommand[],
  scope: CommandScope,
  typed: string,
  args: string,
): { name: string; local: boolean } | { error: string } {
  const row = rowFor(list, typed);
  if (!row) return { error: `There's no /${typed} here.` };
  const found = verdict(row, typed, scope);
  if ('error' in found) return found;
  // In any place and any case: Claude Code matches them loosely.
  const refused = REFUSED_WORDS.get(row.name);
  const word = args.split(/\s+/).find((w) => refused?.has(w.toLowerCase()));
  if (word)
    return {
      error: `/${typed} can't take ${word} in this app. Run it without ultra, --post, --comment or --fix: the cloud review and posting to the PR go past the app's checks.`,
    };
  return found;
}

// The commands the chat box offers here: each one the user may run, as the
// row that /name really runs, with its text made safe to show (a plugin
// wrote it).
export function usableCommands(
  list: readonly SlashCommand[],
  scope: CommandScope,
): SlashCommandView[] {
  const out: SlashCommandView[] = [];
  const seen = new Set<string>();
  for (const row of list) {
    const key = row.name.toLowerCase();
    if (seen.has(key) || rowFor(list, row.name) !== row) continue;
    seen.add(key);
    if ('error' in verdict(row, row.name, scope)) continue;
    const aliases = (row.aliases ?? []).filter(
      (a) =>
        NAME.test(a) &&
        !BLOCKED.has(a.toLowerCase()) &&
        rowFor(list, a) === row,
    );
    // Not for a command that takes only some of what its hint offers
    // (/code-review's offers "ultra").
    const hint = REFUSED_WORDS.has(row.name)
      ? ''
      : clean(row.argumentHint ?? '', MAX_HINT);
    out.push({
      name: row.name,
      description: clean(row.description ?? '', MAX_DESCRIPTION),
      ...(hint ? { argumentHint: hint } : {}),
      ...(aliases.length ? { aliases } : {}),
    });
  }
  return out;
}

function clean(text: string, max: number): string {
  const flat = visible(String(text).replace(/\s+/g, ' ').trim());
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
