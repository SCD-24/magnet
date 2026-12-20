import { useEffect, useRef } from 'react';
import type { Agent } from '../api';
import { needsText } from '../plans/planSignals';
import type { PlanListItem, PlansApi } from '../plans/plansApi';
import { usePlans } from '../plans/usePlans';
import { formatHandle } from './handle';

export interface PlanThreadStripProps {
  api: Pick<PlansApi, 'listPlans'>;
  agent: Agent;
  threadId?: string;
  refreshKey: unknown;
  onUnauthorized: () => void;
}

function waitingText(plan: PlanListItem, handle: string): string {
  const needs = plan.needs === null ? '' : needsText(plan.needs);
  const question = plan.needs === 'answer' && plan.question ? `: ${plan.question.trim()}` : '';
  const said = `Plan for ${plan.repo_label} ${needs}${question}`;
  const end = /[.?!]$/.test(said) ? '' : '.';
  return `${said}${end} Open the Plans tab of ${handle} to answer.`;
}

function ThreadPlans(props: PlanThreadStripProps & { threadId: string }) {
  const { api, agent, threadId, refreshKey, onUnauthorized } = props;
  const { plans, reload } = usePlans({ api, agentId: agent.id, threadId, onUnauthorized });
  const seen = useRef(refreshKey);
  useEffect(() => {
    if (Object.is(seen.current, refreshKey)) return;
    seen.current = refreshKey;
    reload();
  }, [refreshKey, reload]);
  const waiting = plans.filter((plan) => plan.needs !== null);
  if (waiting.length === 0) return null;
  const handle = formatHandle(agent.handle);
  return (
    <div className="plan-thread-strip">
      {waiting.map((plan) => (
        <p key={plan.id} role="status">
          {waitingText(plan, handle)}
        </p>
      ))}
    </div>
  );
}

export function PlanThreadStrip(props: PlanThreadStripProps) {
  const { threadId } = props;
  if (!threadId) return null;
  return <ThreadPlans {...props} threadId={threadId} />;
}
