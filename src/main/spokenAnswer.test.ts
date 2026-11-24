import { describe, expect, it } from 'vitest';
import { LINES } from './permissions';
import {
  MAX_SPOKEN_CHARS,
  ONLY_CODE,
  detailParts,
  MORE_OFFER,
  finishSpeech,
  speakableSentences,
  summaryLine,
} from './spokenAnswer';

const LONG = [
  '## What I did',
  'I fixed the failing test in **math_utils.py**. The bug was an off-by-one.',
  '',
  '```python',
  'def add(a, b):',
  '    return a + b',
  '```',
  '',
  '- changed `add`',
  '- added a test',
  '',
  'Everything passes now. I did not touch the README. Next, you could add CI. See [the docs](https://example.com).',
].join('\n');

describe('speaking an answer', () => {
  it('reads plain sentences, list items and headings included, without code or markdown', () => {
    const { sentences, hadCode } = speakableSentences(LONG);
    expect(hadCode).toBe(true);
    expect(sentences).toEqual([
      'What I did.',
      'I fixed the failing test in math_utils.py.',
      'The bug was an off-by-one.',
      'changed add.',
      'added a test.',
      'Everything passes now.',
      'I did not touch the README.',
      'Next, you could add CI.',
      'See the docs.',
    ]);
  });

  it("doesn't end a sentence at a file name or an abbreviation", () => {
    expect(
      speakableSentences('I read README.md and e.g. the notes. All good.')
        .sentences,
    ).toEqual(['I read README.md and e.g. the notes.', 'All good.']);
  });

  it('splits the answer into parts of a few sentences, to read on "more"', () => {
    const parts = detailParts(speakableSentences(LONG).sentences);
    expect(parts).toEqual([
      'What I did. I fixed the failing test in math_utils.py. The bug was an off-by-one.',
      'changed add. added a test. Everything passes now.',
      'I did not touch the README. Next, you could add CI. See the docs.',
    ]);
    for (const part of parts)
      expect(part.length).toBeLessThanOrEqual(MAX_SPOKEN_CHARS);
  });
});

describe('what the app says when an agent finishes', () => {
  it('reads a short answer from the agent you are talking to as it is', () => {
    expect(
      finishSpeech(
        'billing',
        'done',
        'All 12 tests pass. Nothing else to do.',
        true,
      ),
    ).toEqual({
      kind: 'say',
      text: 'All 12 tests pass. Nothing else to do.',
      log: false,
    });
  });

  it('summarizes a long one, keeping the whole answer in parts for "more details"', () => {
    const speech = finishSpeech('billing', 'done', LONG, true);
    expect(speech.kind).toBe('summarize');
    if (speech.kind === 'summarize') {
      expect(speech.answer).toBe(LONG);
      expect(speech.parts).toHaveLength(3);
    }
  });

  it('never points at the screen', () => {
    for (const answer of [LONG, '```\ncode only\n```', '', 'Short.'])
      expect(
        JSON.stringify(finishSpeech('billing', 'done', answer, true)),
      ).not.toMatch(/screen/i);
    expect(
      finishSpeech('billing', 'done', '```\ncode only\n```', true),
    ).toMatchObject({ text: ONLY_CODE });
  });

  it('announces any other agent briefly at Home, and an error the same way', () => {
    expect(finishSpeech('billing', 'done', LONG, false)).toEqual({
      kind: 'say',
      text: LINES.finished('billing'),
      log: true,
    });
    for (const focused of [true, false])
      expect(finishSpeech('billing', 'error', undefined, focused)).toEqual({
        kind: 'say',
        text: LINES.failed('billing'),
        tone: 'error',
        log: true,
      });
  });
});

describe('after the summary', () => {
  it('offers the details when there is more to read', () => {
    expect(summaryLine('I fixed the test. All six pass.', true)).toEqual({
      text: `I fixed the test. All six pass. ${MORE_OFFER}`,
      offer: true,
    });
    expect(summaryLine('All six pass.', false)).toEqual({
      text: 'All six pass.',
      offer: false,
    });
  });

  it("doesn't offer them after the agent's own question, so the answer goes to the agent", () => {
    for (const said of [
      'All six pass. Do you want me to add type hints?',
      'Shall I go on? ',
      'Which one: "A or B?"',
    ])
      expect(summaryLine(said, true)).toEqual({ text: said, offer: false });
  });
});
