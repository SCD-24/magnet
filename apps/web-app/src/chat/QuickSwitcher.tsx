import { useEffect, useRef } from 'react';
import type { Room } from '@magnet/api-contract';
import { LISTBOX_ID } from './quickSwitcherChoose';
import type { SwitcherAgent } from './quickSwitcherMatch';
import { QuickSwitcherList } from './QuickSwitcherList';
import { shortcutLabel } from './useQuickSwitcher';
import { useQuickSwitcherKeys } from './useQuickSwitcherKeys';
import { useQuickSwitcherState } from './useQuickSwitcherState';
import type { WorkingStatus } from './WorkingStatus';

/** Props of QuickSwitcher. */
export interface QuickSwitcherProps {
  agents: readonly SwitcherAgent[];
  rooms: readonly Room[];
  unreadIds: ReadonlySet<string>;
  hiddenIds: ReadonlySet<string>;
  working: Record<string, WorkingStatus>;
  currentId: string;
  /** Recently opened ids, most recent first. */
  recents: string[];
  /** Full-screen sheet with a Back button instead of the centred modal. */
  mobile?: boolean;
  onChooseAgent: (id: string) => void;
  onChooseRoom: (id: string) => void;
  onUnhide: (id: string) => void;
  onNewAgent: (prefill?: string) => void;
  onPushRecent: (id: string) => void;
  onClose: (options?: { focusComposer?: boolean }) => void;
}

function Footer() {
  return (
    <div className="qs-footer">
      <span>↑↓ to navigate</span>
      <span>↵ to open</span>
      <span>esc to close</span>
      <span className="qs-footer-shortcut">{shortcutLabel()}</span>
    </div>
  );
}

interface SearchBarProps {
  mobile: boolean;
  query: string;
  activeId: string | undefined;
  onChange: (query: string) => void;
  onBack: () => void;
}

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <button type="button" className="qs-back" aria-label="Back" onClick={onBack}>
      ←
    </button>
  );
}

function SearchInput(props: Omit<SearchBarProps, 'mobile' | 'onBack'>) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);
  return (
    <input
      ref={inputRef}
      className="qs-input"
      type="text"
      role="combobox"
      aria-label="Jump to"
      aria-expanded="true"
      aria-controls={LISTBOX_ID}
      aria-activedescendant={props.activeId}
      aria-autocomplete="list"
      autoComplete="off"
      spellCheck={false}
      placeholder="Jump to…"
      value={props.query}
      onChange={(event) => props.onChange(event.target.value)}
    />
  );
}

function SearchBar({ mobile, onBack, ...input }: SearchBarProps) {
  return (
    <div className="qs-search">
      {mobile && <BackButton onBack={onBack} />}
      <SearchInput {...input} />
    </div>
  );
}

/** Scrolls the active option into view when it changes. */
function useScrollActive(activeId: string | undefined): void {
  useEffect(() => {
    const node = activeId ? document.getElementById(activeId) : null;
    node?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);
}

interface BodyProps {
  state: ReturnType<typeof useQuickSwitcherState>;
  mobile: boolean;
  onClose: () => void;
}

function Results({ state }: { state: ReturnType<typeof useQuickSwitcherState> }) {
  const { query, active, result } = state;
  return (
    <>
      {result.count === 0 && query.trim() !== '' && (
        <p className="qs-empty">No results for “{query.trim()}”</p>
      )}
      <QuickSwitcherList
        result={result}
        active={active}
        onHover={state.setActive}
        onChoose={state.choose}
      />
      <div className="qs-live" role="status" aria-live="polite">
        {state.announcement}
      </div>
    </>
  );
}

function Body({ state, mobile, onClose }: BodyProps) {
  const { query, active, options } = state;
  const activeId = options[active]?.id;
  useScrollActive(activeId);
  return (
    <>
      <SearchBar
        mobile={mobile}
        query={query}
        activeId={activeId}
        onChange={state.changeQuery}
        onBack={onClose}
      />
      <Results state={state} />
      {!mobile && <Footer />}
    </>
  );
}

function Dialog(props: QuickSwitcherProps & { mobile: boolean }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const state = useQuickSwitcherState({ ...props, workingStatuses: props.working }, props);
  const onKeyDown = useQuickSwitcherKeys({
    ...state,
    panelRef,
    count: state.options.length,
    onChoose: state.choose,
    onClose: props.onClose,
  });
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- keys from the combobox input bubble to the dialog
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label="Jump to"
      data-quick-switcher=""
      className="qs-dialog"
      onKeyDown={onKeyDown}
    >
      <Body state={state} mobile={props.mobile} onClose={() => props.onClose()} />
    </div>
  );
}

/**
 * The Cmd/Ctrl+K "Jump to…" dialog: a search combobox over agents and rooms. DOM focus stays in
 * the input; the active option is tracked with aria-activedescendant.
 * @param props - the data, flags, current selection and callbacks.
 * @returns the dialog with its scrim.
 */
export function QuickSwitcher(props: QuickSwitcherProps) {
  const { mobile = false, onClose } = props;
  const close = (): void => onClose();
  return (
    <div className={`qs-root${mobile ? ' qs-mobile' : ''}`}>
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- pointer-only scrim; Escape closes from the keyboard */}
      <div className="qs-scrim" onClick={close} />
      <Dialog {...props} mobile={mobile} />
    </div>
  );
}
