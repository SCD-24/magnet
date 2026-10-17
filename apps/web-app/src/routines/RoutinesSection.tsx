import { useRef, type RefObject } from 'react';
import type { Agent } from '../api';
import type { RoutinesApi } from '../routinesApi';
import { RoutineRow } from './RoutineRow';
import { useRoutines, type RoutinesModel } from './useRoutines';

/** Shows a "New routine" button in the Routines section; creating routines is not built yet. */
export const SHOW_ROUTINE_CREATE = false;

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
  const { api, onUnauthorized, onOpenThread } = rest;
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

function Body(props: BodyProps) {
  const model = useRoutines(props.api, props.agent.id, props.onUnauthorized);
  return (
    <>
      <p role="status" aria-live="polite" className="visually-hidden">
        {model.announcement}
      </p>
      <Content {...props} model={model} />
    </>
  );
}

/**
 * Routines of one agent: schedule, next run, pause/resume, run history and delete.
 * @param props - routines client, the agent and handlers.
 * @returns the section.
 */
export function RoutinesSection(props: RoutinesSectionProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  return (
    <section className="settings-section routines-section" aria-labelledby="routines-heading">
      <div className="routines-head">
        <h3 id="routines-heading" ref={headingRef} tabIndex={-1}>
          Routines
        </h3>
        {SHOW_ROUTINE_CREATE && (
          <button type="button" className="button button-sm">
            New routine
          </button>
        )}
      </div>
      <Body key={props.agent.id} {...props} headingRef={headingRef} />
    </section>
  );
}
