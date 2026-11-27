import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { CheckIcon, ChevronDownIcon } from './icons';

// The app's dropdown, instead of the browser's plain <select>: a button that
// shows the current choice, and a menu (a listbox) that opens below it, or
// above it near the bottom of the window. The current choice is checked.
// Keyboard: Down, Up, Enter or Space open it; arrows, Home and End move;
// typing a letter jumps; Enter picks; Escape closes; Tab leaves.

export type DropdownOption = { value: string; label: string };

// About how tall the menu gets (rows of 30px, at most 8 before it scrolls).
const ROW = 30;
const MAX_ROWS = 8;

export function Dropdown({
  label,
  value,
  options,
  onChange,
  testId,
  size = 'md',
  allowSame = false,
}: {
  // What it is, for screen readers ("Agent model").
  label: string;
  value: string;
  options: readonly DropdownOption[];
  onChange: (value: string) => void;
  testId?: string;
  size?: 'sm' | 'md';
  // Picking the current choice again calls onChange too (an agent's mode:
  // picking it again sends it again after Claude Code turned it off).
  allowSame?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: '', at: 0 });
  const id = useId();
  const selectedIndex = options.findIndex((o) => o.value === value);
  const selected = options[selectedIndex];

  const openMenu = () => {
    const rect = trigger.current?.getBoundingClientRect();
    const need = Math.min(options.length, MAX_ROWS) * ROW + 16;
    const below = rect ? window.innerHeight - rect.bottom : need;
    setUp(below < need && (rect?.top ?? 0) > below);
    setActive(Math.max(0, selectedIndex));
    setOpen(true);
  };

  const close = (backToTrigger = true) => {
    setOpen(false);
    if (backToTrigger) trigger.current?.focus();
  };

  const pick = (index: number) => {
    const option = options[index];
    close();
    if (option && (allowSame || option.value !== value)) onChange(option.value);
  };

  useEffect(() => {
    if (!open) return;
    list.current?.focus();
    // A click anywhere else closes it.
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [open]);

  useEffect(() => {
    if (open)
      document
        .getElementById(`${id}-${active}`)
        ?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active, id]);

  const onTriggerKey = (event: KeyboardEvent) => {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault();
      openMenu();
    }
  };

  const onListKey = (event: KeyboardEvent) => {
    const last = options.length - 1;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        setActive((a) => Math.min(last, a + 1));
        return;
      case 'ArrowUp':
        event.preventDefault();
        setActive((a) => Math.max(0, a - 1));
        return;
      case 'Home':
        event.preventDefault();
        setActive(0);
        return;
      case 'End':
        event.preventDefault();
        setActive(last);
        return;
      case 'Enter':
      case ' ':
        event.preventDefault();
        pick(active);
        return;
      case 'Escape':
        event.preventDefault();
        close();
        return;
      case 'Tab':
        setOpen(false);
        return;
    }
    // Typing jumps to the first choice that starts with what was typed.
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey) {
      const now = Date.now();
      typed.current.text =
        (now - typed.current.at < 700 ? typed.current.text : '') +
        event.key.toLowerCase();
      typed.current.at = now;
      const match = options.findIndex((o) =>
        o.label.toLowerCase().startsWith(typed.current.text),
      );
      if (match >= 0) setActive(match);
    }
  };

  return (
    <div
      ref={root}
      className={`dropdown dropdown--${size}${open ? ' open' : ''}`}
    >
      <button
        ref={trigger}
        type="button"
        className="dropdown-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={onTriggerKey}
        data-testid={testId}
        data-value={value}
      >
        <span className="dropdown-value">{selected?.label ?? value}</span>
        <ChevronDownIcon size={12} className="dropdown-chevron" />
      </button>
      <div
        ref={list}
        role="listbox"
        tabIndex={-1}
        aria-label={label}
        aria-activedescendant={open ? `${id}-${active}` : undefined}
        className={`dropdown-menu${up ? ' up' : ''}`}
        onKeyDown={onListKey}
        hidden={!open}
      >
        {options.map((option, i) => {
          const isSelected = option.value === value;
          return (
            <div
              key={option.value}
              id={`${id}-${i}`}
              role="option"
              aria-selected={isSelected}
              className={`dropdown-option${i === active ? ' active' : ''}${isSelected ? ' selected' : ''}`}
              onPointerEnter={() => setActive(i)}
              // Keep focus in the menu until the choice is made.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pick(i)}
              data-testid={
                testId ? `${testId}-option-${option.value}` : undefined
              }
            >
              <span className="dropdown-option-label">{option.label}</span>
              {isSelected && <CheckIcon size={13} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}
