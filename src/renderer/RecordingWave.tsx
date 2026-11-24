import { useEffect, useRef } from 'react';

// The live waveform in the chat box while the microphone is recording, like
// Claude's: thin bars that scroll left with how loud you are, and a pulsing
// dot. Drawn straight onto the bars every frame, without React re-renders.

export const WAVE_BARS = 28;
// A new bar this often, so a word shows as a few bars moving through.
const STEP_MS = 70;

// A microphone level (RMS, 0 to 1) as a bar height from 0 to 1, on a
// loudness scale: quiet room noise stays near the floor, speech fills it.
export function levelToBar(rms: number): number {
  if (!(rms > 0)) return 0;
  const db = 20 * Math.log10(rms);
  return Math.min(1, Math.max(0, (db + 55) / 50));
}

export function RecordingWave({ level }: { level: () => number }) {
  const bars = useRef<(HTMLSpanElement | null)[]>([]);

  useEffect(() => {
    const history: number[] = Array.from({ length: WAVE_BARS }, () => 0);
    let frame = 0;
    let last = 0;
    let peak = 0;
    const draw = (now: number) => {
      // Keep the loudest moment of each step, so short sounds still show.
      peak = Math.max(peak, levelToBar(level()));
      if (now - last >= STEP_MS) {
        last = now;
        history.shift();
        history.push(peak);
        peak = 0;
        history.forEach((h, i) => {
          const bar = bars.current[i];
          if (bar) bar.style.transform = `scaleY(${0.12 + h * 0.88})`;
        });
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [level]);

  return (
    <span
      className="recording-wave"
      role="img"
      aria-label="Recording"
      title="Recording"
      data-testid="recording-wave"
    >
      <span className="recording-dot" aria-hidden="true" />
      <span className="recording-bars" aria-hidden="true">
        {Array.from({ length: WAVE_BARS }, (_, i) => (
          <span
            key={i}
            ref={(el) => {
              bars.current[i] = el;
            }}
          />
        ))}
      </span>
    </span>
  );
}
