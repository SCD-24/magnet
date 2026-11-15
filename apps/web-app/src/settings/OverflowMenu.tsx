import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';

/** One entry of the overflow menu. */
export interface OverflowItem {
  key: string;
  label: string;
}

/** Props of OverflowMenu. */
export interface OverflowMenuProps {
  /** Accessible name of the trigger. */
  label: string;
  items: ReadonlyArray<OverflowItem>;
  onChoose: (key: string) => void;
}

/** Focus movement per arrow key. */
const STEPS: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };

function useOutsideClose(open: boolean, root: RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return undefined;
    const onClick = (event: MouseEvent): void => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [open, root, close]);
}

function useOverflow(count: number, onChoose: (key: string) => void) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const close = (): void => setOpen(false);
  useOutsideClose(open, root, close);
  const onKeyDown = (event: KeyboardEvent, index: number): void => {
    const step = STEPS[event.key] ?? 0;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      trigger.current?.focus();
    } else if (step !== 0) {
      event.preventDefault();
      itemRefs.current[(index + step + count) % count]?.focus();
    }
  };
  const choose = (key: string): void => {
    close();
    trigger.current?.focus();
    onChoose(key);
  };
  return { open, setOpen, root, trigger, itemRefs, onKeyDown, choose };
}

type Overflow = ReturnType<typeof useOverflow>;

function MenuList({ items, m }: { items: OverflowMenuProps['items']; m: Overflow }) {
  useEffect(() => {
    m.itemRefs.current[0]?.focus();
    // Runs once, when the menu opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div role="menu" className="settings-view-overflow-menu">
      {items.map((item, index) => (
        <button
          key={item.key}
          ref={(node) => {
            m.itemRefs.current[index] = node;
          }}
          type="button"
          role="menuitem"
          className="settings-view-overflow-item"
          onKeyDown={(event) => m.onKeyDown(event, index)}
          onClick={() => m.choose(item.key)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A "…" button that opens a menu of actions; Escape or an outside click closes it.
 * @param props - trigger label, items and the choose callback.
 * @returns the trigger and, when open, the menu.
 */
export function OverflowMenu({ label, items, onChoose }: OverflowMenuProps) {
  const m = useOverflow(items.length, onChoose);
  return (
    <span ref={m.root} className="settings-view-overflow">
      <button
        ref={m.trigger}
        type="button"
        className="button settings-view-overflow-trigger"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={m.open}
        onClick={() => m.setOpen(!m.open)}
      >
        …
      </button>
      {m.open && <MenuList items={items} m={m} />}
    </span>
  );
}
