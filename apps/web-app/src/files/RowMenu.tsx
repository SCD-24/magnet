import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { DotsIcon } from './icons';

/** One entry of the menu. */
export interface RowMenuItem {
  key: string;
  label: string;
}

/** Props of RowMenu. */
export interface RowMenuProps {
  /** Name of the row's entry, used in the trigger's label. */
  label: string;
  /** Identifies the row so focus can return to it after a refresh. */
  rowKey: string;
  items: RowMenuItem[];
  onChoose: (key: string) => void;
}

/** Focus movement per arrow key. */
const STEPS: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };

/** Closes the menu on a click outside it and its trigger. */
function useOutsideClose(
  open: boolean,
  root: RefObject<HTMLElement | null>,
  close: () => void,
): void {
  useEffect(() => {
    if (!open) return undefined;
    const onClick = (event: MouseEvent): void => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [open, root, close]);
}

/** Open state, refs and handlers of the menu. */
function useRowMenu(count: number, onChoose: (key: string) => void) {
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

/**
 * Row actions menu: an icon-only three-dots trigger that opens a list of menu items.
 * @param props - entry name, row key, the items and the choose callback.
 * @returns the trigger and, when open, the menu.
 */
export function RowMenu({ label, rowKey, items, onChoose }: RowMenuProps) {
  const m = useRowMenu(items.length, onChoose);
  return (
    <span ref={m.root} className="files-menu-root">
      <button
        ref={m.trigger}
        type="button"
        className="button button-icon files-menu-trigger"
        aria-label={`More actions for ${label}`}
        title="More actions"
        aria-haspopup="menu"
        aria-expanded={m.open}
        data-row-key={rowKey}
        onClick={() => m.setOpen(!m.open)}
      >
        <DotsIcon />
      </button>
      {m.open && <MenuList label={label} items={items} m={m} />}
    </span>
  );
}

/** The open menu; focus goes to its first item on mount. */
function MenuList(props: {
  label: string;
  items: RowMenuItem[];
  m: ReturnType<typeof useRowMenu>;
}) {
  const { m } = props;
  useEffect(() => {
    m.itemRefs.current[0]?.focus();
    // Runs once, when the menu opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div role="menu" className="files-menu" aria-label={`Actions for ${props.label}`}>
      {props.items.map((item, index) => (
        <button
          key={item.key}
          ref={(node) => {
            m.itemRefs.current[index] = node;
          }}
          {...itemProps(m, item.key, index)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

/** Attributes and handlers shared by every menu item. */
function itemProps(m: ReturnType<typeof useRowMenu>, key: string, index: number) {
  return {
    type: 'button' as const,
    role: 'menuitem',
    className: 'files-menu-item',
    onKeyDown: (event: KeyboardEvent) => m.onKeyDown(event, index),
    onClick: () => m.choose(key),
  };
}
