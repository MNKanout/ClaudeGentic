import { describe, expect, it } from 'vitest';
import { cueFor, playCue } from './cues';

// Just enough of an AudioContext to see what would play.
function fakeAudio(state = 'running') {
  const tones: { frequency: number; start: number; stop: number }[] = [];
  let resumed = false;
  const param = () => ({
    value: 0,
    setValueAtTime() {},
    exponentialRampToValueAtTime() {},
  });
  const audio = {
    state,
    currentTime: 5,
    destination: {},
    resume: async () => {
      resumed = true;
    },
    createGain: () => ({ gain: param(), connect: (to: unknown) => to }),
    createOscillator: () => {
      const tone = { frequency: 0, start: 0, stop: 0 };
      tones.push(tone);
      return {
        type: '',
        frequency: {
          set value(v: number) {
            tone.frequency = v;
          },
        },
        connect: (to: unknown) => to,
        start: (at: number) => (tone.start = at),
        stop: (at: number) => (tone.stop = at),
      };
    },
  };
  return {
    audio: audio as unknown as AudioContext,
    tones,
    resumed: () => resumed,
  };
}

describe('the microphone sounds', () => {
  it('play as the microphone opens and closes, and not while it stays so', () => {
    expect(cueFor(false, true)).toBe('start');
    expect(cueFor(true, false)).toBe('stop');
    expect(cueFor(true, true)).toBeUndefined();
    expect(cueFor(false, false)).toBeUndefined();
  });

  it('rise for the start and fall for the stop, and are over quickly', () => {
    const start = fakeAudio();
    playCue('start', start.audio);
    const [a, b] = start.tones;
    expect(start.tones).toHaveLength(2);
    expect(b.frequency).toBeGreaterThan(a.frequency);
    expect(b.start).toBeGreaterThan(a.stop - 0.02);
    expect(b.stop - 5).toBeLessThan(0.25);

    const stop = fakeAudio();
    playCue('stop', stop.audio);
    expect(stop.tones[1].frequency).toBeLessThan(stop.tones[0].frequency);
  });

  it('wake the audio up if the window put it to sleep', () => {
    const asleep = fakeAudio('suspended');
    playCue('start', asleep.audio);
    expect(asleep.resumed()).toBe(true);
  });

  it('stay silent, without an error, where there is no audio', () => {
    expect(() => playCue('start')).not.toThrow();
  });
});

describe('the request chime', () => {
  it('is a soft bell: a high note, then a lower one while the first rings', () => {
    const bell = fakeAudio();
    playCue('request', bell.audio);
    const [a, b] = bell.tones;
    expect(bell.tones).toHaveLength(2);
    expect(b.frequency).toBeLessThan(a.frequency);
    // Each note rings out, unlike the mic's quick chirps...
    expect(a.stop - a.start).toBeGreaterThan(0.3);
    expect(b.start).toBeLessThan(a.stop);
    // ...and it is over within a second.
    expect(b.stop - 5).toBeLessThan(1);
  });

  it('sounds unlike either microphone sound', () => {
    const mic = fakeAudio();
    playCue('start', mic.audio);
    playCue('stop', mic.audio);
    const bell = fakeAudio();
    playCue('request', bell.audio);
    const micNotes = mic.tones.map((t) => t.frequency);
    for (const tone of bell.tones) {
      expect(micNotes).not.toContain(tone.frequency);
      expect(tone.frequency).toBeGreaterThan(Math.max(...micNotes));
    }
  });
});
