import type { ComponentProps } from 'react';
import { BlockedMarker } from './BlockedMarker';
import type { Turn } from './chatTypes';
import { FailureTurn } from './FailureTurn';
import { LessonMarker } from './LessonMarker';

/** The durable markers under an agent reply: lessons the task used, then calls the judge blocked. */
export function ReplyMarkers({ turn }: { turn: Turn }) {
  return (
    <>
      {turn.lessons?.map((lesson) => (
        <LessonMarker key={lesson.servedId} lesson={lesson} />
      ))}
      {turn.blocked?.map((blocked) => (
        <BlockedMarker key={blocked.id} blocked={blocked} />
      ))}
    </>
  );
}

/** A failure card, then a line naming the calls the judge blocked in that task (when any). */
export function FailureTurnWithMarkers(props: ComponentProps<typeof FailureTurn>) {
  return (
    <>
      <FailureTurn {...props} />
      {props.turn.blocked?.length ? (
        <li className="turn-note">
          <ReplyMarkers turn={props.turn} />
        </li>
      ) : null}
    </>
  );
}
