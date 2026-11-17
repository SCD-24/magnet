import type { PlanDecisionKind } from '@magnet/api-contract/plan';
import type { PlanDetail, PlanNoteView, PlanUsage } from '@magnet/api-contract/plan-view';

const DECISION_WORDS: Record<PlanDecisionKind, string> = {
  scope: 'Scope decision',
  design: 'Design decision',
  dependency: 'Dependency decision',
  test: 'Test decision',
  risk: 'Risk decision',
  other: 'Decision',
};

/** Props of {@link PlanRecord}. */
export interface PlanRecordProps {
  notes: PlanNoteView[];
  map: PlanDetail['map'];
  usage: PlanUsage;
}

/** The model usage as words. */
function usageText(usage: PlanUsage): string {
  return `${usage.rounds} model rounds, ${usage.input_tokens} input and ${usage.output_tokens} output tokens`;
}

/** One note, or one decision with its kind in words. */
function NoteItem({ note }: { note: PlanNoteView }) {
  const label = note.decision_kind ? DECISION_WORDS[note.decision_kind] : 'Note';
  return (
    <li className="plan-item">
      <p className="plan-label">{label}</p>
      <p className="plan-text">{note.text}</p>
    </li>
  );
}

/**
 * The plan's notes and decisions, its repository map and the model usage.
 * @param props - the notes, the map and the usage.
 * @returns the record section.
 */
export function PlanRecord({ notes, map, usage }: PlanRecordProps) {
  return (
    <section className="plan-section" aria-label="Record">
      <h4>Record</h4>
      {notes.length > 0 && (
        <ul className="plan-items">
          {notes.map((note) => (
            <NoteItem key={note.id} note={note} />
          ))}
        </ul>
      )}
      {map && (
        <section className="plan-map-box" aria-label="Repository map">
          <h5>Repository map</h5>
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be keyboard focusable */}
          <pre className="plan-map" tabIndex={0}>
            {map.text}
          </pre>
        </section>
      )}
      <p className="plan-muted">{usageText(usage)}</p>
    </section>
  );
}
