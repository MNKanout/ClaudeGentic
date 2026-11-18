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
