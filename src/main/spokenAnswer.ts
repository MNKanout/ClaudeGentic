// What the app says when an agent finishes. The agent the user is talking to
// (picked in the sidebar, or its project picked) answers them itself: its
// answer is read out, like a conversation. Any other agent gets the short
// "billing is done." announcement. Either way the words go through the same
// echo checks as everything else the app says (commands.ts), so the app's
// own voice coming back through the microphone can't approve anything.
import type { Outcome } from './agentManager';
import { LINES } from './permissions';

// A spoken answer is a few plain sentences; the chat pane has all of it.
export const MAX_SPOKEN_SENTENCES = 3;
export const MAX_SPOKEN_CHARS = 400;
export const REST_ON_SCREEN = 'The rest is on screen.';
export const ANSWER_ON_SCREEN = 'Done. The answer is on screen.';

// The agent's answer as said aloud: its plain sentences only. Code, lists,
// tables and quotes are left for the screen, and a long answer is cut short;
// when anything is left out it says the rest is on screen.
export function spokenAnswer(text: string): string {
  let cut = false;
  const withoutCode = text.replace(/```[\s\S]*?(```|$)/g, () => {
    cut = true;
    return '\n';
  });
  const kept: string[] = [];
  for (const raw of withoutCode.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    // Headings are labels for the screen, not sentences.
    if (/^#{1,6}\s/.test(line)) continue;
    if (/^([-*+•]|\d+[.)])\s/.test(line) || /^[|>]/.test(line)) {
      cut = true;
      continue;
    }
    kept.push(line);
  }
  const plain = kept
    .join(' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // [text](link): the text
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|\s)\*([^*\s][^*]*)\*(?=\s|[.,!?]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
  // Sentence ends: punctuation, a space, then a capital or digit (so
  // "README.md" or "e.g. this" don't end one).
  const sentences = plain ? plain.split(/(?<=[.!?])\s+(?=["'(]?[A-Z0-9])/) : [];
  let out = '';
  for (const [i, sentence] of sentences.entries()) {
    const next = out ? `${out} ${sentence}` : sentence;
    if (i >= MAX_SPOKEN_SENTENCES || next.length > MAX_SPOKEN_CHARS) {
      cut = true;
      if (!out) out = shorten(sentence);
      break;
    }
    out = next;
  }
  if (!out) return ANSWER_ON_SCREEN;
  return cut ? `${out} ${REST_ON_SCREEN}` : out;
}

// One very long sentence, cut at a word.
function shorten(sentence: string): string {
  const head = sentence.slice(0, MAX_SPOKEN_CHARS);
  const space = head.lastIndexOf(' ');
  return `${(space > 0 ? head.slice(0, space) : head).replace(/[,;:]$/, '')}…`;
}

// What to say when agent `id` finishes, and whether it goes in Home's
// transcript. `focused`: the user is talking to this agent (it, or its
// project, is picked). Its answer belongs to its own conversation, which the
// chat pane shows, so it isn't written at Home.
export function finishSpeech(
  id: string,
  outcome: Outcome,
  answer: string | undefined,
  focused: boolean,
): { text: string; tone?: 'error'; log: boolean } {
  if (outcome !== 'done')
    return { text: LINES.failed(id), tone: 'error', log: true };
  if (focused) return { text: spokenAnswer(answer ?? ''), log: false };
  return { text: LINES.finished(id), log: true };
}
