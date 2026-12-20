import type { ComponentProps } from 'react';
import { BlockedMarker } from './BlockedMarker';
import type { Turn } from './chatTypes';
import { FailureTurn } from './FailureTurn';
import { LessonMarker } from './LessonMarker';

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
