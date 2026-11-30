import { useEffect, useRef } from 'react';
import type { FeedbackReport } from '@magnet/api-contract';
import type { AdminApi } from './adminApi';
import { useFeedback } from './useFeedback';

/** Props of FeedbackList. */
export interface FeedbackListProps {
  api: AdminApi;
  onUnauthorized: () => void;
  onForbidden: () => void;
}

const KINDS: Readonly<Record<FeedbackReport['kind'], string>> = {
  bug: 'Bug',
  idea: 'Idea',
  other: 'Other',
};

const DATE_FORMAT: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
};

/** Where the report came from, as label and value; unknown ones are left out. */
function factsOf(report: FeedbackReport): [string, string][] {
  const facts: [string, string | null | undefined][] = [
    ['User', report.user_id],
    ['Thread', report.thread_id],
    ['Agent', report.agent_id],
    ['Page', report.client?.path],
    ['App version', report.client?.appVersion],
    ['Browser', report.client?.userAgent],
  ];
  return facts.filter((fact): fact is [string, string] => Boolean(fact[1]));
}

/** One report; everything a user wrote is rendered as plain text. */
function ReportRow({ report }: { report: FeedbackReport }) {
  const when = new Date(report.created_at).toLocaleString('en-GB', DATE_FORMAT);
  return (
    <li tabIndex={-1} className="feedback-item">
      <h3>
        {KINDS[report.kind]}, <time dateTime={report.created_at}>{when}</time>
      </h3>
      <p className="feedback-text">{report.text}</p>
      <dl className="feedback-facts">
        {factsOf(report).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </li>
  );
}

type Feedback = ReturnType<typeof useFeedback>;

/** Moves focus to the first report an older page added, as its button may be gone. */
function useFocusAdded({ reports, added }: Feedback) {
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!added) return;
    const first = list.current?.children[reports.length - added];
    (first as HTMLElement | undefined)?.focus();
  }, [reports, added]);
  return list;
}

function FeedbackStatus({ s }: { s: Feedback }) {
  const empty = s.phase === 'ready' && s.reports.length === 0 && s.next === null;
  return (
    <>
      <p aria-live="polite" className="visually-hidden" data-testid="feedback-live">
        {s.added === null ? '' : `Added ${String(s.added)} reports.`}
      </p>
      {s.phase === 'loading' && <p>Loading feedback…</p>}
      {empty && <p>No feedback yet.</p>}
      {s.phase === 'error' && <p role="alert">Couldn&apos;t load feedback.</p>}
    </>
  );
}

/** Load more, or Retry after a failure; one button, so it keeps focus while a page loads. */
function PageButton({ s }: { s: Feedback }) {
  const failed = s.phase === 'error';
  if (!failed && s.next === null) return null;
  return (
    <button
      type="button"
      className="button"
      aria-disabled={s.phase === 'loading'}
      onClick={failed ? s.retry : s.loadMore}
    >
      {failed ? 'Retry loading feedback' : 'Load more feedback'}
    </button>
  );
}

/**
 * Admin Feedback section: every user's reports, newest first, with Load more.
 * @param props - the admin client and the 401 and 403 handlers.
 * @returns the section.
 */
export function FeedbackList({ api, onUnauthorized, onForbidden }: FeedbackListProps) {
  const s = useFeedback(api, onUnauthorized, onForbidden);
  const list = useFocusAdded(s);
  return (
    <section aria-labelledby="feedback-title" className="settings-view-section">
      <h2 id="feedback-title">Feedback</h2>
      {s.reports.length > 0 && (
        <ul ref={list} className="feedback-list">
          {s.reports.map((report) => (
            <ReportRow key={report.id} report={report} />
          ))}
        </ul>
      )}
      <FeedbackStatus s={s} />
      <PageButton s={s} />
    </section>
  );
}
