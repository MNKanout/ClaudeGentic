import { describe, expect, it } from 'vitest';
import { voiceShortcut } from './shortcuts';

const key = (code: string, mods: Partial<Record<string, boolean>> = {}) => ({
  code,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...mods,
});

describe('voice shortcuts', () => {
  it('Cmd+Shift+V is voice mode, Cmd+Shift+M is mute', () => {
    expect(voiceShortcut(key('KeyV', { metaKey: true, shiftKey: true }))).toBe(
      'voice',
    );
    expect(voiceShortcut(key('KeyM', { metaKey: true, shiftKey: true }))).toBe(
      'mute',
    );
    expect(voiceShortcut(key('KeyM', { ctrlKey: true, shiftKey: true }))).toBe(
      'mute',
    );
  });

  it('leaves paste, plain keys and other chords alone', () => {
    expect(voiceShortcut(key('KeyV', { metaKey: true }))).toBeUndefined();
    expect(voiceShortcut(key('KeyV', { shiftKey: true }))).toBeUndefined();
    expect(
      voiceShortcut(
        key('KeyV', { metaKey: true, shiftKey: true, altKey: true }),
      ),
    ).toBeUndefined();
    expect(
      voiceShortcut(key('KeyB', { metaKey: true, shiftKey: true })),
    ).toBeUndefined();
  });
});
