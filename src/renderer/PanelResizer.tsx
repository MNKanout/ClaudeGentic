import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  KEY_STEP,
  PANEL_LIMITS,
  type Panel,
  dragWidth,
  parseWidth,
} from './panelWidths';

// While a line is dragged, the whole page shows the resize cursor, nothing
// gets selected and the panels follow the pointer without easing.
const RESIZING = 'panel-resizing';

// The line between two panels: drag it, or focus it and use the arrow keys,
// to make the side panel wider or narrower. A double-click puts it back.
export function PanelResizer({
  panel,
  label,
  width,
  max,
  onResize,
  onReset,
}: {
  panel: Panel;
  label: string;
  // The panel's width as shown, and the widest it can go right now.
  width: number;
  max: number;
  // A new width; `done` once the drag (or key press) is over, the moment to
  // remember it.
  onResize: (width: number, done: boolean) => void;
  onReset: () => void;
}) {
  const drag = useRef<{
    startX: number;
    startWidth: number;
    last: number;
    moved: boolean;
  }>(undefined);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!dragging) return;
    document.documentElement.classList.add(RESIZING);
    return () => document.documentElement.classList.remove(RESIZING);
  }, [dragging]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // No text selection starting here. The capture keeps the drag going
    // while the pointer is over the code editor or leaves the window.
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      startX: event.clientX,
      startWidth: width,
      last: width,
      moved: false,
    };
    setDragging(true);
  };

  // clientX and the widths are both in CSS pixels, also when the UI size
  // setting zooms the page, so the pointer's distance is the width change.
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const next = dragWidth(panel, d.startWidth, event.clientX - d.startX, max);
    // Only a real change touches your pick: pushing against the limit
    // leaves it alone.
    if (next === d.last) return;
    d.last = next;
    d.moved = true;
    onResize(next, false);
  };

  // A plain click, or a drag that never moved the line (say one pushed
  // against the limit), changes nothing, so it can't make a width the window
  // squeezed into your pick.
  const endDrag = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = undefined;
    setDragging(false);
    if (d.moved) onResize(d.last, true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step =
      event.key === 'ArrowRight'
        ? KEY_STEP
        : event.key === 'ArrowLeft'
          ? -KEY_STEP
          : 0;
    if (!step) return;
    event.preventDefault();
    // A key press that can't move the line keeps your pick as it is.
    const next = dragWidth(panel, width, step, max);
    if (next !== width) onResize(next, true);
  };

  return (
    <div
      className={`panel-resizer panel-resizer--${panel}${dragging ? ' dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={PANEL_LIMITS[panel].min}
      aria-valuemax={Math.max(PANEL_LIMITS[panel].min, max)}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
      data-testid={`resize-${panel}`}
    />
  );
}

// A side panel's width as you picked it, remembered in this window only
// (undefined: never dragged, or reset). Storage may be unavailable; then the
// width just isn't remembered.
export function usePanelWidth(
  key: string,
  panel: Panel,
): [number | undefined, (next: number | undefined, save: boolean) => void] {
  const [width, setWidth] = useState<number | undefined>(() => {
    try {
      return parseWidth(panel, localStorage.getItem(key));
    } catch {
      return undefined;
    }
  });
  const set = useCallback(
    (next: number | undefined, save: boolean) => {
      setWidth(next);
      if (!save) return;
      try {
        if (next === undefined) localStorage.removeItem(key);
        else localStorage.setItem(key, String(next));
      } catch {
        // Not remembered; fine.
      }
    },
    [key],
  );
  return [width, set];
}

// The window's width in CSS pixels, kept up to date. It changes with the UI
// size setting too, since zooming fires a resize.
export function useWindowWidth(): number {
  const [width, setWidth] = useState(() =>
    typeof window === 'undefined' ? 1200 : window.innerWidth,
  );
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return width;
}
