import { describe, expect, it } from 'vitest';
import { SpokenDetails } from './spokenDetails';

describe('"Do you want more details?"', () => {
  it('reads one part per yes, asking again while there is more', () => {
    const d = new SpokenDetails();
    d.offer('billing', ['One.', 'Two.', 'Three.']);
    expect(d.answer('billing', 'Yes.')).toBe('One. Want more?');
    expect(d.answer('billing', 'tell me more')).toBe('Two. Want more?');
    expect(d.answer('billing', 'Go on')).toBe('Three.');
    expect(d.answer('billing', 'yes')).toBeUndefined(); // nothing left: for the agent
  });

  it('starts after the part already said when there was no summary', () => {
    const d = new SpokenDetails();
    d.offer('billing', ['One.', 'Two.'], 1);
    expect(d.answer('billing', 'sure')).toBe('Two.');
  });

  it('stops on a no, and lets anything else go to the agent', () => {
    const d = new SpokenDetails();
    d.offer('billing', ['One.']);
    expect(d.answer('billing', "No, that's fine")).toBeUndefined(); // not a plain no: for the agent
    d.offer('billing', ['One.']);
    expect(d.answer('billing', 'Nope.')).toBe('Okay.');
    expect(d.answer('billing', 'yes')).toBeUndefined();
    d.offer('billing', ['One.']);
    expect(d.answer('billing', 'Run the tests again')).toBeUndefined();
    expect(d.answer('billing', 'yes')).toBeUndefined();
  });

  it('only answers for the agent that offered, and only for a while', () => {
    let now = 0;
    const d = new SpokenDetails(() => now);
    d.offer('billing', ['One.']);
    expect(d.answer('website', 'yes')).toBeUndefined();
    d.offer('billing', ['One.']);
    now += 4 * 60_000;
    expect(d.answer('billing', 'yes')).toBeUndefined();
  });

  it('offers nothing when there is nothing left to read', () => {
    const d = new SpokenDetails();
    d.offer('billing', ['One.'], 1);
    expect(d.answer('billing', 'yes')).toBeUndefined();
  });
});
