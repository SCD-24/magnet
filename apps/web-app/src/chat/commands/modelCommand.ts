import type { Agent as ContractAgent, AgentDetail, ModelOption } from '@magnet/api-contract';
import { classifySaveError, type SaveErrorKind } from '../../modelsApi';
import { formatHandle } from '../handle';
import { agentCommand, attempt, fail, notifyPaged, type AgentTarget } from './agentCommandSupport';
import type { CommandContext } from './types';

const SAVE_FAILURES: Readonly<Record<'unread' | 'unavailable', string>> = {
  unread: "Saved, but couldn't reload the agent. Run /model to check.",
  unavailable: 'That model is no longer available for your account. Choose another model.',
};

const idOf = (option: Pick<ModelOption, 'provider' | 'model'>): string =>
  `${option.provider}/${option.model}`;

function pinText(agent: Pick<ContractAgent, 'model_provider' | 'model_id'>): string {
  const { model_provider: provider, model_id: model } = agent;
  return provider && model ? idOf({ provider, model }) : 'not pinned (uses the default)';
}

function currentText(detail: AgentDetail): string {
  const effective = detail.effective_model;
  if (detail.model_id !== null || !effective?.model) return pinText(detail);
  return `${idOf(effective)} (default)`;
}

async function showModels(ctx: CommandContext, { agent }: AgentTarget): Promise<void> {
  const [detail, catalogue] = await Promise.all([
    ctx.api.getAgentDetail(agent.id),
    ctx.api.listModels(),
  ]);
  const partial = catalogue.degraded ? ' Some providers could not be loaded.' : '';
  const head = {
    title: `Model of ${formatHandle(agent.handle)}`,
    body: `Current: ${currentText(detail)}\nSet one with /model <name>.${partial}`,
  };
  const items = catalogue.models.map((m) => ({ label: idOf(m), detail: m.display_name }));
  notifyPaged(ctx, head, items);
}

/** Options named by `name`: an exact provider/model wins over a bare model or display name. */
function matching(models: readonly ModelOption[], name: string): ModelOption[] {
  const wanted = name.toLowerCase();
  const exact = models.filter((m) => idOf(m).toLowerCase() === wanted);
  if (exact.length > 0) return exact;
  return models.filter((m) => [m.model, m.display_name].some((n) => n.toLowerCase() === wanted));
}

async function findModel(ctx: CommandContext, name: string): Promise<ModelOption | undefined> {
  const found = matching((await ctx.api.listModels()).models, name);
  const [option] = found;
  if (option && found.length === 1) return option;
  if (!option) {
    fail(ctx, `No model named ${name}`, 'Run /model to list the models.');
    return undefined;
  }
  const choices = found.map(idOf).join(', ');
  fail(ctx, `More than one model is named ${name}`, `Use one of: ${choices}`);
  return undefined;
}

async function reportSaveError(
  ctx: CommandContext,
  agent: AgentTarget['agent'],
  failure: SaveErrorKind,
): Promise<void> {
  const title = `Model of ${formatHandle(agent.handle)} not confirmed`;
  if (failure.kind === 'unread' || failure.kind === 'unavailable') {
    return fail(ctx, title, SAVE_FAILURES[failure.kind]);
  }
  const current = await ctx.api.getAgent(agent.id);
  ctx.onAgentSaved?.(current);
  const body = `It was changed elsewhere. Current: ${pinText(current)}. Run /model again.`;
  fail(ctx, title, body);
}

async function save(
  ctx: CommandContext,
  agent: AgentTarget['agent'],
  option: ModelOption,
): Promise<void> {
  const { version } = await ctx.api.getAgent(agent.id);
  const handle = formatHandle(agent.handle);
  if (version === null) return fail(ctx, `The model of ${handle} cannot be changed`);
  const { provider, model } = option;
  try {
    const request = { provider, model, expected_version: version };
    const saved = await ctx.api.setAgentModel(agent.id, request);
    ctx.onAgentSaved?.(saved);
  } catch (error) {
    const failure = classifySaveError(error);
    if (failure.kind === 'other') throw error;
    return reportSaveError(ctx, agent, failure);
  }
  ctx.notify({ title: `Model of ${handle} set to ${idOf(option)}` });
}

async function setModel(ctx: CommandContext, target: AgentTarget): Promise<void> {
  const option = await findModel(ctx, target.text);
  if (option) await save(ctx, target.agent, option);
}

/** `/model [name]`: shows the agent's model and the catalogue, or pins the named model. */
export const modelCommand = agentCommand(
  { name: 'model', argsHint: '[@handle] [name]', description: 'Show or change the model' },
  (ctx, target) =>
    target.text === ''
      ? attempt(ctx, 'Could not load the models', () => showModels(ctx, target))
      : attempt(ctx, 'Could not change the model', () => setModel(ctx, target)),
);
