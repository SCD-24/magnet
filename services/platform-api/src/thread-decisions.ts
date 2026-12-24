import type { ServerResponse } from 'node:http';
import { THREAD_DECISIONS_MAX } from '@magnet/api-contract';
import type { ThreadDecisions } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { HTTP_OK, send } from './rooms-http.js';

export interface ThreadDecisionsDeps {
  pool: pg.Pool;
}

const DECISIONS_SQL = `SELECT id, text, source, agent_id, created_at, cardinality(taint) AS labels
  FROM runtime.decision_record
  WHERE user_id = current_setting('app.user_id', true) AND thread_id = $1
  ORDER BY created_at, id LIMIT ${String(THREAD_DECISIONS_MAX)}`;

interface DecisionRow {
  id: string;
  text: string;
  source: 'agent' | 'user';
  agent_id: string | null;
  created_at: Date;
  labels: number;
}

export function toDecisions(rows: DecisionRow[]): ThreadDecisions {
  return {
    decisions: rows.map((r) => ({
      id: r.id,
      text: r.text,
      source: r.source,
      agentId: r.agent_id,
      createdAt: r.created_at.toISOString(),
      tainted: r.labels > 0,
    })),
  };
}

export async function getThreadDecisions(
  deps: ThreadDecisionsDeps,
  userId: string,
  threadId: string,
  res: ServerResponse,
): Promise<void> {
  const rows = await withUserContext(deps.pool, userId, async (c) => {
    return (await c.query<DecisionRow>(DECISIONS_SQL, [threadId])).rows;
  });
  send(res, { status: HTTP_OK, body: toDecisions(rows) });
}
