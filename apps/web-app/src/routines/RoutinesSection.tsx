import { useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { Agent } from '../api';
import type { RoutineJson, RoutinesApi } from '../routinesApi';
import { RoutineDialog } from './RoutineDialog';
import { RoutineRow } from './RoutineRow';
import { useRoutines, type RoutinesModel } from './useRoutines';

/** Which dialog is open: none, a new routine, or an edit of an existing one. */
type DialogState = null | 'new' | RoutineJson;

/** Props of RoutinesSection. */
export interface RoutinesSectionProps {
  api: RoutinesApi;
  agent: Agent;
  onUnauthorized: () => void;
  /** Opens a run's conversation; without it runs link to `?thread=<id>`. */
  onOpenThread?: (threadId: string) => void;
}

interface BodyProps extends RoutinesSectionProps {
  headingRef: RefObject<HTMLHeadingElement>;
  onEdit: (routine: RoutineJson) => void;
}

function Empty() {
  return (
    <div>
      <p className="settings-empty">No routines yet.</p>
      <p className="settings-help">Ask this agent in chat to set up recurring work.</p>
    </div>
  );
}

function LoadFailed({ retry }: { retry: () => void }) {
  return (
    <div>
      <p className="field-error" role="alert">
        Couldn&apos;t load routines.
      </p>
      <button type="button" className="button" onClick={retry}>
        Retry
      </button>
    </div>
  );
}

function List({ model, headingRef, ...rest }: BodyProps & { model: RoutinesModel }) {
  const { api, onUnauthorized, onOpenThread, onEdit } = rest;
  return (
    <ul className="routine-list">
      {model.routines.map((routine) => (
        <RoutineRow
          key={routine.id}
          routine={routine}
          api={api}
          model={model}
          onUnauthorized={onUnauthorized}
          onOpenThread={onOpenThread}
          onEdit={onEdit}
          onRemoved={() => headingRef.current?.focus()}
        />
      ))}
    </ul>
  );
}

function Content(props: BodyProps & { model: RoutinesModel }) {
  const { model } = props;
  if (model.phase === 'loading') {
    return (
      <div aria-busy="true">
        <p className="settings-help">Loading routines…</p>
      </div>
    );
  }
  if (model.phase === 'error') return <LoadFailed retry={model.retry} />;
  return model.routines.length === 0 ? <Empty /> : <List {...props} />;
}

interface DialogHostProps extends RoutinesSectionProps {
  dialog: DialogState;
  model: RoutinesModel;
  onClose: () => void;
}

function DialogHost({ dialog, model, onClose, ...rest }: DialogHostProps) {
  if (!dialog) return null;
  // Rendered on the body so the agent panel's Escape handler sees another modal is open.
  return createPortal(
    <RoutineDialog
      api={rest.api}
      agentId={rest.agent.id}
      routine={dialog === 'new' ? undefined : dialog}
      onUnauthorized={rest.onUnauthorized}
      onClose={onClose}
      onSaved={(saved) => {
        model.upsert(saved);
        onClose();
      }}
      onStale={() => void model.reload()}
    />,
    document.body,
  );
}

function Loaded(props: RoutinesSectionProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const model = useRoutines(props.api, props.agent.id, props.onUnauthorized);
  return (
    <section className="settings-section routines-section" aria-labelledby="routines-heading">
      <div className="routines-head">
        <h3 id="routines-heading" ref={headingRef} tabIndex={-1}>
          Routines
        </h3>
        <button type="button" className="button button-sm" onClick={() => setDialog('new')}>
          New routine
        </button>
      </div>
      <p role="status" aria-live="polite" className="visually-hidden">
        {model.announcement}
      </p>
      <Content {...props} model={model} headingRef={headingRef} onEdit={setDialog} />
      <DialogHost {...props} dialog={dialog} model={model} onClose={() => setDialog(null)} />
    </section>
  );
}

/**
 * Routines of one agent: schedule, next run, pause/resume, run history, create, edit and delete.
 * @param props - routines client, the agent and handlers.
 * @returns the section.
 */
export function RoutinesSection(props: RoutinesSectionProps) {
  return <Loaded key={props.agent.id} {...props} />;
}
