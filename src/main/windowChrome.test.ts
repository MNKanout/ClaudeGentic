import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUTTONS_HEIGHT,
  TOP_BAR_HEIGHT,
  windowButtonsAt,
  windowChrome,
} from './windowChrome';

describe('windowChrome', () => {
  it('hides the Mac title bar and puts the window buttons in the top bar', () => {
    const chrome = windowChrome('darwin');
    expect(chrome.titleBarStyle).toBe('hiddenInset');
    expect(chrome.trafficLightPosition).toEqual(windowButtonsAt(1));
  });

  it('keeps the normal frame on other systems', () => {
    expect(windowChrome('win32')).toEqual({});
    expect(windowChrome('linux')).toEqual({});
  });

  it('places the buttons for the UI size it opens with', () => {
    expect(windowChrome('darwin', 1.25).trafficLightPosition).toEqual(
      windowButtonsAt(1.25),
    );
  });
});

describe('windowButtonsAt', () => {
  it('centres the buttons in the top bar', () => {
    const { y } = windowButtonsAt(1);
    expect(y + BUTTONS_HEIGHT / 2).toBe(TOP_BAR_HEIGHT / 2);
  });

  it('follows the top bar as the UI size grows and shrinks', () => {
    for (const zoom of [0.9, 1, 1.1, 1.25]) {
      const { x, y } = windowButtonsAt(zoom);
      const middle = y + BUTTONS_HEIGHT / 2;
      expect(
        Math.abs(middle - (TOP_BAR_HEIGHT * zoom) / 2),
      ).toBeLessThanOrEqual(0.5);
      // Only the height moves; the buttons stay at the same left edge.
      expect(x).toBe(windowButtonsAt(1).x);
    }
    expect(windowButtonsAt(1.25).y).toBeGreaterThan(windowButtonsAt(0.9).y);
  });
});

describe('the page side of the top bar', () => {
  const css = readFileSync(path.join(__dirname, '..', 'index.css'), 'utf8');

  it('has the height the window buttons are centred in', () => {
    expect(css).toContain(`--top-bar-h: ${TOP_BAR_HEIGHT}px;`);
  });

  it('moves the window only where the app draws the bar itself', () => {
    expect(css).toMatch(
      /\.blended-bar \.top-bar \{\s*-webkit-app-region: drag;/,
    );
    // Nowhere else, so other systems' frames behave as usual.
    const drags = css.match(/-webkit-app-region: drag;/g) ?? [];
    expect(drags).toHaveLength(2);
    expect(css).toMatch(
      /\.login-screen\.blended-bar \{\s*-webkit-app-region: drag;/,
    );
  });

  it('keeps buttons, tabs and open menus clickable', () => {
    const rule = css.match(/([^{}]*)\{\s*-webkit-app-region: no-drag;/)?.[1];
    for (const what of [
      'button',
      'input',
      'a,',
      'label',
      "[role='tab']",
      "[role='radio']",
      '.segmented',
      "[role='menu']",
      "[role='listbox']",
      '.dropdown',
      '.slash-menu',
    ])
      expect(rule).toContain(what);
  });
});
