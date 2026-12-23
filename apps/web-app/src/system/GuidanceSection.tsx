import { SYSTEM_GUIDANCE_MAX_CHARS } from '@magnet/api-contract/system-guidance';
import { useEffect, useRef, useState } from 'react';
import type { GuidanceItem } from './systemApi';

type Mode = 'view' | 'edit' | 'confirm';

const EDITOR_ROWS = 8;
const PREVIEW_EXPAND_THRESHOLD = 220;

export interface GuidanceSectionProps {
  section: GuidanceItem;
  onSave: (text: string) => Promise<void>;
  onReset: () => Promise<void>;
}

interface Notice {
  text: string;
  failed: boolean;
}

function useRunner(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const run = async (action: () => Promise<void>, ok: string, fail: string): Promise<void> => {
    setBusy(true);
    try {
      await action();
      setNotice({ text: ok, failed: false });
      onDone();
    } catch {
      setNotice({ text: fail, failed: true });
    }
    setBusy(false);
  };
  return { busy, notice, setNotice, run };
}

function useMode() {
  const [mode, setMode] = useState<Mode>('view');
  const editButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (mode === 'view' && refocus.current) editButton.current?.focus();
    if (mode === 'confirm') confirmButton.current?.focus();
    refocus.current = false;
  }, [mode]);
  const backToView = (): void => {
    refocus.current = true;
    setMode('view');
  };
  return { mode, setMode, editButton, confirmButton, backToView };
}

type ModeState = ReturnType<typeof useMode>;
type Runner = ReturnType<typeof useRunner>;

function useEdit(props: GuidanceSectionProps, { setMode, backToView }: ModeState, runner: Runner) {
  const { section, onSave, onReset } = props;
  const [draft, setDraft] = useState(section.text);
  const { run, setNotice } = runner;
  const startEdit = (): void => {
    setDraft(section.text);
    setNotice(null);
    setMode('edit');
  };
  const cancel = (): void => {
    setNotice(null);
    backToView();
  };
  const save = (): Promise<void> =>
    run(() => onSave(draft), 'Saved.', 'Could not save. Try again.');
  const reset = (): Promise<void> =>
    run(onReset, 'Reset to default.', 'Could not reset. Try again.');
  return { draft, setDraft, startEdit, cancel, save, reset };
}

function useCard(props: GuidanceSectionProps) {
  const modeState = useMode();
  const runner = useRunner(modeState.backToView);
  const edit = useEdit(props, modeState, runner);
  const { mode, setMode, editButton, confirmButton, backToView } = modeState;
  const { busy, notice } = runner;
  return { mode, setMode, editButton, confirmButton, backToView, busy, notice, ...edit };
}

type Card = ReturnType<typeof useCard>;

function Counter({ length }: { length: number }) {
  return (
    <p className="system-count">{`${String(length)} / ${String(SYSTEM_GUIDANCE_MAX_CHARS)}`}</p>
  );
}

function EditorButtons({ card, invalid }: { card: Card; invalid: boolean }) {
  return (
    <div className="app-actions">
      <button
        type="button"
        className="button button-primary button-sm"
        disabled={invalid || card.busy}
        onClick={() => void card.save()}
      >
        Save
      </button>
      <button type="button" className="button button-sm" onClick={card.cancel}>
        Cancel
      </button>
    </div>
  );
}

function Editor({ title, card }: { title: string; card: Card }) {
  const length = card.draft.length;
  return (
    <div className="system-editor">
      <textarea
        aria-label={title}
        className="system-textarea"
        rows={EDITOR_ROWS}
        value={card.draft}
        onChange={(event) => card.setDraft(event.target.value)}
      />
      <Counter length={length} />
      <EditorButtons card={card} invalid={length === 0 || length > SYSTEM_GUIDANCE_MAX_CHARS} />
    </div>
  );
}

function Confirm({ card }: { card: Card }) {
  return (
    <div className="app-actions">
      <button
        ref={card.confirmButton}
        type="button"
        className="button button-danger button-sm"
        disabled={card.busy}
        onClick={() => void card.reset()}
      >
        Confirm reset
      </button>
      <button type="button" className="button button-sm" onClick={card.backToView}>
        Keep my text
      </button>
    </div>
  );
}

function Actions({ section, card }: { section: GuidanceItem; card: Card }) {
  return (
    <div className="app-actions">
      <button
        ref={card.editButton}
        type="button"
        className="button button-sm"
        onClick={card.startEdit}
      >
        Edit
      </button>
      {section.customized && (
        <button type="button" className="button button-sm" onClick={() => card.setMode('confirm')}>
          Reset to default
        </button>
      )}
    </div>
  );
}

function Body({ section, card }: { section: GuidanceItem; card: Card }) {
  if (card.mode === 'edit') {
    return (
      <>
        <p className="system-description">{section.description}</p>
        <Editor title={section.title} card={card} />
        {section.customized && (
          <details className="settings-disclosure">
            <summary>View default text</summary>
            <pre className="guidance-default-text">{section.defaultText}</pre>
          </details>
        )}
      </>
    );
  }
  return card.mode === 'view' ? <Actions section={section} card={card} /> : <Confirm card={card} />;
}

export function GuidanceSection(props: GuidanceSectionProps) {
  const { section } = props;
  const card = useCard(props);
  const [expanded, setExpanded] = useState(false);
  const headingId = `guidance-${section.key}`;
  const role = card.notice?.failed ? 'alert' : 'status';
  const longPreview = section.text.length > PREVIEW_EXPAND_THRESHOLD;
  return (
    <section
      className="system-card"
      data-editing={card.mode === 'edit' ? 'true' : undefined}
      aria-labelledby={headingId}
    >
      <div className="system-row-head">
        <h3 id={headingId} className="system-card-title">
          {section.title}
        </h3>
        <span className="system-badge">{section.customized ? 'Customized' : 'Default'}</span>
      </div>
      {card.mode !== 'edit' && (
        <>
          <p className={expanded ? 'system-preview system-preview-expanded' : 'system-preview'}>
            {section.text}
          </p>
          {longPreview && (
            <div>
              <button
                type="button"
                className="button button-sm"
                onClick={() => setExpanded((open) => !open)}
              >
                {expanded ? 'Show less' : 'Show full text'}
              </button>
            </div>
          )}
        </>
      )}
      <Body section={section} card={card} />
      <p className="system-status" role={role} aria-live="polite">
        {card.notice?.text}
      </p>
    </section>
  );
}
