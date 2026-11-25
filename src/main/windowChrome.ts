import type { BrowserWindowConstructorOptions, Point } from 'electron';

// The window's frame. On a Mac the plain grey title bar goes: the app's own
// top bar takes its place, and the three window buttons (close, minimise,
// full screen) sit inside it, at its left. Other systems keep their normal
// frame, since their window buttons can't be moved into the app.

// The height of the app's top bar, in CSS pixels at a UI size of 100%
// (--top-bar-h in index.css). Keep the two the same.
export const TOP_BAR_HEIGHT = 52;

// How tall macOS draws the window buttons, in points. The buttons are
// centred in the top bar from this; if they look a little high or low,
// this is the number to adjust.
export const BUTTONS_HEIGHT = 16;

// Space from the window's left edge to the first button, in points.
const BUTTONS_LEFT = 16;

// Where the window buttons go for a UI size (the page's zoom). The zoom
// makes the top bar taller or shorter, but the buttons are placed in the
// window's own points and don't scale with it, so they are placed again
// whenever the UI size changes.
export function windowButtonsAt(zoom: number): Point {
  return {
    x: BUTTONS_LEFT,
    y: Math.round((TOP_BAR_HEIGHT * zoom - BUTTONS_HEIGHT) / 2),
  };
}

// Whether the app draws the window's top bar itself (the page then makes
// its top bar the handle that moves the window).
export function blendsTitleBar(platform: NodeJS.Platform): boolean {
  return platform === 'darwin';
}

export function windowChrome(
  platform: NodeJS.Platform,
  zoom = 1,
): Pick<
  BrowserWindowConstructorOptions,
  'titleBarStyle' | 'trafficLightPosition'
> {
  if (!blendsTitleBar(platform)) return {};
  return {
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: windowButtonsAt(zoom),
  };
}
