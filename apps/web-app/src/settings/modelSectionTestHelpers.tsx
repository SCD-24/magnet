import { fireEvent, render, screen } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import { readFixture } from '../test/contractFixtures';
import { ModelSection } from './ModelSection';
import { providerLabel } from './providerNames';

export const STALE_TEXT = 'This agent was changed elsewhere. Showing its current model.';
export const OPENAI = JSON.stringify(['openai', 'gpt-4o']);
export const ANTHROPIC = JSON.stringify(['anthropic', 'claude-sonnet-4']);
export const OPENAI_LABEL = 'GPT-4o';
export const ANTHROPIC_LABEL = 'Claude Sonnet 4';
export const DEFAULT_LABEL = 'Platform default (not pinned)';
const LABELS: Record<string, string> = {
  [OPENAI]: OPENAI_LABEL,
  [ANTHROPIC]: ANTHROPIC_LABEL,
};
export const AGENT: Agent = {
  id: '01J0000000000000000000AGNT',
  handle: 'triage-bot',
  status: 'active',
  version: 3,
  model_provider: null,
  model_id: null,
};

export function makeApi() {
  return {
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    setAgentModel: jest.fn(),
    getAgent: jest.fn(),
  };
}

export function setup(api = makeApi(), agent: Agent = AGENT) {
  const onUnauthorized = jest.fn();
  const onAgentChanged = jest.fn();
  render(
    <ModelSection
      api={api as never}
      agent={agent}
      onUnauthorized={onUnauthorized}
      onAgentChanged={onAgentChanged}
    />,
  );
  return { api, onUnauthorized, onAgentChanged };
}

export function fixtureAgent(name: string): Agent {
  return readFixture(name) as Agent;
}

export async function pickOption(field: string, label: string): Promise<HTMLElement> {
  const input = await screen.findByRole('combobox', { name: field });
  fireEvent.focus(input);
  const options = await screen.findAllByRole('option');
  fireEvent.click(options.find((o) => o.textContent?.startsWith(label)) as HTMLElement);
  return input;
}

export async function pick(value: string): Promise<HTMLElement> {
  if (value === '') return pickOption('Provider', DEFAULT_LABEL);
  const [provider] = JSON.parse(value) as [string];
  await pickOption('Provider', providerLabel(provider));
  return pickOption('Model', LABELS[value]);
}

export function save(): void {
  fireEvent.click(screen.getByRole('button', { name: 'Save model' }));
}

export function reject(status: number, name: string): ApiError {
  return new ApiError(status, 'unknown', '', readFixture(name));
}
