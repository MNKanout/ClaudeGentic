// Spoken summaries of long agent answers: a short, tool-less Claude call on
// the app's own login (the fast model), like the orchestrator's session but
// for one reply. In Local mode it runs on the local model instead. The
// answer is the agent's words (or a web page's): the call has no tools, so
// the worst a strange answer can do is make the summary odd. It is said
// through the same echo checks as everything else.
import type { QueryFn } from './agentManager';
import {
  type LocalModel,
  checkAccount,
  cleanEnv,
  localModelEnv,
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
// A local model is slower, and LM Studio may still be answering another
// session's request first.
const LOCAL_TIMEOUT_MS = 60_000;

export class Summarizer {
  constructor(
    private queryFn: QueryFn,
    private claudeConfigDir?: string,
    private model = 'haiku',
    // Settings that would bill something other than the user's subscription.
    private billing: () => string | undefined = () =>
      paidSettings(
        settingsFiles(undefined, undefined, claudeConfigDir),
        undefined,
        { local: Boolean(this.local) },
      ),
    // Local mode: the local model (LM Studio, this Mac only) instead.
    private local?: LocalModel,
  ) {}

  // The summary, or undefined if it couldn't be made in time.
  async summarize(answer: string): Promise<string | undefined> {
    if (this.billing()) return undefined;
    // Nothing is sent before the login is checked: Claude Code reads the
    // prompt as soon as it starts.
    let checked!: (ok: boolean) => void;
    const allowed = new Promise<boolean>((resolve) => {
      checked = resolve;
    });
    async function* prompt() {
      if (await allowed)
        yield userMessage(PROMPT + answer.slice(0, MAX_ANSWER_CHARS), false);
    }
    let session: ReturnType<QueryFn> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const local = this.local;
    try {
      const env = cleanEnv(
        process.env,
        this.claudeConfigDir
          ? { claudeConfigDir: this.claudeConfigDir }
          : undefined,
      );
      session = this.queryFn({
        prompt: prompt(),
        options: {
          model: local ? local.model : this.model,
          // Named, so the local model isn't asked to name it first.
          env: local ? localModelEnv(env, local) : env,
          ...(local ? { title: 'Summary' } : {}),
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
        const refused = await checkAccount(run, undefined, {
          local: Boolean(local),
        });
        checked(!refused);
        if (refused) return undefined;
        for await (const message of run) {
          if (message.type !== 'result') continue;
          return message.subtype === 'success' && !message.is_error
            ? message.result
            : undefined;
        }
        return undefined;
      })();
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(
          () => resolve(undefined),
          local ? LOCAL_TIMEOUT_MS : TIMEOUT_MS,
        );
      });
      const text = await Promise.race([read, late]);
      return text ? spokenSummary(text) : undefined;
    } catch {
      return undefined;
    } finally {
      checked(false);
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
