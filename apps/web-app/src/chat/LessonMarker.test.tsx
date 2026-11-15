import { fireEvent, render, screen } from '@testing-library/react';
import { useBrainFocus } from '../brain/lessonFocus';
import { useSettingsRoute } from '../settings/useSettingsRoute';
import { LessonMarker, lessonMarkerText } from './LessonMarker';

const lesson = { lessonId: 'L1', servedId: 'S1', title: 'Check the lockfile', workedCount: 3 };

afterEach(() => window.history.replaceState({}, '', '/'));

describe('LessonMarker', () => {
  it('words the count in plain language', () => {
    expect(lessonMarkerText(lesson)).toBe('Used a lesson: Check the lockfile (worked 3 times)');
    expect(lessonMarkerText({ ...lesson, workedCount: 1 })).toBe(
      'Used a lesson: Check the lockfile (worked 1 time)',
    );
  });

  it('opens the lesson on the Lessons page for a separately mounted route consumer', () => {
    function Consumer() {
      const open = useSettingsRoute(true).page === 'lessons';
      const focusLessonId = useBrainFocus();
      return <output>{`${String(open)} ${String(focusLessonId)}`}</output>;
    }
    render(
      <>
        <LessonMarker lesson={lesson} />
        <Consumer />
      </>,
    );
    const link = screen.getByRole('link', {
      name: 'Used a lesson: Check the lockfile (worked 3 times)',
    });
    expect(link).toHaveAttribute('href', '/settings/lessons#lesson-L1');
    expect(screen.getByRole('status')).toHaveTextContent('false null');
    fireEvent.click(link);
    expect(screen.getByRole('status')).toHaveTextContent('true L1');
    expect(window.location.pathname + window.location.hash).toBe('/settings/lessons#lesson-L1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
