import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CLAUDE_FALLBACK_MODELS } from '../shared/models';
import { WAVE_BARS, levelToBar } from './RecordingWave';
import { Transcript, type VoiceControls } from './Transcript';

describe('recording waveform', () => {
  it('maps the mic level to a bar height on a loudness scale', () => {
    expect(levelToBar(0)).toBe(0);
    expect(levelToBar(Number.NaN)).toBe(0);
    expect(levelToBar(0.0005)).toBe(0); // a silent room stays flat
    expect(levelToBar(0.01)).toBeCloseTo(15 / 50); // quiet speech
    expect(levelToBar(0.2)).toBeGreaterThan(0.8); // loud speech
    expect(levelToBar(0.1)).toBeLessThan(0.75); // normal speech isn't maxed out
    expect(levelToBar(1)).toBe(1);
  });

  const voice = (recording: boolean): VoiceControls => ({
    voiceOn: true,
    dictating: false,
    status: 'Listening',
    recording,
    level: () => 0.05,
    onToggleVoice: () => {},
    onToggleDictation: () => {},
  });
  const render = (v: VoiceControls) =>
    renderToStaticMarkup(
      <Transcript
        entries={[]}
        busy={false}
        voice={v}
        availableModels={CLAUDE_FALLBACK_MODELS}
        onSend={() => {}}
      />,
    );

  it('shows in the chat box while the microphone is recording', () => {
    const html = render(voice(true));
    expect(html).toContain('data-testid="recording-wave"');
    expect(html.match(/<span><\/span>/g)).toHaveLength(WAVE_BARS);
  });

  it('is gone when the microphone is not recording', () => {
    expect(render(voice(false))).not.toContain('recording-wave');
  });
});
