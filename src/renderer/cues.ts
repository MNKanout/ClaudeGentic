// Short sounds for voice: a rising chirp when the microphone opens (voice
// mode or dictation can hear you now), a falling one when it closes. Made
// with Web Audio, so there are no sound files to ship.

export type Cue = 'start' | 'stop';

// Two quick notes each, quiet, so the microphone that just opened doesn't
// take them for speech.
const NOTES: Record<Cue, [number, number]> = {
  start: [660, 990],
  stop: [990, 660],
};
const NOTE_S = 0.06;
const GAP_S = 0.025;
const VOLUME = 0.1;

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
    NOTES[cue].forEach((frequency, i) => {
      const at = begin + i * (NOTE_S + GAP_S);
      const tone = context.createOscillator();
      const gain = context.createGain();
      tone.type = 'sine';
      tone.frequency.value = frequency;
      // A soft attack and fade, so each note doesn't click.
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(VOLUME, at + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + NOTE_S);
      tone.connect(gain).connect(context.destination);
      tone.start(at);
      tone.stop(at + NOTE_S + 0.01);
    });
  } catch {
    // No sound (no audio output): voice works the same.
  }
}
