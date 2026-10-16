import { fireEvent, render, screen } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import { readFixture } from '../test/contractFixtures';
import { ModelSection } from './ModelSection';

export const STALE_TEXT = 'This agent was changed elsewhere. Showing its current model.';
export const OPENAI = JSON.stringify(['openai', 'gpt-4o']);
export const ANTHROPIC = JSON.stringify(['anthropic', 'claude-sonnet-4']);
export const OPENAI_LABEL = 'GPT-4o';
export const ANTHROPIC_LABEL = 'Claude Sonnet 4';
export const DEFAULT_LABEL = 'Platform default (not pinned)';
const LABELS: Record<string, string> = {
  [OPENAI]: OPENAI_LABEL,
  [ANTHROPIC]: ANTHROPIC_LABEL,
  '': DEFAULT_LABEL,
};
export const AGENT: Agent = {
  id: '01J0000000000000000000AGNT',
  handle: 'triage-bot',
  status: 'active',
  version: 3,
  model_provider: null,
  model_id: null,
};

/** Mock API with a successful catalogue. */
export function makeApi() {
  return {
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    setAgentModel: jest.fn(),
    getAgent: jest.fn(),
  };
}

/** Renders ModelSection with mock callbacks. */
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

/** Reads an agent fixture. */
export function fixtureAgent(name: string): Agent {
  return readFixture(name) as Agent;
}

/** Opens the combobox and clicks the option for an encoded pin. */
export async function pick(value: string) {
  const select = await screen.findByRole('combobox', { name: 'Model' });
  fireEvent.focus(select);
  const options = await screen.findAllByRole('option');
  const name = LABELS[value];
  fireEvent.click(options.find((o) => o.textContent?.startsWith(name)) as HTMLElement);
  return select;
}

/** Clicks Save and, when the confirm step appears, Confirm and save. */
export function save(): void {
  fireEvent.click(screen.getByRole('button', { name: 'Save model' }));
  const confirm = screen.queryByRole('button', { name: 'Confirm and save' });
  if (confirm) fireEvent.click(confirm);
}

/** An ApiError built from a fixture body. */
export function reject(status: number, name: string): ApiError {
  return new ApiError(status, 'unknown', '', readFixture(name));
}
