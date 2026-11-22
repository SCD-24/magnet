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
  } catch {
    // Storage can be blocked; the section then starts closed again next time.
  }
}

/**
 * Open state of a panel section, kept per browser so a section stays as the user left it.
 * Sections start closed.
 * @param key - name of the section, unique in the panel.
 * @returns whether it is open and a function that flips it.
 */
export function useDisclosure(key: string): { open: boolean; toggle: () => void } {
  const [open, setOpen] = useState(() => readOpen(key));
  const toggle = (): void => {
    writeOpen(key, !open);
    setOpen(!open);
  };
  return { open, toggle };
}

/** Props of {@link SectionDisclosure}. */
export interface SectionDisclosureProps {
  /** Unique id of the collapsible region. */
  panelId: string;
  /** What the section is, for the accessible name of the toggle ("Delegation"). */
  label: string;
  /** Current state in a few words, shown while the section is closed and open ("3 of 8 agents"). */
  summary: string;
  /** Optional second part of the state that may be cut short with an ellipsis. */
  detail?: string;
  open: boolean;
  onToggle: () => void;
  toggleRef?: Ref<HTMLButtonElement>;
  children: ReactNode;
}

/**
 * A row that shows the state of a panel section and opens or closes its content. The content
 * stays mounted while closed, so drafts and loaded data survive.
 * @param props - the region id, label, summary, open state and content.
 * @returns the toggle row and the region.
 */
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
