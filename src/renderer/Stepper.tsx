import type { KeyboardEvent } from 'react';
import { MinusIcon, PlusIcon } from './icons';

// A number picked with − and + (Agents at once, 1 to 12), instead of the
// browser's plain slider. The arrow keys, Home and End work on it too.
export function Stepper({
  label,
  value,
  min,
  max,
  onChange,
  testId,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  testId?: string;
}) {
  const set = (next: number) => onChange(Math.min(max, Math.max(min, next)));
  const onKeyDown = (event: KeyboardEvent) => {
    const next =
      event.key === 'ArrowUp' || event.key === 'ArrowRight'
        ? value + 1
        : event.key === 'ArrowDown' || event.key === 'ArrowLeft'
          ? value - 1
          : event.key === 'Home'
            ? min
            : event.key === 'End'
              ? max
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    set(next);
  };
  return (
    <div className="stepper" data-testid={testId}>
      <button
        type="button"
        className="stepper-button"
        onClick={() => set(value - 1)}
        disabled={value <= min}
        aria-label={`Fewer ${label.toLowerCase()}`}
        data-testid={testId ? `${testId}-less` : undefined}
      >
        <MinusIcon size={14} />
      </button>
      <span
        className="stepper-value"
        role="spinbutton"
        tabIndex={0}
        aria-label={label}
        aria-valuenow={value}
        aria-valuemin={min}
        aria-valuemax={max}
        onKeyDown={onKeyDown}
        data-testid={testId ? `${testId}-value` : undefined}
      >
        {value}
      </span>
      <button
        type="button"
        className="stepper-button"
        onClick={() => set(value + 1)}
        disabled={value >= max}
        aria-label={`More ${label.toLowerCase()}`}
        data-testid={testId ? `${testId}-more` : undefined}
      >
        <PlusIcon size={14} />
      </button>
    </div>
  );
}
