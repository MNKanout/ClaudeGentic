// What the app says when an agent finishes. The agent the user is talking to
// (picked in the sidebar, or its project picked) answers them itself: a
// short answer is read as it is; a long one is summarized in a few spoken
// sentences, followed by "Do you want more details?" (spokenDetails.ts reads
// the rest, part by part, on a yes). It never points at the screen: the
// user may not be looking. Any other agent gets the short "billing is done."
// announcement. Everything goes through the same echo checks as the rest of
// what the app says (commands.ts), so the app's own voice coming back
// through the microphone can't approve anything.
import type { Outcome } from './agentManager';
import { LINES } from './permissions';

// What a short answer is: read as it is.
export const MAX_SPOKEN_SENTENCES = 3;
export const MAX_SPOKEN_CHARS = 400;
export const MORE_OFFER = 'Do you want more details?';
export const MORE_NEXT = 'Want more?';
export const ONLY_CODE =
  'Done. The answer is code, which doesn’t read well aloud.';

// An answer as plain spoken sentences: markdown marks dropped, list items
// and table rows read as sentences, links as "a link", code left out.
export function speakableSentences(text: string): {
  sentences: string[];
  hadCode: boolean;
} {
  let hadCode = false;
  const withoutCode = text.replace(/```[\s\S]*?(```|$)/g, () => {
    hadCode = true;
    return '\n';
  });
  const lines: string[] = [];
  for (const raw of withoutCode.split('\n')) {
    let line = raw.trim();
    if (!line) continue;
    // A table's divider row says nothing.
    if (/^\|?[\s:|-]+\|?$/.test(line)) continue;
    line = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^([-*+•]|\d+[.)])\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/^\||\|$/g, '')
      .replace(/\s*\|\s*/g, ', ');
    // A heading or list item without its own full stop still ends here.
    if (!/[.!?:]$/.test(line)) line += '.';
    lines.push(line);
  }
  // Each line ends a sentence; inside one, a sentence ends at punctuation,
  // a space, then a capital or digit (so "README.md" or "e.g. this" don't).
  const sentences = lines.flatMap((line) => {
    const plain = line
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // [text](link): the text
      .replace(/https?:\/\/\S+/g, 'a link')
      .replace(/\*\*|__|`/g, '')
      .replace(/(^|\s)\*([^*\s][^*]*)\*(?=\s|[.,!?]|$)/g, '$1$2')
      .replace(/\s+/g, ' ')
      .trim();
    return plain
      ? plain.split(/(?<=[.!?:])\s+(?=["'(]?[A-Z0-9])/).map(clip)
      : [];
  });
  return { sentences, hadCode };
}

// One very long sentence, cut at a word.
function clip(sentence: string): string {
  if (sentence.length <= MAX_SPOKEN_CHARS) return sentence;
  const head = sentence.slice(0, MAX_SPOKEN_CHARS);
  const space = head.lastIndexOf(' ');
  return `${(space > 0 ? head.slice(0, space) : head).replace(/[,;:]$/, '')}…`;
}

// The answer in parts of a few sentences, read one at a time on "more".
export function detailParts(sentences: string[]): string[] {
  const parts: string[] = [];
  let part = '';
  let count = 0;
  for (const sentence of sentences) {
    const next = part ? `${part} ${sentence}` : sentence;
    if (
      part &&
      (count >= MAX_SPOKEN_SENTENCES || next.length > MAX_SPOKEN_CHARS)
    ) {
      parts.push(part);
      part = sentence;
      count = 1;
    } else {
      part = next;
      count++;
    }
  }
  if (part) parts.push(part);
  return parts;
}

export type FinishSpeech =
  // Say this (and write it at Home, when `log`).
  | { kind: 'say'; text: string; tone?: 'error'; log: boolean }
  // Summarize this long answer, say the summary and offer `parts`.
  | { kind: 'summarize'; answer: string; parts: string[] };

// What to say when agent `id` finishes. `focused`: the user is talking to
// this agent (it, or its project, is picked). Its answer belongs to its own
// conversation, which the chat pane shows, so it isn't written at Home.
export function finishSpeech(
  id: string,
  outcome: Outcome,
  answer: string | undefined,
  focused: boolean,
): FinishSpeech {
  if (outcome !== 'done')
    return { kind: 'say', text: LINES.failed(id), tone: 'error', log: true };
  if (!focused) return { kind: 'say', text: LINES.finished(id), log: true };
  const { sentences, hadCode } = speakableSentences(answer ?? '');
  if (sentences.length === 0)
    return {
      kind: 'say',
      text: hadCode ? ONLY_CODE : 'Done.',
      log: false,
    };
  const whole = sentences.join(' ');
  if (
    sentences.length <= MAX_SPOKEN_SENTENCES &&
    whole.length <= MAX_SPOKEN_CHARS
  )
    return { kind: 'say', text: whole, log: false };
  return {
    kind: 'summarize',
    answer: answer ?? '',
    parts: detailParts(sentences),
  };
}

// What to say after summarizing (or, without a summary, the answer's first
// part), and whether to offer the rest. When it ends with the agent's own
// question, the user's answer belongs to the agent: no offer of details,
// which would make a "yes" ambiguous.
export function summaryLine(
  said: string,
  moreLeft: boolean,
): { text: string; offer: boolean } {
  const offer = moreLeft && !/\?["')\]]*$/.test(said.trim());
  return { text: offer ? `${said} ${MORE_OFFER}` : said, offer };
}
