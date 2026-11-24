import { useCallback, useState } from 'react';

// An on/off view preference (a panel folded away) remembered in this window
// only. Storage may be unavailable; then it just isn't remembered.
export function usePersistentFlag(
  key: string,
  initial = false,
): [boolean, (next: boolean | ((was: boolean) => boolean)) => void] {
  const [value, setValue] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(key);
      return saved === null ? initial : saved === '1';
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (next: boolean | ((was: boolean) => boolean)) =>
      setValue((was) => {
        const now = typeof next === 'function' ? next(was) : next;
        try {
          localStorage.setItem(key, now ? '1' : '0');
        } catch {
          // Not remembered; fine.
        }
        return now;
      }),
    [key],
  );
  return [value, set];
}
