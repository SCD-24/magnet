import { BUILTIN_AGENT_TEMPLATES } from '@magnet/api-contract/agent-templates';
import { BUILTIN_SETUPS } from '@magnet/api-contract/setups';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { SetupItem } from '../agents/setupsApi';
import type { AgentTemplateItem } from './agentTemplatesApi';
import { TemplateEditor } from './TemplateEditor';

const WRITER_KEY = 'custom-01arz3ndektsv4rrffq69g5fav';
const GENERAL_ITEM: SetupItem = {
  key: 'general',
  builtin: true,
  title: 'General',
  description: BUILTIN_SETUPS[0].description,
  tools: [],
  skills: [],
  subAgents: true,
  adds: [],
};
const WRITER_ITEM: SetupItem = {
  ...GENERAL_ITEM,
  key: WRITER_KEY,
  builtin: false,
  title: 'Writer',
  description: '',
  adds: [{ tool_id: 'files', actions: ['write'] }],
};
const builtin = (key: string): AgentTemplateItem => {
  const found = BUILTIN_AGENT_TEMPLATES.find((t) => t.key === key);
  if (!found) throw new Error(`no built-in template ${key}`);
  return { ...found, builtin: true, customized: false };
};
const DEV = builtin('dev');

async function renderEditor(template: AgentTemplateItem, listSetups: () => Promise<SetupItem[]>) {
  const save = jest.fn().mockResolvedValue(undefined);
  await act(async () => {
    render(
      <TemplateEditor
        template={template}
        save={save}
        listSetups={listSetups}
        onUnauthorized={jest.fn()}
        onClose={jest.fn()}
        onSaved={jest.fn()}
      />,
    );
  });
  return { save };
}

const setupSelect = (): HTMLSelectElement => screen.getByRole('combobox', { name: 'Setup' });
const texts = (template: AgentTemplateItem) => ({
  title: template.title,
  description: template.description,
  instructions: template.instructions,
});

async function submit(): Promise<void> {
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })));
}

describe('TemplateEditor setup', () => {
  it('shows General for an unlisted setup key and saves the stored key when untouched', async () => {
    expect(DEV.setupKey).toBe('developer');
    const { save } = await renderEditor(DEV, async () => [GENERAL_ITEM, WRITER_ITEM]);
    expect(setupSelect()).toHaveValue('general');
    await submit();
    expect(save).toHaveBeenCalledWith({ ...texts(DEV), setupKey: 'developer' });
  });

  it('selects a listed setup key and saves the chosen one', async () => {
    const template = { ...DEV, setupKey: WRITER_KEY };
    const { save } = await renderEditor(template, async () => [GENERAL_ITEM, WRITER_ITEM]);
    expect(setupSelect()).toHaveValue(WRITER_KEY);
    fireEvent.change(setupSelect(), { target: { value: 'general' } });
    await submit();
    expect(save).toHaveBeenCalledWith({ ...texts(DEV), setupKey: 'general' });
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('down'))],
    [
      'throws',
      () => {
        throw new TypeError('listSetups is not a function');
      },
    ],
  ])('offers only General and shows no error when the list %s', async (_how, listSetups) => {
    await renderEditor(DEV, listSetups as () => Promise<SetupItem[]>);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['General']);
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
  });
});
