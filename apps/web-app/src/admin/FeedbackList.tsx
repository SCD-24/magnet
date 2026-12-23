import { useEffect, useRef, useState } from 'react';
import type { FeedbackReport } from '@magnet/api-contract';
import { SettingsFilterBar, type FilterOption } from '../settings/SettingsFilterBar';
import type { AdminApi } from './adminApi';
import { useFeedback } from './useFeedback';

export interface FeedbackListProps {
  api: AdminApi;
  onUnauthorized: () => void;
  onForbidden: () => void;
}

type KindFilter = 'all' | FeedbackReport['kind'];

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

function ReportRow({ report }: { report: FeedbackReport }) {
  const when = new Date(report.created_at).toLocaleString('en-GB', DATE_FORMAT);
  const facts = factsOf(report);
  return (
    <li tabIndex={-1} className="feedback-item">
      <h3>
        {KINDS[report.kind]}, <time dateTime={report.created_at}>{when}</time>
      </h3>
      <p className="feedback-text">{report.text}</p>
      {facts.length > 0 && (
        <details className="feedback-details">
          <summary>Technical details</summary>
          <dl className="feedback-facts">
            {facts.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </li>
  );
}

type Feedback = ReturnType<typeof useFeedback>;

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

function filterReports(
  reports: FeedbackReport[],
  query: string,
  kind: KindFilter,
): FeedbackReport[] {
  const trimmed = query.trim().toLowerCase();
  return reports.filter((r) => {
    if (kind !== 'all' && r.kind !== kind) return false;
    if (!trimmed) return true;
    const haystack = [r.text, r.user_id, r.client?.path ?? '', r.client?.appVersion ?? '']
      .join(' ')
      .toLowerCase();
    return haystack.includes(trimmed);
  });
}

function kindFilters(reports: FeedbackReport[]): FilterOption<KindFilter>[] {
  const counts: Record<FeedbackReport['kind'], number> = { bug: 0, idea: 0, other: 0 };
  for (const r of reports) counts[r.kind] += 1;
  return [
    { id: 'all', label: 'All', count: reports.length },
    { id: 'bug', label: 'Bug', count: counts.bug },
    { id: 'idea', label: 'Idea', count: counts.idea },
    { id: 'other', label: 'Other', count: counts.other },
  ];
}

export function FeedbackList({ api, onUnauthorized, onForbidden }: FeedbackListProps) {
  const s = useFeedback(api, onUnauthorized, onForbidden);
  const list = useFocusAdded(s);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<KindFilter>('all');
  const visible = filterReports(s.reports, query, kind);
  const filtered = query.trim() !== '' || kind !== 'all';
  return (
    <section aria-labelledby="feedback-title" className="settings-view-section">
      <h2 id="feedback-title">Feedback</h2>
      {s.reports.length > 0 && (
        <>
          <SettingsFilterBar
            searchLabel="Search feedback"
            searchPlaceholder="Search by text, user, page or version…"
            query={query}
            onQueryChange={setQuery}
            filters={kindFilters(s.reports)}
            activeFilter={kind}
            onFilterChange={setKind}
            filterGroupLabel="Filter feedback by kind"
            summary={filtered ? `Showing ${visible.length} of ${s.reports.length}` : undefined}
          />
          {visible.length === 0 ? (
            <p className="settings-empty">No feedback matches your filter.</p>
          ) : (
            <ul ref={list} className="feedback-list">
              {visible.map((report) => (
                <ReportRow key={report.id} report={report} />
              ))}
            </ul>
          )}
        </>
      )}
      <FeedbackStatus s={s} />
      <PageButton s={s} />
    </section>
  );
}
