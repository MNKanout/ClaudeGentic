import { describe, expect, it } from 'vitest';
import { analyse, speechRuns } from './barge-in-analysis.mjs';

// A synthetic window trace: one sample every 10 ms. `mic` and `bot` list the
// [from, to) ranges (ms) where each is loud; elsewhere they are silent.
function trace({ mic, bot, events = [], end = 12000 }) {
  const level = (ranges, t, loud) =>
    ranges.some(([from, to]) => t >= from && t < to) ? loud : 0;
  const samples = [];
  for (let t = 0; t < end; t += 10) {
    samples.push([t, level(mic, t, 0.1), level(bot, t, 0.05)]);
  }
  return { samples, events };
}

// The user talks (1-3 s), the app repeats it (4-9 s), and the user talks over
// it from 6 s to 7.5 s.
const USER = [
  [1000, 3000],
  [6000, 7500],
];

describe('speechRuns', () => {
  it('merges short gaps and splits at long ones', () => {
    const series = [
      [0, 0.1],
      [10, 0.1],
      [300, 0.1], // 290 ms gap: same run
      [800, 0.1], // 500 ms gap: new run
      [810, 0],
    ];
    expect(speechRuns(series, 0.05, 400)).toEqual([
      { start: 0, end: 300 },
      { start: 800, end: 800 },
    ]);
  });
});

describe('analyse', () => {
  it('passes when the window mutes the app soon after the user talks', () => {
    const result = analyse(
      trace({
        mic: USER,
        bot: [[4000, 6600]],
        events: [
          [4000, 'bot-started'],
          [6200, 'player-muted'],
        ],
      }),
      300,
    );
    expect(result).toMatchObject({
      verdict: 'pass',
      latencyMs: 200,
      mutedAfterMs: 200,
      incomingAudioSilentAfterMs: 600,
    });
    expect(result.micRuns).toHaveLength(2);
  });

  it('passes when the incoming speech itself goes silent first', () => {
    const result = analyse(trace({ mic: USER, bot: [[4000, 6100]] }), 300);
    expect(result).toMatchObject({
      verdict: 'pass',
      latencyMs: 100,
      mutedAfterMs: null,
      incomingAudioSilentAfterMs: 100,
    });
  });

  it('fails when the speech stops later than the limit', () => {
    const muted = trace({
      mic: USER,
      bot: [[4000, 6800]],
      events: [[6450, 'player-muted']],
    });
    expect(analyse(muted, 300)).toMatchObject({
      verdict: 'fail',
      latencyMs: 450,
    });
    expect(analyse(muted, 500).verdict).toBe('pass');
  });

  it('fails when only the window muted and the voice process kept sending', () => {
    const result = analyse(
      trace({
        mic: USER,
        bot: [[4000, 9000]],
        events: [[6100, 'player-muted']],
      }),
      300,
    );
    expect(result).toMatchObject({
      verdict: 'fail',
      why: 'the voice process did not stop sending speech',
      latencyMs: 100,
    });
  });

  it('fails when the app keeps speaking', () => {
    const result = analyse(trace({ mic: USER, bot: [[4000, 12000]] }), 300);
    expect(result).toMatchObject({
      verdict: 'fail',
      why: 'the app kept speaking',
    });
  });

  it('is inconclusive without two utterances on the mic', () => {
    const result = analyse(
      trace({ mic: [[1000, 3000]], bot: [[4000, 9000]] }),
      300,
    );
    expect(result.verdict).toBe('inconclusive');
    expect(result.why).toContain('both utterances');
  });

  it('is inconclusive when the app was not speaking at the barge-in', () => {
    const result = analyse(trace({ mic: USER, bot: [[4000, 5000]] }), 300);
    expect(result.verdict).toBe('inconclusive');
    expect(result.why).toContain('not speaking');
  });

  it('ignores a mute from before the barge-in', () => {
    const result = analyse(
      trace({
        mic: USER,
        bot: [[4000, 12000]],
        events: [[1500, 'player-muted']],
      }),
      300,
    );
    expect(result.verdict).toBe('fail');
  });

  // A natural pause in the app's speech right after the user starts talking
  // must not count as "stopped" if the speech then carries on over the user.
  it('fails when the speech only paused and resumed over the user', () => {
    const result = analyse(
      trace({
        mic: USER,
        bot: [
          [4000, 6100],
          [6450, 9000],
        ],
      }),
      300,
    );
    expect(result.verdict).toBe('fail');
  });

  it('can require the app to be clearly speaking at the barge-in', () => {
    // The app's level is 0.05 here: enough for the default, not for 0.1.
    const run = trace({
      mic: USER,
      bot: [[4000, 6100]],
    });
    expect(analyse(run, 300).verdict).toBe('pass');
    expect(analyse(run, 300, { speakingLevel: 0.1 }).verdict).toBe(
      'inconclusive',
    );
  });
});

describe('analyse, speakingLevel', () => {
  // The app speaks at 0.05 (see trace()).
  const run = trace({ mic: USER, bot: [[4000, 6100]] });

  it('counts a level equal to speakingLevel as speaking', () => {
    expect(analyse(run, 300, { speakingLevel: 0.05 }).verdict).toBe('pass');
  });

  it('only looks at the 300 ms before the user starts', () => {
    // Loud speech ended 400 ms before the user's first sound: a pause.
    const paused = trace({ mic: USER, bot: [[4000, 5600]] });
    const result = analyse(paused, 300, { speakingLevel: 0.02 });
    expect(result.verdict).toBe('inconclusive');
    expect(result.why).toContain('not speaking');
    // Speech that reaches into that window counts.
    const speaking = trace({ mic: USER, bot: [[4000, 5750]] });
    expect(analyse(speaking, 300, { speakingLevel: 0.02 }).verdict).not.toBe(
      'inconclusive',
    );
  });

  it('leaves the stop threshold alone: quiet speech still has to stop', () => {
    // The app is clearly speaking at the barge-in (0.05 >= 0.02), and keeps
    // speaking after it at a level below speakingLevel but above BOT_LEVEL.
    const samples = run.samples.map(([t, m, b]) => [
      t,
      m,
      t >= 6000 && t < 9000 ? 0.01 : b,
    ]);
    const result = analyse({ samples, events: [] }, 300, {
      speakingLevel: 0.02,
    });
    expect(result.verdict).toBe('fail');
    expect(result.why).toBe('the app kept speaking');
  });

  it('defaults to the same level that counts as audible', () => {
    const quiet = trace({ mic: USER, bot: [] });
    const samples = quiet.samples.map(([t, m]) => [
      t,
      m,
      t >= 5800 && t < 6050 ? 0.005 : 0,
    ]);
    expect(analyse({ samples, events: [] }, 300).verdict).toBe('pass');
    expect(
      analyse({ samples, events: [] }, 300, { speakingLevel: 0.0051 }).verdict,
    ).toBe('inconclusive');
  });
});
