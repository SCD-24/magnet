import type { MouseEvent } from 'react';
import { lessonHash } from '../brain/lessonFocus';
import { openSettingsPage, settingsHref } from '../settings/useSettingsRoute';
import type { LessonUse } from './chatTypes';

export function lessonMarkerText(lesson: LessonUse): string {
  const times = lesson.workedCount === 1 ? '1 time' : `${String(lesson.workedCount)} times`;
  return `Used a lesson: ${lesson.title} (worked ${times})`;
}

export function LessonMarker({ lesson }: { lesson: LessonUse }) {
  const hash = lessonHash(lesson.lessonId);
  const open = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    openSettingsPage('lessons', hash);
  };
  return (
    <p className="lesson-marker">
      <a href={settingsHref('lessons', hash)} onClick={open}>
        {lessonMarkerText(lesson)}
      </a>
    </p>
  );
}
