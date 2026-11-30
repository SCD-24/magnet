import { AgentEffort, type AgentDetail, type FeedbackKind } from '@magnet/api-contract';
import type { AgentEffortApi } from '../../agentEffortApi';
import { ProfileConflictError } from '../../agentsApi';
import { ApiError, describeApiError, isUnauthorized } from '../../api';
import { getWebBuild } from '../../version/skewState';
import { formatHandle } from '../handle';
import { agentCommand, attempt, fail, type AgentTarget } from './agentCommandSupport';
import type { CommandArgs, CommandContext, SlashCommand } from './types';

const NO_EFFORT = 'This model has no effort setting';
const EFFORT_USAGE = 'Use /effort [low|medium|high|default].';
const FEEDBACK_USAGE = 'Use /feedback [bug|idea] <text>.';
const REPORT = /^(?:(?<kind>bug|idea)(?=\s|$))?(?<text>[\s\S]*)$/i;
/** The contract's limits on a report; longer client values are cut rather than refused. */
const TEXT_MAX = 5000;
const USER_AGENT_MAX = 512;
const PATH_MAX = 2048;
const APP_VERSION_MAX = 64;
const HTTP_TOO_MANY = 429;

/** The level to save (null clears it), or undefined when the word is not a level. */
function parseEffort(word: string): AgentEffort | null | undefined {
  const wanted = word.toLowerCase();
  if (wanted === 'default') return null;
  const parsed = AgentEffort.safeParse(wanted);
  return parsed.success ? parsed.data : undefined;
}

/** False only when the catalogue says the agent's model takes no effort; else the server decides. */
async function takesEffort(ctx: CommandContext, detail: AgentDetail): Promise<boolean> {
  const { provider, model } = detail.effective_model ?? {
    provider: detail.model_provider,
    model: detail.model_id,
  };
  const { models } = await ctx.api.listModels();
  const option = models.find((m) => m.provider === provider && m.model === model);
  return option?.supports_effort !== false;
}

/** The agent as read now, or undefined after saying its model has no effort setting. */
async function readAgent(ctx: CommandContext, agentId: string): Promise<AgentDetail | undefined> {
  const detail = await ctx.api.getAgentDetail(agentId);
  if (await takesEffort(ctx, detail)) return detail;
  fail(ctx, NO_EFFORT);
  return undefined;
}

async function showEffort(ctx: CommandContext, { agent }: AgentTarget): Promise<void> {
  const detail = await readAgent(ctx, agent.id);
  if (!detail) return;
  const title = `Effort of ${formatHandle(agent.handle)}: ${detail.effort ?? 'default'}`;
  ctx.notify({ title, body: EFFORT_USAGE });
}

async function reportSaveError(
  ctx: CommandContext,
  agent: AgentTarget['agent'],
  error: unknown,
): Promise<void> {
  if (error instanceof ApiError && error.reason === 'effort_unsupported') {
    return fail(ctx, NO_EFFORT);
  }
  if (!(error instanceof ProfileConflictError)) throw error;
  const current = await ctx.api.getAgent(agent.id);
  const title = `Effort of ${formatHandle(agent.handle)} not changed`;
  ctx.onAgentSaved?.(current);
  const now = current.effort ?? 'default';
  fail(ctx, title, `The agent was changed elsewhere. Current: ${now}. Run /effort again.`);
}

interface EffortSave {
  client: AgentEffortApi;
  agent: AgentTarget['agent'];
  effort: AgentEffort | null;
}

async function saveEffort(ctx: CommandContext, save: EffortSave): Promise<void> {
  const { client, agent, effort } = save;
  const detail = await readAgent(ctx, agent.id);
  if (!detail) return;
  const handle = formatHandle(agent.handle);
  if (detail.version === null) return fail(ctx, `The effort of ${handle} cannot be changed`);
  try {
    const saved = await client.putAgentEffort(agent.id, effort, detail.version);
    ctx.onAgentSaved?.(saved);
  } catch (error) {
    return reportSaveError(ctx, agent, error);
  }
  ctx.notify({ title: `Effort of ${handle} set to ${effort ?? 'default'}` });
}

function setEffort(ctx: CommandContext, { agent, text }: AgentTarget): void | Promise<void> {
  const effort = parseEffort(text);
  if (effort === undefined) return fail(ctx, `Unknown effort ${text}`, EFFORT_USAGE);
  const client = ctx.api.agentEffort;
  if (!client) return fail(ctx, 'Effort cannot be changed here');
  const save = { client, agent, effort };
  return attempt(ctx, 'Could not change the effort', () => saveEffort(ctx, save));
}

const effortCommand = agentCommand(
  {
    name: 'effort',
    argsHint: '[@handle] [low|medium|high|default]',
    description: 'Show or change the reasoning effort',
  },
  (ctx, target) =>
    target.text === ''
      ? attempt(ctx, 'Could not load the effort', () => showEffort(ctx, target))
      : setEffort(ctx, target),
);

function parseReport(raw: string): { kind: FeedbackKind; text: string } {
  const groups = REPORT.exec(raw)?.groups;
  const kind = (groups?.kind?.toLowerCase() ?? 'other') as FeedbackKind;
  return { kind, text: (groups?.text ?? '').trim() };
}

/** Where the report is sent from; the path carries no query or fragment. */
function clientInfo() {
  const version = getWebBuild().version;
  return {
    userAgent: window.navigator.userAgent.slice(0, USER_AGENT_MAX),
    path: window.location.pathname.slice(0, PATH_MAX),
    ...(version ? { appVersion: version.slice(0, APP_VERSION_MAX) } : {}),
  };
}

function sendFailure(error: unknown): string {
  if (isUnauthorized(error)) return describeApiError(error);
  if (error instanceof ApiError && error.status === HTTP_TOO_MANY) {
    return 'You have sent too many reports. Try again later.';
  }
  return 'Your feedback was not sent. Try again later.';
}

/** Throws on a failure, so the composer reports it and puts the typed report back. */
async function sendFeedback(ctx: CommandContext, { raw }: CommandArgs): Promise<void> {
  const report = parseReport(raw);
  if (report.text === '') return fail(ctx, 'Write your feedback', FEEDBACK_USAGE);
  if (report.text.length > TEXT_MAX) {
    throw new Error(`Feedback can be at most ${String(TEXT_MAX)} characters.`);
  }
  const client = ctx.api.feedback;
  if (!client) throw new Error('Feedback cannot be sent here.');
  const agentId = ctx.surface === 'chat' ? { agentId: ctx.agent.id } : {};
  const input = { ...report, ...agentId, threadId: ctx.threadId, client: clientInfo() };
  try {
    await client.createFeedback(input);
  } catch (error) {
    throw new Error(sendFailure(error), { cause: error });
  }
  ctx.notify({ title: 'Feedback sent', body: 'Thank you.' });
}

const feedbackCommand: SlashCommand = {
  name: 'feedback',
  argsHint: '[bug|idea] <text>',
  freeText: true,
  description: 'Send feedback about the app',
  surfaces: ['room', 'chat'],
  run: sendFeedback,
};

/** `/effort` and `/feedback`. */
export const settingsCommands: readonly SlashCommand[] = [effortCommand, feedbackCommand];
