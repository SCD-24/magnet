import type { ThreadDecision } from '@magnet/api-contract';
import { useId, useState } from 'react';
import type { Agent } from '../../api';
import { formatHandle } from '../handle';
import {
  CLAMP_CHARS,
  GONE_AUTHOR_TEXT,
  SHOW_LESS,
  SHOW_MORE,
  USER_AUTHOR_TEXT,
  WEB_PILL_TEXT,
} from './decisionsText';

export function authorOf(decision: ThreadDecision, agents: Agent[]): string {
  if (decision.source === 'user') return USER_AUTHOR_TEXT;
  const agent = agents.find((a) => a.id === decision.agentId);
  return agent ? `Recorded by ${formatHandle(agent.handle)}` : GONE_AUTHOR_TEXT;
}

export function whenOf(iso: string): string | undefined {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function fullWhenOf(iso: string): string | undefined {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'long' });
}

function Globe() {
  return (
    <svg className="decision-glyph" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" strokeWidth="1" />
      <ellipse cx="6" cy="6" rx="2.2" ry="5" fill="none" stroke="currentColor" strokeWidth="1" />
      <path d="M1 6h10" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

function Meta({ decision, agents }: { decision: ThreadDecision; agents: Agent[] }) {
  const label = whenOf(decision.createdAt);
  return (
    <p className="decision-meta">
      <span className="decision-author">{authorOf(decision, agents)}</span>
      {label !== undefined && (
        <>
          <span aria-hidden="true"> · </span>
          <time dateTime={decision.createdAt} title={fullWhenOf(decision.createdAt)}>
            {label}
          </time>
        </>
      )}
    </p>
  );
}

export function DecisionRow({ decision, agents }: { decision: ThreadDecision; agents: Agent[] }) {
  const [expanded, setExpanded] = useState(false);
  const textId = useId();
  const long = decision.text.length > CLAMP_CHARS;
  const textClass = long && !expanded ? 'decision-text decision-text-clamped' : 'decision-text';
  return (
    <li className="decision-row">
      {decision.tainted !== false && (
        <p className="decision-pill-line">
          <span className="brain-pill brain-pill-warn">
            <Globe />
            {WEB_PILL_TEXT}
          </span>
        </p>
      )}
      <p id={textId} className={textClass}>
        {decision.text}
      </p>
      {long && (
        <button
          type="button"
          className="button button-sm"
          aria-expanded={expanded}
          aria-describedby={textId}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? SHOW_LESS : SHOW_MORE}
        </button>
      )}
      <Meta decision={decision} agents={agents} />
    </li>
  );
}
