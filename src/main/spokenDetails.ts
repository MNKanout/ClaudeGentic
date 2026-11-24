// "Do you want more details?" after a long answer was summarized aloud: the
// user's next spoken turn to that agent answers it. Yes reads the answer's
// next part (and asks again while there's more), no ends it, and anything
// else is a message for the agent as usual (the offer is dropped).
import { normalise } from './permissions';
import { MORE_NEXT } from './spokenAnswer';

const YES =
  /^(yes|yeah|yep|yup|sure|ok|okay|go on|go ahead|tell me|tell me more|more|more details|continue|keep going|read on|read more|read it|details|the details|i do|yes please)$/;
const NO =
  /^(no|nope|nah|stop|skip|skip it|never mind|nevermind|that's fine|that's enough|that's ok|that's okay|that's all|i'm good|no thanks|no thank you|not now)$/;

// An offer that isn't answered soon isn't one any more.
const OFFER_MS = 3 * 60_000;

export class SpokenDetails {
  private pending?: {
    target: string;
    parts: string[];
    next: number;
    at: number;
  };

  constructor(private now: () => number = Date.now) {}

  // After the summary of an answer from `target`: its `parts`, read from
  // `next` on.
  offer(target: string, parts: string[], next = 0): void {
    this.pending =
      next < parts.length ? { target, parts, next, at: this.now() } : undefined;
  }

  clear(): void {
    this.pending = undefined;
  }

  // The user said `text` while talking to `target`. The line to say if it
  // answers the offer; undefined if it's a message for the agent.
  answer(target: string, text: string): string | undefined {
    const offer = this.pending;
    this.pending = undefined;
    if (!offer || offer.target !== target || this.now() - offer.at > OFFER_MS)
      return undefined;
    const words = normalise(text).replace(/^(um|uh|well|oh) /, '');
    if (NO.test(words)) return 'Okay.';
    if (!YES.test(words)) return undefined;
    const part = offer.parts[offer.next];
    if (offer.next + 1 < offer.parts.length) {
      this.pending = { ...offer, next: offer.next + 1, at: this.now() };
      return `${part} ${MORE_NEXT}`;
    }
    return part;
  }
}
