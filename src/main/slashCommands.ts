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
//   ones: conversation commands that Claude Code answers itself. Anything
//   that could widen the folder lock, change permissions, settings, the
//   model or tool servers, sign in or out, install things, reach outside
//   the folder or keep running on its own is never sent. Nor are the
//   built-in prompts such as /code-review, /security-review or /init:
//   Claude Code may run git in the folder itself for them, outside the
//   folder guard, and the app never runs git in a folder an agent can
//   write.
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
  // A one-line summary of the session, from the model.
  ['recap', { local: true }],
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
  // Claude Code's cloud review (it uploads the repo itself): a project's
  // ultrareview.md must not stand in for it either.
  'ultrareview',
  'update-config',
  'upgrade',
]);

// Claude Code's built-in prompts the app keeps from agents: Claude Code may
// run git in the folder itself for them, outside the folder guard.
const GIT_PROMPTS = new Set([
  'init',
  'code-review',
  'review',
  'security-review',
  'simplify',
]);

// Whether an agent may load `skill` with its Skill tool. The model can call
// a built-in prompt that way on its own (Skill "init"), so the guard checks
// the same names the chat box refuses. A plugin's or the project's own skill
// passes, unless it borrows one of those names (an agent can write those
// files).
export function skillRefused(skill: unknown): boolean {
  if (typeof skill !== 'string') return false;
  const name = skill.trim().replace(/^\//, '').toLowerCase();
  return BLOCKED.has(name) || GIT_PROMPTS.has(name);
}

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

// The command the user typed, checked against the session's own list (as
// it is now) and what the app allows here: its exact name, and whether
// Claude Code answers it itself. Or why it can't run.
export function resolveCommand(
  list: readonly SlashCommand[],
  scope: CommandScope,
  typed: string,
): { name: string; local: boolean } | { error: string } {
  const row = rowFor(list, typed);
  if (!row) return { error: `There's no /${typed} here.` };
  return verdict(row, typed, scope);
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
    const hint = clean(row.argumentHint ?? '', MAX_HINT);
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
