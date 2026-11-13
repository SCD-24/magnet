import { useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { Agent, Api } from '../api';
import type { StreamFactory } from '../stream';
import type { RoutineJson, RoutinesApi } from '../routinesApi';
import { RoutineDialog } from './RoutineDialog';
import { RoutineRow } from './RoutineRow';
import { RoutinesToolSwitch } from './RoutinesToolSwitch';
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
  /** Live stream; the list and run histories refresh when the agent's routines fire. */
  stream?: StreamFactory;
  /** Tool allowlist calls; without it there is no switch for the agent's routines tool. */
  tools?: Pick<Api, 'getAgentTools' | 'putAgentTools'>;
}

interface BodyProps extends RoutinesSectionProps {
  headingRef: RefObject<HTMLHeadingElement | null>;
  onEdit: (routine: RoutineJson) => void;
  /** Whether the agent has the routines tool; undefined until known. */
  toolOn?: boolean;
}

const HELP_TOOL_ON = 'Ask this agent in chat to set up recurring work, or use New routine.';
const HELP_TOOL_UNKNOWN = 'Use New routine to set up recurring work.';
const HELP_TOOL_OFF =
  'Use New routine, or turn on the switch above to let this agent set them up from chat.';

function Empty({ toolOn }: { toolOn?: boolean }) {
  return (
    <div>
      <p className="settings-empty">No routines yet.</p>
      <p className="settings-help">
        {toolOn === undefined ? HELP_TOOL_UNKNOWN : toolOn ? HELP_TOOL_ON : HELP_TOOL_OFF}
      </p>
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
  return model.routines.length === 0 ? <Empty toolOn={props.toolOn} /> : <List {...props} />;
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

function Head(props: { headingRef: RefObject<HTMLHeadingElement | null>; onNew: () => void }) {
  return (
    <div className="routines-head">
      <h3 id="routines-heading" ref={props.headingRef} tabIndex={-1}>
        Routines
      </h3>
      <button type="button" className="button button-sm" onClick={props.onNew}>
        New routine
      </button>
    </div>
  );
}

function Announcement({ text }: { text: string }) {
  return (
    <p role="status" aria-live="polite" className="visually-hidden">
      {text}
    </p>
  );
}

function ToolSwitch(props: RoutinesSectionProps & { onToolChange: (on: boolean) => void }) {
  if (!props.tools) return null;
  return (
    <RoutinesToolSwitch
      api={props.tools}
      agentId={props.agent.id}
      onUnauthorized={props.onUnauthorized}
      onToolChange={props.onToolChange}
    />
  );
}

function Loaded(props: RoutinesSectionProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [toolOn, setToolOn] = useState<boolean>();
  const model = useRoutines(props.api, props.agent.id, props.onUnauthorized, props.stream);
  return (
    <section className="settings-section routines-section" aria-labelledby="routines-heading">
      <Head headingRef={headingRef} onNew={() => setDialog('new')} />
      <Announcement text={model.announcement} />
      <ToolSwitch {...props} onToolChange={setToolOn} />
      <Content
        {...props}
        model={model}
        headingRef={headingRef}
        onEdit={setDialog}
        toolOn={toolOn}
      />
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
