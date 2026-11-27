// Spoken summaries of long agent answers: a short, tool-less Claude call on
// the app's own login (the fast model), like the orchestrator's session but
// for one reply. The answer is the agent's words (or a web page's): the call
// has no tools, so the worst a strange answer can do is make the summary
// odd. It is said through the same echo checks as everything else.
import type { QueryFn } from './agentManager';
import {
  checkAccount,
  cleanEnv,
  paidSettings,
  settingsFiles,
  userMessage,
} from './sdk';
import { MAX_SPOKEN_CHARS, speakableSentences } from './spokenAnswer';

const PROMPT = `You turn a coding agent's written answer into what a voice assistant says out loud to the user, who may be away from the screen and only listening.
Write 1 to 3 short, plain sentences: what was done or found, and anything the user needs to decide or do. No markdown, lists, code, file paths or links unless one is essential. Never mention a screen, the chat or the text. Reply with those sentences only.

The answer:
`;
const MAX_ANSWER_CHARS = 12_000;
const TIMEOUT_MS = 20_000;

export class Summarizer {
  constructor(
    private queryFn: QueryFn,
    private claudeConfigDir?: string,
    private model = 'haiku',
    // Settings that would bill something other than the user's subscription.
    private billing: () => string | undefined = () =>
      paidSettings(settingsFiles(undefined, undefined, claudeConfigDir)),
  ) {}

  // The summary, or undefined if it couldn't be made in time.
  async summarize(answer: string): Promise<string | undefined> {
    if (this.billing()) return undefined;
    async function* prompt() {
      yield userMessage(PROMPT + answer.slice(0, MAX_ANSWER_CHARS), false);
    }
    let session: ReturnType<QueryFn> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      session = this.queryFn({
        prompt: prompt(),
        options: {
          model: this.model,
          env: cleanEnv(
            process.env,
            this.claudeConfigDir
              ? { claudeConfigDir: this.claudeConfigDir }
              : undefined,
          ),
          tools: [],
          settingSources: [],
          strictMcpConfig: true,
          permissionMode: 'default',
          persistSession: false,
          maxTurns: 1,
        },
      });
      const run = session;
      const read = (async () => {
        if (await checkAccount(run)) return undefined;
        for await (const message of run) {
          if (message.type !== 'result') continue;
          return message.subtype === 'success' && !message.is_error
            ? message.result
            : undefined;
        }
        return undefined;
      })();
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), TIMEOUT_MS);
      });
      const text = await Promise.race([read, late]);
      return text ? spokenSummary(text) : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      session?.close();
    }
  }
}

// The model's summary as it may be said: plain sentences, at most a few.
export function spokenSummary(text: string): string | undefined {
  const { sentences } = speakableSentences(text);
  let out = '';
  for (const sentence of sentences.slice(0, 3)) {
    const next = out ? `${out} ${sentence}` : sentence;
    if (out && next.length > MAX_SPOKEN_CHARS) break;
    out = next;
  }
  return out || undefined;
}
