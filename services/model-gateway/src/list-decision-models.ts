import type { ListDecisionModelsRequest } from '@magnet/guard-proto';
import { invalidArgument } from '@magnet/service-kit';
import { DecisionError } from './decision/types.js';
import type { DecisionAdapter, DecisionModelOut } from './decision/types.js';
import { isUserId } from './deps.js';
import type { GenerateDeps } from './deps.js';
import { DECISION_SOURCES } from './route-decision.js';
import type { DecisionSource } from './route-decision.js';

/** One decider model, shaped like platform.v1.DecisionModel. */
export interface DecisionModelEntry extends DecisionModelOut {
  /** The adapter that serves it: 'typesafe', 'openrouter' or 'chat'. */
  source: DecisionSource;
}

async function listSource(
  deps: GenerateDeps,
  source: DecisionSource,
  adapter: DecisionAdapter,
  userId: string,
): Promise<DecisionModelEntry[]> {
  try {
    return (await adapter.listModels({ userId })).map((m) => ({ source, ...m }));
  } catch (err) {
    const kind = err instanceof DecisionError ? err.kind : 'unavailable';
    deps.logger.warn({ source, kind }, 'decision model listing failed');
    return [];
  }
}

/**
 * Build the ListDecisionModels RPC implementation: the decider models of every source the user
 * has connected, in source order (typesafe, openrouter, chat). A source that is not connected
 * lists nothing; one whose listing fails is left out and logged (source and error kind only).
 * @param deps - gateway dependencies (`decision` adapters and logger).
 * @returns an async handler from request to response.
 * @throws ConnectError InvalidArgument for a bad user_id.
 */
export function createListDecisionModels(deps: GenerateDeps) {
  return async (req: ListDecisionModelsRequest): Promise<{ models: DecisionModelEntry[] }> => {
    if (!isUserId(req.userId)) throw invalidArgument('user_id must be a ULID');
    const adapters = deps.decision;
    if (adapters === undefined) return { models: [] };
    const lists = await Promise.all(
      DECISION_SOURCES.map((s) => listSource(deps, s, adapters[s], req.userId)),
    );
    return { models: lists.flat() };
  };
}
