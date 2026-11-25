import { describe, expect, it } from 'vitest';
import {
  MIDDLE_MIN,
  clampWidth,
  defaultWidth,
  dragWidth,
  maxWidth,
  parseWidth,
  shownWidths,
} from './panelWidths';

const open = { sidebarFolded: false, chatFolded: false };

describe('panel widths', () => {
  it('keeps each panel within its limits', () => {
    expect(clampWidth('sidebar', 100)).toBe(200);
    expect(clampWidth('sidebar', 500)).toBe(420);
    expect(clampWidth('chat', 120)).toBe(300);
    expect(clampWidth('chat', 900)).toBe(640);
    expect(clampWidth('chat', 412.6)).toBe(413);
  });

  it('starts at the old widths, a bit narrower on a small window', () => {
    expect(defaultWidth('sidebar', 1400)).toBe(236);
    expect(defaultWidth('chat', 1400)).toBe(390);
    expect(defaultWidth('sidebar', 1100)).toBe(210);
    expect(defaultWidth('chat', 1100)).toBe(340);
    expect(shownWidths({ ...open, windowWidth: 1400 })).toEqual({
      sidebar: 236,
      chat: 390,
    });
  });

  it('reads back only real numbers from storage, within limits', () => {
    expect(parseWidth('sidebar', null)).toBeUndefined();
    expect(parseWidth('sidebar', '')).toBeUndefined();
    expect(parseWidth('sidebar', 'wide')).toBeUndefined();
    expect(parseWidth('sidebar', 'Infinity')).toBeUndefined();
    expect(parseWidth('sidebar', '300')).toBe(300);
    expect(parseWidth('chat', '9000')).toBe(640);
  });

  it('shows your widths while the window has room', () => {
    expect(
      shownWidths({ ...open, sidebar: 400, chat: 600, windowWidth: 1600 }),
    ).toEqual({ sidebar: 400, chat: 600 });
  });

  it('on a narrow window, narrows the chat first, then the sidebar', () => {
    // 400 + 600 + 420 = 1420: 220 too many for 1200.
    expect(
      shownWidths({ ...open, sidebar: 400, chat: 600, windowWidth: 1200 }),
    ).toEqual({ sidebar: 400, chat: 380 });
    // The chat at its 300 still leaves 80 too many: the sidebar gives that.
    expect(
      shownWidths({ ...open, sidebar: 400, chat: 600, windowWidth: 1040 }),
    ).toEqual({ sidebar: 320, chat: 300 });
  });

  it('stops both panels at their minimums when even those leave the middle short', () => {
    const shown = shownWidths({
      ...open,
      sidebar: 400,
      chat: 600,
      windowWidth: 800,
    });
    expect(shown).toEqual({ sidebar: 200, chat: 300 });
    expect(800 - shown.sidebar - shown.chat).toBeLessThan(MIDDLE_MIN);
  });

  it('gives a folded panel no room, and keeps your width for the other', () => {
    expect(
      shownWidths({
        sidebar: 400,
        chat: 600,
        sidebarFolded: false,
        chatFolded: true,
        windowWidth: 1000,
      }),
    ).toEqual({ sidebar: 400, chat: 0 });
    expect(
      shownWidths({
        sidebar: 400,
        chat: 600,
        sidebarFolded: true,
        chatFolded: true,
        windowWidth: 1000,
      }),
    ).toEqual({ sidebar: 0, chat: 0 });
  });

  it('lets a panel be dragged only as wide as the middle allows', () => {
    // 1400 - 390 - 420 = 590, but the sidebar stops at 420.
    expect(maxWidth('sidebar', 390, 1400)).toBe(420);
    // 1200 - 236 - 420 = 544.
    expect(maxWidth('chat', 236, 1200)).toBe(544);
    // No room at all: still the panel's minimum, never less.
    expect(maxWidth('chat', 420, 700)).toBe(300);
  });

  it('moves the sidebar with the pointer, and the chat against it', () => {
    expect(dragWidth('sidebar', 236, 40, 420)).toBe(276);
    expect(dragWidth('sidebar', 236, -100, 420)).toBe(200);
    expect(dragWidth('sidebar', 400, 80, 420)).toBe(420);
    // Dragging the chat's line left makes the chat wider.
    expect(dragWidth('chat', 390, -40, 640)).toBe(430);
    expect(dragWidth('chat', 390, 200, 640)).toBe(300);
    expect(dragWidth('chat', 390, -300, 544)).toBe(544);
  });
});
