import type { GenerateRequest, RouteModelRequest } from '@magnet/guard-proto';
import { invalidArgument } from '@magnet/service-kit';
import {
  DEFAULT_ROUTE_DECISION_TIMEOUT_MS,
  DEFAULT_ROUTE_MAX_CONCURRENCY,
  PROVIDERS,
  modelKey,
} from './config.js';
import type { ModelRef, Provider } from './config.js';
import {
  CACHED_MISS,
  explicitModel,
  loadConnections,
  requireUsable,
  resolveCandidates,
} from './connected.js';
import type { Connected } from './connected.js';
import { MAX_DECISION_OPTIONS, MAX_OPTION_CHARS, MAX_STATE_CHARS } from './decision/types.js';
import type { DecisionResult } from './decision/types.js';
import { isUserId } from './deps.js';
import type { GenerateDeps } from './deps.js';
import { createDecisionRunner, decisionState, parseDecider } from './route-decision.js';
import type { Decider, DecisionRun } from './route-decision.js';

/** A decider answer below this confidence is ignored in favour of the hint rule. */
export const MIN_DECISION_CONFIDENCE = 0.5;

/** Longest accepted complexity hint, in characters. */
export const MAX_HINT_CHARS = 32;

/** Tier picked by the complexity-hint rule, per hint. */
export const HINT_TIERS: Readonly<Record<string, string>> = Object.freeze({
  low: 'fast',
  medium: 'balanced',
  high: 'deep',
});

/** Response shape of the RouteModel RPC; `source` is 'decision', 'rule' or 'parent'. */
export interface RouteModelOut {
  provider: string;
  model: string;
  tier: string;
  source: 'decision' | 'rule' | 'parent';
  confidence: number;
  decisionMs: number;
  decisionInputTokens: number;
  decisionOutputTokens: number;
  decisionCostUsdMicros: bigint;
  decisionPricingKnown: boolean;
}

interface Tier {
  name: string;
  ref: ModelRef;
}

/** One validated request plus what its routing needs. */
interface Route {
  req: RouteModelRequest;
  decider: Decider | undefined;
  /** Every requested tier, used to name the parent's tier. */
  all: { name: string; provider: string; model: string }[];
}

const isText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim() !== '' && v.length <= max;

function validateTiers(tiers: RouteModelRequest['tiers']): void {
  if (tiers.length > MAX_DECISION_OPTIONS) throw invalidArgument('too many tiers');
  const ok = tiers.every(
    (t) => isText(t.name, MAX_OPTION_CHARS) && t.provider !== '' && t.model !== '',
  );
  if (!ok) throw invalidArgument('each tier needs a name, provider and model');
  if (new Set(tiers.map((t) => t.name)).size !== tiers.length) {
    throw invalidArgument('tier names must be unique');
  }
}

function validate(req: RouteModelRequest): Route {
  if (!isUserId(req.userId)) throw invalidArgument('user_id must be a ULID');
  validateTiers(req.tiers);
  if ((req.parentProvider === '') !== (req.parentModel === '')) {
    throw invalidArgument('parent_provider and parent_model must be set together');
  }
  if (req.complexityHint.length > MAX_HINT_CHARS) throw invalidArgument('complexity_hint too long');
  if (req.brief.length > MAX_STATE_CHARS) throw invalidArgument('brief too long');
  return { req, decider: parseDecider(req.decider), all: req.tiers };
}

async function parentRef(req: RouteModelRequest, connected: Connected, deps: GenerateDeps) {
  const { userId, parentProvider: provider, parentModel: model, taskClass } = req;
  if (provider === '') {
    const classReq = { userId, provider: '', model: '', taskClass } as GenerateRequest;
    return (await resolveCandidates(classReq, connected, deps))[0];
  }
  if (!(PROVIDERS as readonly string[]).includes(provider)) {
    throw invalidArgument('unknown parent_provider');
  }
  return { provider: provider as Provider, model };
}

async function usableTier(
  t: Route['all'][number],
  userId: string,
  connected: Connected,
  deps: GenerateDeps,
): Promise<Tier | undefined> {
  try {
    const ref = await explicitModel({ userId, ...t }, connected, deps);
    requireUsable(ref, connected);
    return { name: t.name, ref };
  } catch {
    return undefined;
  }
}

function priceOf(ref: ModelRef, connected: Connected, deps: GenerateDeps) {
  const cred = connected.get(ref.provider);
  return cred === undefined ? undefined : deps.catalog?.priceOf(ref.provider, cred, ref.model);
}

/** Tiers priced no higher than the parent (input and output); unknown prices never pass. */
function withinParentPrice(tiers: Tier[], parent: ModelRef, c: Connected, deps: GenerateDeps) {
  const cap = priceOf(parent, c, deps);
  if (cap === undefined) return [];
  return tiers.filter((t) => {
    const p = priceOf(t.ref, c, deps);
    return (
      p !== undefined &&
      p.inputPerMillion <= cap.inputPerMillion &&
      p.outputPerMillion <= cap.outputPerMillion
    );
  });
}

async function candidateTiers(route: Route, parent: ModelRef, c: Connected, deps: GenerateDeps) {
  const { userId, allowStronger } = route.req;
  const found = await Promise.all(route.all.map((t) => usableTier(t, userId, c, deps)));
  const usable = found.filter((t): t is Tier => t !== undefined);
  return allowStronger ? usable : withinParentPrice(usable, parent, c, deps);
}

const NO_DECISION = {
  confidence: 0,
  decisionMs: 0,
  decisionInputTokens: 0,
  decisionOutputTokens: 0,
  decisionCostUsdMicros: 0n,
  decisionPricingKnown: false,
};

function out(ref: ModelRef, tier: string, source: RouteModelOut['source']): RouteModelOut {
  return { provider: ref.provider, model: ref.model, tier, source, ...NO_DECISION };
}

function parentOut(route: Route, parent: ModelRef): RouteModelOut {
  const key = modelKey(parent);
  const named = route.all.find((t) => `${t.provider}:${t.model}` === key);
  return out(parent, named?.name ?? '', 'parent');
}

/** The hint rule: the hint's tier when it survived filtering, else the parent's pair. */
function ruleOut(route: Route, tiers: Tier[], parent: ModelRef): RouteModelOut {
  const want = Object.hasOwn(HINT_TIERS, route.req.complexityHint)
    ? HINT_TIERS[route.req.complexityHint]
    : undefined;
  const tier = tiers.find((t) => t.name === want);
  return tier === undefined ? parentOut(route, parent) : out(tier.ref, tier.name, 'rule');
}

const confident = (r: DecisionResult): boolean =>
  r.confidence === undefined || r.confidence >= MIN_DECISION_CONFIDENCE;

function decisionMeta(run: DecisionRun) {
  const r = run.result;
  return {
    confidence: r?.confidence ?? 0,
    decisionMs: run.ms,
    decisionInputTokens: r?.inputTokens ?? 0,
    decisionOutputTokens: r?.outputTokens ?? 0,
    decisionCostUsdMicros: BigInt(r?.costUsdMicros ?? 0),
    decisionPricingKnown: r?.pricingKnown ?? false,
  };
}

/** Log metadata only: never the brief, the tool names or the decider's input. */
function logRoute(deps: GenerateDeps, route: Route, res: RouteModelOut, run?: DecisionRun) {
  deps.logger.info(
    {
      userId: route.req.userId,
      provider: res.provider,
      model: res.model,
      tier: res.tier,
      source: res.source,
      decider: route.decider?.source,
      decisionMs: res.decisionMs,
      decisionError: run?.error,
    },
    'route model complete',
  );
}

type Runner = ReturnType<typeof createDecisionRunner>;

async function decide(route: Route, tiers: Tier[], parent: ModelRef, runner: Runner) {
  const { req, decider } = route;
  if (decider === undefined) return { res: ruleOut(route, tiers, parent) };
  const state = decisionState(req.brief, req.grantedToolNames, req.complexityHint);
  const options = tiers.map((t) => t.name);
  const run = await runner(req.userId, decider, { model: decider.model, state, options });
  const r = run.result;
  const chosen =
    r !== undefined && confident(r) ? tiers.find((t) => t.name === r.choice) : undefined;
  const base =
    chosen === undefined ? ruleOut(route, tiers, parent) : out(chosen.ref, chosen.name, 'decision');
  return { res: { ...base, ...decisionMeta(run) }, run };
}

/**
 * Build the RouteModel RPC implementation. Tiers whose provider is not usable or whose model is
 * not allowed for the user are dropped; unless `allow_stronger`, so is any tier priced above
 * the parent's model (or with an unknown price). The decider then picks among the survivors in
 * its own concurrency pool with a timeout; with no decider, a failure, a timeout or confidence
 * under {@link MIN_DECISION_CONFIDENCE} the complexity-hint rule applies, and with nothing to
 * pick the parent's pair is returned. The decider's answer is only ever one of the tier names.
 * @param deps - gateway dependencies (`decision`, `routeMaxConcurrency`, `routeDecisionTimeoutMs`).
 * @returns an async handler from request to routed model.
 * @throws ConnectError InvalidArgument for a bad request; Unavailable when Vault fails;
 *   FailedPrecondition when no parent pair is given and no class default is connected.
 */
export function createRouteModel(deps: GenerateDeps) {
  const adapters = deps.decision;
  const runner = createDecisionRunner({
    adapters: adapters ?? ({} as NonNullable<GenerateDeps['decision']>),
    maxConcurrency: deps.routeMaxConcurrency ?? DEFAULT_ROUTE_MAX_CONCURRENCY,
    timeoutMs: deps.routeDecisionTimeoutMs ?? DEFAULT_ROUTE_DECISION_TIMEOUT_MS,
    now: deps.now ?? Date.now,
  });
  return async (req: RouteModelRequest): Promise<RouteModelOut> => {
    const parsed = validate(req);
    const route = adapters === undefined ? { ...parsed, decider: undefined } : parsed;
    const connected = await loadConnections(deps, req.userId, PROVIDERS, CACHED_MISS);
    const parent = await parentRef(req, connected, deps);
    const tiers = await candidateTiers(route, parent, connected, deps);
    const { res, run } =
      tiers.length === 0
        ? { res: parentOut(route, parent) }
        : await decide(route, tiers, parent, runner);
    logRoute(deps, route, res, run);
    return res;
  };
}
