import { describe, expect, it } from 'vitest';
import { LINES } from './permissions';
import {
  ANSWER_ON_SCREEN,
  MAX_SPOKEN_CHARS,
  REST_ON_SCREEN,
  finishSpeech,
  spokenAnswer,
} from './spokenAnswer';

describe('spokenAnswer', () => {
  it('reads a short plain answer as it is', () => {
    expect(spokenAnswer('pong')).toBe('pong');
    expect(spokenAnswer('All 12 tests pass. Nothing else to do.')).toBe(
      'All 12 tests pass. Nothing else to do.',
    );
  });

  it('leaves code, lists and tables for the screen, and says so', () => {
    const answer = [
      '## Summary',
      'I fixed the failing test in **math_utils.py**.',
      '',
      '```python',
      'def add(a, b):',
      '    return a + b',
      '```',
      '',
      '- changed `add`',
      '- added a test',
      '',
      '| file | change |',
      '| --- | --- |',
    ].join('\n');
    expect(spokenAnswer(answer)).toBe(
      `I fixed the failing test in math_utils.py. ${REST_ON_SCREEN}`,
    );
  });

  it('keeps the first few sentences of a long answer', () => {
    const answer =
      'One is done. Two is done. Three is done. Four is done. Five is done.';
    expect(spokenAnswer(answer)).toBe(
      `One is done. Two is done. Three is done. ${REST_ON_SCREEN}`,
    );
  });

  it("doesn't end a sentence at a file name or an abbreviation", () => {
    expect(spokenAnswer('I read README.md and e.g. the notes. All good.')).toBe(
      'I read README.md and e.g. the notes. All good.',
    );
  });

  it('cuts one very long sentence at a word', () => {
    const said = spokenAnswer(`This ${'word '.repeat(200)}ends here.`);
    expect(said.endsWith(`… ${REST_ON_SCREEN}`)).toBe(true);
    expect(said.length).toBeLessThan(
      MAX_SPOKEN_CHARS + REST_ON_SCREEN.length + 3,
    );
  });

  it('says links as "a link" and drops markdown marks', () => {
    expect(
      spokenAnswer(
        'See [the docs](https://example.com) or https://x.dev/a. *Done*.',
      ),
    ).toBe('See the docs or a link Done.');
  });

  it('says the answer is on screen when nothing in it is speakable', () => {
    expect(spokenAnswer('```\ncode only\n```')).toBe(ANSWER_ON_SCREEN);
    expect(spokenAnswer('')).toBe(ANSWER_ON_SCREEN);
  });
});

describe('finishSpeech', () => {
  it('reads the answer of the agent you are talking to, not at Home', () => {
    expect(finishSpeech('billing', 'done', 'All set.', true)).toEqual({
      text: 'All set.',
      log: false,
    });
  });

  it('announces any other agent briefly, at Home', () => {
    expect(finishSpeech('billing', 'done', 'All set.', false)).toEqual({
      text: LINES.finished('billing'),
      log: true,
    });
  });

  it('says an error the same way, focused or not', () => {
    for (const focused of [true, false])
      expect(finishSpeech('billing', 'error', undefined, focused)).toEqual({
        text: LINES.failed('billing'),
        tone: 'error',
        log: true,
      });
  });
});
