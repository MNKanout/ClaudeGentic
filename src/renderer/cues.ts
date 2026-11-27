// Short sounds: a rising chirp when the microphone opens (voice mode or
// dictation can hear you now), a falling one when it closes, and a soft
// bell when an agent's request waits for your answer. Made with Web Audio,
// so there are no sound files to ship.

export type Cue = 'start' | 'stop' | 'request';

// Each sound is a few notes: when each starts after the one before, how
// long it rings, and how loud it gets.
type Sound = { notes: number[]; step: number; ring: number; volume: number };

const SOUNDS: Record<Cue, Sound> = {
  // Two quick notes each, quiet, so the microphone that just opened doesn't
  // take them for speech.
  start: { notes: [660, 990], step: 0.085, ring: 0.06, volume: 0.1 },
  stop: { notes: [990, 660], step: 0.085, ring: 0.06, volume: 0.1 },
  // A ding-dong: a high note, then a third lower while the first still
  // rings out. Softer, higher and much longer than the chirps, so it never
  // sounds like the microphone, and over within a second.
  request: { notes: [1318.5, 1046.5], step: 0.16, ring: 0.6, volume: 0.08 },
};

// Which sound, if any, when the microphone goes from open to now.
export function cueFor(open: boolean, now: boolean): Cue | undefined {
  if (open === now) return undefined;
  return now ? 'start' : 'stop';
}

let shared: AudioContext | undefined;

export function playCue(cue: Cue, audio?: AudioContext): void {
  try {
    const context = audio ?? (shared ??= new AudioContext());
    if (context.state === 'suspended') void context.resume();
    const begin = context.currentTime + 0.01;
    const { notes, step, ring, volume } = SOUNDS[cue];
    notes.forEach((frequency, i) => {
      const at = begin + i * step;
      const tone = context.createOscillator();
      const gain = context.createGain();
      tone.type = 'sine';
      tone.frequency.value = frequency;
      // A soft attack and fade, so each note doesn't click.
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(volume, at + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + ring);
      tone.connect(gain).connect(context.destination);
      tone.start(at);
      tone.stop(at + ring + 0.01);
    });
  } catch {
    // No sound (no audio output): voice works the same.
  }
}
