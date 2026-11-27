// Keyboard shortcuts for voice, so the mic can be cut at once when the app
// hears words nobody said: Cmd+Shift+V turns voice mode on or off, and
// Cmd+Shift+M mutes or unmutes the mic (in voice mode). Ctrl on other
// systems. Only while the app's window is in front.

export type VoiceShortcut = 'voice' | 'mute';

export const SHORTCUT_HINT: Record<VoiceShortcut, string> = {
  voice: '⌘⇧V',
  mute: '⌘⇧M',
};

export function voiceShortcut(event: {
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): VoiceShortcut | undefined {
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey)
    return undefined;
  if (event.code === 'KeyV') return 'voice';
  if (event.code === 'KeyM') return 'mute';
  return undefined;
}
