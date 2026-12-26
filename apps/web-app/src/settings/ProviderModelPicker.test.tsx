import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { isIncomplete } from './modelPin';
import { ProviderModelPicker, type ProviderModelPickerProps } from './ProviderModelPicker';
import { pinValue, type ModelOptions } from './useModelPicker';

const MODELS: ModelOptions = [
  { provider: 'openai', model: 'gpt-4o', display_name: 'GPT-4o', default_for: [] },
  {
    provider: 'anthropic',
    model: 'sonnet',
    display_name: 'Claude Sonnet',
    default_for: [],
    context_length: 200000,
  },
  { provider: 'openai', model: 'gpt-mini', display_name: 'GPT Mini', default_for: [] },
  { provider: 'acme', model: 'acme-1', display_name: 'Acme One', default_for: [] },
];
const GPT = pinValue('openai', 'gpt-4o');
const SONNET = pinValue('anthropic', 'sonnet');
const RETIRED = pinValue('openai', 'retired');
const INCOMPLETE = 'Choose a model for this provider.';

type Props = Partial<ProviderModelPickerProps>;

function setup(props: Props = {}) {
  const onChange = jest.fn();
  const initial = props.value ?? '';
  function Host(changed: Props) {
    const [value, setValue] = useState(initial);
    const change = (next: string): void => {
      onChange(next);
      setValue(next);
    };
    return (
      <ProviderModelPicker
        id="p"
        providerName="Provider"
        modelName="Model"
        emptyLabel="Not set"
        missing="gone"
        models={MODELS}
        saved=""
        {...props}
        {...changed}
        value={value}
        onChange={change}
      />
    );
  }
  const view = render(<Host />);
  return { onChange, update: (changed: Props) => view.rerender(<Host {...changed} />) };
}

const field = (name: string): HTMLElement => screen.getByRole('combobox', { name });
const rows = (name: string): (string | null | undefined)[] =>
  within(screen.getByRole('listbox', { name }))
    .queryAllByRole('option')
    .map((row) => row.firstElementChild?.textContent);

function open(name: string): (string | null | undefined)[] {
  fireEvent.focus(field(name));
  return rows(name);
}

function pick(name: string, option: RegExp): void {
  fireEvent.focus(field(name));
  fireEvent.click(screen.getByRole('option', { name: option }));
}

function key(name: string, pressed: string): boolean {
  return fireEvent.keyDown(field(name), { key: pressed });
}

describe('ProviderModelPicker lists', () => {
  it('lists each provider with models once, by display name or else by id', () => {
    setup();
    expect(open('Provider')).toEqual(['Not set', 'OpenAI', 'Anthropic', 'acme']);
  });

  it('keeps Model disabled until a provider is chosen', () => {
    setup();
    expect(field('Model')).toBeDisabled();
    expect(field('Model')).toHaveAttribute('placeholder', 'Choose a provider first');
    pick('Provider', /OpenAI/);
    expect(field('Model')).toBeEnabled();
    expect(open('Model')).toEqual(['GPT-4o', 'GPT Mini']);
  });

  it('searches providers by name or id, and only the models of the chosen one', () => {
    setup({ value: GPT, saved: GPT });
    fireEvent.change(field('Provider'), { target: { value: 'ANTHRO' } });
    expect(rows('Provider')).toEqual(['Anthropic']);
    fireEvent.blur(field('Provider'));
    fireEvent.change(field('Model'), { target: { value: 'gpt-MINI' } });
    expect(rows('Model')).toEqual(['GPT Mini']);
    fireEvent.change(field('Model'), { target: { value: 'sonnet' } });
    expect(rows('Model')).toEqual([]);
    expect(screen.getByText('No matching models.')).toBeInTheDocument();
  });

  it('shows the model id and the context length in the list', () => {
    setup({ value: SONNET, saved: SONNET });
    fireEvent.focus(field('Model'));
    expect(
      screen.getByRole('option', { name: 'Claude Sonnet sonnet · 200k context' }),
    ).toBeVisible();
  });
});

describe('ProviderModelPicker changing provider', () => {
  it('clears the model, says so on the field, and picks none itself', () => {
    const { onChange } = setup({ value: GPT, saved: GPT });
    pick('Provider', /Anthropic/);
    expect(isIncomplete(onChange.mock.calls[0][0])).toBe(true);
    expect(field('Model')).toHaveValue('');
    expect(field('Model')).toHaveAttribute('aria-invalid', 'true');
    expect(field('Model')).toHaveAccessibleDescription(INCOMPLETE);
    expect(field('Provider')).not.toHaveAccessibleDescription(INCOMPLETE);
    pick('Model', /Claude Sonnet/);
    expect(onChange).toHaveBeenLastCalledWith(SONNET);
    expect(screen.queryByText(INCOMPLETE)).toBeNull();
  });

  it('restores the saved model when the saved provider is chosen again', () => {
    const { onChange } = setup({ value: GPT, saved: GPT });
    pick('Provider', /Anthropic/);
    pick('Provider', /OpenAI/);
    expect(onChange).toHaveBeenLastCalledWith(GPT);
    expect(field('Model')).toHaveValue('GPT-4o');
  });

  it('keeps an unsaved model when its own provider is chosen again', () => {
    const { onChange } = setup({ value: pinValue('openai', 'gpt-mini'), saved: GPT });
    pick('Provider', /OpenAI/);
    expect(onChange).toHaveBeenLastCalledWith(pinValue('openai', 'gpt-mini'));
  });

  it('goes back to the empty value with the empty choice', () => {
    const { onChange } = setup({ value: GPT, saved: GPT });
    pick('Provider', /Not set/);
    expect(onChange).toHaveBeenLastCalledWith('');
    expect(field('Model')).toBeDisabled();
    expect(screen.queryByText(INCOMPLETE)).toBeNull();
  });
});

describe('ProviderModelPicker with one model id at two providers', () => {
  const shared = (provider: string, display_name: string): ModelOptions[number] => ({
    provider,
    model: 'shared',
    display_name,
    default_for: [],
  });
  const models = [shared('openai', 'Shared direct'), shared('openrouter', 'Shared routed')];

  it('offers and saves the model of the chosen provider only', () => {
    const saved = pinValue('openai', 'shared');
    const { onChange } = setup({ models, value: saved, saved });
    expect(field('Model')).toHaveValue('Shared direct');
    pick('Provider', /OpenRouter/);
    expect(field('Model')).toHaveValue('');
    expect(open('Model')).toEqual(['Shared routed']);
    pick('Model', /Shared routed/);
    expect(onChange).toHaveBeenLastCalledWith(pinValue('openrouter', 'shared'));
    expect(field('Provider')).toHaveValue('OpenRouter');
    expect(field('Model')).toHaveValue('Shared routed');
  });
});

describe('ProviderModelPicker keyboard', () => {
  it('chooses a provider and then a model without a mouse', () => {
    const { onChange } = setup();
    fireEvent.change(field('Provider'), { target: { value: 'openai' } });
    expect(key('Provider', 'Enter')).toBe(false);
    fireEvent.focus(field('Model'));
    expect(field('Model')).not.toHaveAttribute('aria-activedescendant');
    key('Model', 'Enter');
    expect(field('Model')).toHaveValue('');
    fireEvent.focus(field('Model'));
    key('Model', 'End');
    key('Model', 'ArrowUp');
    key('Model', 'ArrowDown');
    key('Model', 'Home');
    key('Model', 'Enter');
    expect(onChange).toHaveBeenLastCalledWith(GPT);
  });

  it.each(['Escape', 'blur'])('drops typed text on %s', (leave) => {
    const { onChange } = setup({ value: GPT, saved: GPT });
    fireEvent.change(field('Model'), { target: { value: 'mini' } });
    if (leave === 'blur') fireEvent.blur(field('Model'));
    else key('Model', 'Escape');
    expect(field('Model')).toHaveValue('GPT-4o');
    expect(field('Model')).toHaveAttribute('aria-expanded', 'false');
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('ProviderModelPicker with a saved choice that is gone', () => {
  it('marks a gone model in the Model field only, and Enter keeps it', () => {
    const { onChange } = setup({ value: RETIRED, saved: RETIRED });
    expect(field('Provider')).toHaveValue('OpenAI');
    expect(field('Model')).toHaveValue('retired (gone)');
    expect(open('Model')).toEqual(['GPT-4o', 'GPT Mini', 'retired (gone)']);
    expect(field('Model')).not.toHaveAttribute('aria-activedescendant');
    expect(key('Model', 'Enter')).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('marks a gone provider in the Provider field only, and Enter keeps it', () => {
    const saved = pinValue('gemini', 'flash');
    const { onChange } = setup({ value: saved, saved });
    expect(field('Provider')).toHaveValue('Google Gemini (gone)');
    expect(field('Model')).toHaveValue('flash');
    for (const name of ['Provider', 'Model']) {
      fireEvent.focus(field(name));
      expect(key(name, 'Enter')).toBe(false);
      fireEvent.blur(field(name));
    }
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('ProviderModelPicker without a catalogue', () => {
  it('shows the saved choice unmarked, and Enter keeps it when the list arrives', () => {
    const { onChange, update } = setup({ value: GPT, saved: GPT, models: null, status: 'ok' });
    expect(field('Provider')).toHaveValue('OpenAI');
    expect(field('Model')).toHaveValue('gpt-4o');
    fireEvent.focus(field('Model'));
    update({ models: MODELS });
    key('Model', 'Enter');
    fireEvent.focus(field('Provider'));
    key('Provider', 'Enter');
    expect(onChange.mock.calls.filter(([next]) => next !== GPT)).toEqual([]);
    expect(field('Provider')).toHaveValue('OpenAI');
    expect(field('Model')).toHaveValue('GPT-4o');
  });

  it.each([
    ['provider_disconnected', 'OpenAI (gone)', 'gpt-4o'],
    ['model_unavailable', 'OpenAI', 'gpt-4o (gone)'],
  ] as const)('trusts the server status %s', (status, provider, model) => {
    setup({ value: GPT, saved: GPT, models: null, status });
    expect(field('Provider')).toHaveValue(provider);
    expect(field('Model')).toHaveValue(model);
  });
});

describe('ProviderModelPicker errors', () => {
  it.each([
    [GPT, 'Model', 'Provider'],
    ['', 'Provider', 'Model'],
  ])('ties an outside error for %j to the %s field', (value, withError, without) => {
    render(<p id="outside">It failed.</p>);
    setup({ value, saved: value, invalid: true, errorId: 'outside' });
    expect(field(withError)).toHaveAccessibleDescription('It failed.');
    expect(field(withError)).toHaveAttribute('aria-invalid', 'true');
    expect(field(without)).not.toHaveAccessibleDescription('It failed.');
  });

  it('disables both fields', () => {
    setup({ value: GPT, saved: GPT, disabled: true });
    expect(field('Provider')).toBeDisabled();
    expect(field('Model')).toBeDisabled();
  });
});
