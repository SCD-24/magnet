import { BrainMode, type AgentUsage, type AgentUsageModel } from '@magnet/api-contract';
import { formatCost } from '../../agents/formatCost';
import type { Api, Approval } from '../../api';
import { approvalDomId } from '../ApprovalCard';
import { formatHandle } from '../handle';
import {
  agentCommand,
  attempt,
  fail,
  notifyPaged,
  resolveAgent,
  type AgentTarget,
} from './agentCommandSupport';
import type { CommandArgs, CommandContext, SlashCommand } from './types';

const COUNT = new Intl.NumberFormat('en-US');
const ISO_DATE_LENGTH = 10;

const day = (timestamp: string): string => timestamp.slice(0, ISO_DATE_LENGTH);

function usageLine(row: Omit<AgentUsageModel, 'provider' | 'model'>): string {
  const tokens = `${COUNT.format(row.input_tokens)} in, ${COUNT.format(row.output_tokens)} out`;
  const cost = formatCost(row.cost_usd_micros, row.cost_complete);
  return `${COUNT.format(row.calls)} calls, ${tokens}, ${cost}`;
}

function usageItems(usage: AgentUsage) {
  return [...usage.by_model]
    .sort((a, b) => b.cost_usd_micros - a.cost_usd_micros)
    .map((row) => ({
      label: row.provider === '' ? row.model : `${row.provider}/${row.model}`,
      detail: usageLine(row),
    }));
}

async function showUsage(ctx: CommandContext, { agent }: AgentTarget): Promise<void> {
  const usage = await ctx.api.getAgentUsage(agent.id);
  const period = `${day(usage.from)} to ${day(usage.to)}`;
  const title = `Usage of ${formatHandle(agent.handle)}, ${period}`;
  const body = usage.totals.calls === 0 ? 'No model calls yet.' : usageLine(usage.totals);
  notifyPaged(ctx, { title, body }, usageItems(usage));
}

const usageCommand = agentCommand(
  { name: 'usage', aliases: ['cost'], description: 'Show tokens and cost for this period' },
  (ctx, target) => attempt(ctx, 'Could not load usage', () => showUsage(ctx, target)),
);

async function pendingApprovals(api: Api, threadId: string): Promise<Approval[]> {
  const all: Approval[] = [];
  let after: string | undefined;
  do {
    const page = await api.listApprovals({ threadId, status: 'pending', after });
    all.push(...page.approvals);
    after = page.nextAfter ?? undefined;
  } while (after);
  return all;
}

function focusCard(ctx: CommandContext, approvalId: string): void {
  const card = document.getElementById(approvalDomId(approvalId));
  if (!card) return fail(ctx, 'That approval card is not on screen');
  card.scrollIntoView?.({ block: 'center' });
  card.focus();
}

function approvalItem(ctx: CommandContext, approval: Approval) {
  const { toolRef, destination } = approval.action;
  const agent = ctx.agents.find((known) => known.id === approval.agentId);
  const who = agent ? `${formatHandle(agent.handle)}, ` : '';
  return {
    label: [toolRef, destination].filter(Boolean).join(' on ') || 'Approval',
    detail: `${who}${approval.riskClass}`,
    run: () => focusCard(ctx, approval.id),
  };
}

/** Lists the thread's pending approvals, of one agent when `agentId` is given. */
async function showApprovals(ctx: CommandContext, agentId?: string): Promise<void> {
  const all = ctx.threadId ? await pendingApprovals(ctx.api, ctx.threadId) : [];
  const wanted = all.filter((a) => agentId === undefined || a.agentId === agentId);
  const head = {
    title: 'Pending approvals',
    body: wanted.length === 0 ? 'Nothing is waiting for you here.' : undefined,
  };
  const items = wanted.map((approval) => approvalItem(ctx, approval));
  notifyPaged(ctx, head, items);
}

/** In a room without a handle every member's approvals of the thread are listed. */
function runApprovals(ctx: CommandContext, args: CommandArgs): void | Promise<void> {
  const everyone = ctx.surface === 'room' && args.handle === undefined;
  const target = everyone ? undefined : resolveAgent(ctx, args);
  if (!everyone && !target) return;
  const only = ctx.surface === 'room' ? target?.agent.id : undefined;
  return attempt(ctx, 'Could not load approvals', () => showApprovals(ctx, only));
}

const approvalsCommand: SlashCommand = {
  name: 'approvals',
  argsHint: '[@handle]',
  description: 'List pending approvals in this thread',
  surfaces: ['room', 'chat'],
  run: runApprovals,
};

function runBrain(ctx: CommandContext, { agent, text }: AgentTarget): void | Promise<void> {
  const { brain } = ctx.api;
  if (!brain) return fail(ctx, 'The brain is not available');
  const wanted = BrainMode.safeParse(text.toLowerCase());
  if (text !== '' && !wanted.success) {
    return fail(ctx, `Unknown brain mode ${text}`, 'Use /brain off, shadow or on.');
  }
  const handle = formatHandle(agent.handle);
  return attempt(ctx, `Could not ${text ? 'save' : 'load'} the brain mode`, async () => {
    const setting = wanted.success
      ? await brain.setAgentMode(agent.id, wanted.data)
      : await brain.getAgentMode(agent.id);
    const verb = wanted.success ? 'set to' : 'is';
    ctx.notify({ title: `Brain mode of ${handle} ${verb} ${setting.mode}` });
  });
}

const brainCommand = agentCommand(
  { name: 'brain', argsHint: '[@handle] [off|shadow|on]', description: 'Show or set brain mode' },
  runBrain,
);

/** `/usage`, `/approvals` and `/brain`. */
export const reportCommands: readonly SlashCommand[] = [
  usageCommand,
  approvalsCommand,
  brainCommand,
];
