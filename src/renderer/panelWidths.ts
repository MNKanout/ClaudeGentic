// The widths of the two side panels (the sidebar on the left, the chat on
// the right), which you can drag. Pure maths here, so it can be tested
// without a window.

export type Panel = 'sidebar' | 'chat';

export const PANEL_LIMITS: Record<Panel, { min: number; max: number }> = {
  sidebar: { min: 200, max: 420 },
  chat: { min: 300, max: 640 },
};

// The middle (the code, the agents) keeps at least this much room; when the
// window is too narrow for that, the side panels give way.
export const MIDDLE_MIN = 420;

// How far an arrow key moves a line.
export const KEY_STEP = 16;

// The widths before you drag anything: a bit narrower on a small window.
export function defaultWidth(panel: Panel, windowWidth: number): number {
  const narrow = windowWidth <= 1120;
  if (panel === 'sidebar') return narrow ? 210 : 236;
  return narrow ? 340 : 390;
}

export function clampWidth(panel: Panel, width: number): number {
  const { min, max } = PANEL_LIMITS[panel];
  return Math.round(Math.min(max, Math.max(min, width)));
}

// A remembered width read back from storage: anything that isn't a number
// counts as "never dragged".
export function parseWidth(panel: Panel, saved: string | null) {
  if (saved === null || saved.trim() === '') return undefined;
  const width = Number(saved);
  return Number.isFinite(width) ? clampWidth(panel, width) : undefined;
}

export type PanelState = {
  // The width you picked (undefined: the default).
  sidebar?: number;
  chat?: number;
  sidebarFolded: boolean;
  chatFolded: boolean;
  windowWidth: number;
};

// The widths to show. Your picked widths stand while the window has room;
// on a narrow window the chat gives way first, down to its minimum, then the
// sidebar. A folded panel takes no room, so the other one keeps more. If even
// both minimums leave the middle under its share, the panels stop at their
// minimums and the middle takes what's left.
export function shownWidths(state: PanelState): {
  sidebar: number;
  chat: number;
} {
  const want = (panel: Panel) =>
    clampWidth(panel, state[panel] ?? defaultWidth(panel, state.windowWidth));
  let sidebar = state.sidebarFolded ? 0 : want('sidebar');
  let chat = state.chatFolded ? 0 : want('chat');
  let over = sidebar + chat + MIDDLE_MIN - state.windowWidth;
  if (over > 0 && chat > 0) {
    const give = Math.min(over, chat - PANEL_LIMITS.chat.min);
    chat -= give;
    over -= give;
  }
  if (over > 0 && sidebar > 0) {
    sidebar -= Math.min(over, sidebar - PANEL_LIMITS.sidebar.min);
  }
  return { sidebar, chat };
}

// The widest a panel can be dragged right now: its own limit, or less when
// the middle would get under its share. Never under the panel's minimum.
export function maxWidth(
  panel: Panel,
  otherShown: number,
  windowWidth: number,
): number {
  const { min, max } = PANEL_LIMITS[panel];
  return Math.max(min, Math.min(max, windowWidth - otherShown - MIDDLE_MIN));
}

// The widest a panel can be dragged in this layout. The chat gives way
// first, so the sidebar's limit counts only the room the chat must keep (its
// minimum), not the width it shows now: measured against the shown width,
// the limit would drop each time a narrower sidebar let the chat grow back,
// and you couldn't drag the sidebar back to where you started. The sidebar
// gives way only once the chat is at its minimum, so the chat's limit can
// use the sidebar as shown.
export function dragMax(panel: Panel, state: PanelState): number {
  if (panel === 'sidebar') {
    const chatKeeps = state.chatFolded ? 0 : PANEL_LIMITS.chat.min;
    return maxWidth('sidebar', chatKeeps, state.windowWidth);
  }
  return maxWidth('chat', shownWidths(state).sidebar, state.windowWidth);
}

// The width while dragging: the sidebar's line moves with the pointer, the
// chat's line too, so dragging it left makes the chat wider.
export function dragWidth(
  panel: Panel,
  startWidth: number,
  moved: number,
  limit: number,
): number {
  const width = panel === 'sidebar' ? startWidth + moved : startWidth - moved;
  return Math.round(Math.min(limit, Math.max(PANEL_LIMITS[panel].min, width)));
}
