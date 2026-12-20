import { useState, type ReactNode, type Ref } from 'react';

const STORAGE_PREFIX = 'magnet.panel.open.';

function readOpen(key: string): boolean {
  try {
    return window.localStorage.getItem(STORAGE_PREFIX + key) === '1';
  } catch {
    return false;
  }
}

function writeOpen(key: string, open: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_PREFIX + key, open ? '1' : '0');
  } catch {}
}

export function useDisclosure(key: string): { open: boolean; toggle: () => void } {
  const [open, setOpen] = useState(() => readOpen(key));
  const toggle = (): void => {
    writeOpen(key, !open);
    setOpen(!open);
  };
  return { open, toggle };
}

export interface SectionDisclosureProps {
  panelId: string;
  label: string;
  summary: string;
  detail?: string;
  open: boolean;
  onToggle: () => void;
  toggleRef?: Ref<HTMLButtonElement>;
  children: ReactNode;
}

export function SectionDisclosure(props: SectionDisclosureProps) {
  const { panelId, label, summary, detail, open, onToggle, toggleRef, children } = props;
  return (
    <div className="disclosure">
      <button
        ref={toggleRef}
        type="button"
        className="disclosure-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`${label}: ${[summary, detail].filter(Boolean).join(', ')}`}
        onClick={onToggle}
      >
        <span className="disclosure-summary">{summary}</span>
        {detail && <span className="disclosure-detail">{detail}</span>}
        <span className="disclosure-chevron" aria-hidden="true" />
      </button>
      <div id={panelId} className="disclosure-body" hidden={!open}>
        {children}
      </div>
    </div>
  );
}
