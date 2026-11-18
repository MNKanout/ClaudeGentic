import { describe, expect, it } from 'vitest';
import { SentenceSplitter } from './sentences';

function split(chunks: string[]): string[] {
  const splitter = new SentenceSplitter();
  const out = chunks.flatMap((chunk) => splitter.push(chunk));
  return [...out, ...splitter.flush()];
}

describe('SentenceSplitter', () => {
  it('emits each sentence as soon as it is complete', () => {
    const splitter = new SentenceSplitter();
    expect(splitter.push('On it, start')).toEqual([]);
    expect(splitter.push('ing billing. The agent')).toEqual([
      'On it, starting billing.',
    ]);
    expect(splitter.push(' is working! Anything')).toEqual([
      'The agent is working!',
    ]);
    expect(splitter.flush()).toEqual(['Anything']);
    expect(splitter.flush()).toEqual([]);
  });

  it('keeps decimals and closing quotes together', () => {
    expect(
      split(['Version 3.5 is out. He said "done." Then', ' stopped?']),
    ).toEqual(['Version 3.5 is out.', 'He said "done."', 'Then stopped?']);
  });

  it('splits on line breaks and ignores blank pieces', () => {
    expect(split(['One\n\nTwo...', ' Three'])).toEqual([
      'One',
      'Two...',
      'Three',
    ]);
  });
});

describe('SentenceSplitter, edge cases', () => {
  it('waits for the space after a full stop, which may come in the next chunk', () => {
    const splitter = new SentenceSplitter();
    expect(splitter.push('Done.')).toEqual([]);
    expect(splitter.push(' Next')).toEqual(['Done.']);
    expect(splitter.flush()).toEqual(['Next']);
  });

  it('flushes a last sentence that ends in punctuation', () => {
    expect(split(['All done.'])).toEqual(['All done.']);
  });

  it('keeps ?!, brackets and single quotes with their sentence', () => {
    expect(split(["Really?! Yes (it is.) He said 'ok.' End"])).toEqual([
      'Really?!',
      'Yes (it is.)',
      "He said 'ok.'",
      'End',
    ]);
  });

  it('treats tabs and Windows line breaks as boundaries', () => {
    expect(split(['One.\r\nTwo.\tThree'])).toEqual(['One.', 'Two.', 'Three']);
  });

  it('works one character at a time', () => {
    expect(split([...'Hi there. Bye now!'])).toEqual(['Hi there.', 'Bye now!']);
  });

  it('returns nothing for empty or blank text', () => {
    const splitter = new SentenceSplitter();
    expect(splitter.push('')).toEqual([]);
    expect(splitter.push('  \n ')).toEqual([]);
    expect(splitter.flush()).toEqual([]);
  });

  it('does not split inside numbers or on a mid-word full stop', () => {
    expect(split(['It costs 3.50 now. See vo-sandbox.ts too'])).toEqual([
      'It costs 3.50 now.',
      'See vo-sandbox.ts too',
    ]);
  });
});
