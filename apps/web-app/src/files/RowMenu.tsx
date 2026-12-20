import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { DotsIcon } from './icons';

export interface RowMenuItem {
  key: string;
  label: string;
}

export interface RowMenuProps {
  label: string;
  rowKey: string;
  items: RowMenuItem[];
  onChoose: (key: string) => void;
}

const STEPS: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };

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

function MenuList(props: {
  label: string;
  items: RowMenuItem[];
  m: ReturnType<typeof useRowMenu>;
}) {
  const { m } = props;
  useEffect(() => {
    m.itemRefs.current[0]?.focus();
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

function itemProps(m: ReturnType<typeof useRowMenu>, key: string, index: number) {
  return {
    type: 'button' as const,
    role: 'menuitem',
    className: 'files-menu-item',
    onKeyDown: (event: KeyboardEvent) => m.onKeyDown(event, index),
    onClick: () => m.choose(key),
  };
}
