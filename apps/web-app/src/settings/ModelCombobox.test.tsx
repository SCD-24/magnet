import { fireEvent, render, screen, within } from '@testing-library/react';
import { ModelCombobox } from './ModelCombobox';
import { pinValue } from './useModelPicker';

const MODELS = [
  {
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    display_name: 'Claude Sonnet 4',
    default_for: [],
  },
  {
    provider: 'openai',
    model: 'gpt-4o',
    display_name: 'GPT-4o',
    default_for: [],
    context_length: 128000,
  },
  {
    provider: 'openrouter',
    model: 'meta-llama/llama-3.1-70b-instruct',
    display_name: 'Llama 3.1 70B Instruct',
    default_for: [],
  },
  {
    provider: 'openrouter',
    model: 'meta-llama/llama-3.1-8b-instruct',
    display_name: 'Llama 3.1 8B Instruct',
    default_for: [],
  },
];
const LLAMA70 = pinValue('openrouter', 'meta-llama/llama-3.1-70b-instruct');

function setup(props: Partial<Parameters<typeof ModelCombobox>[0]> = {}) {
  const onChange = jest.fn();
  render(
    <ModelCombobox
      id="m"
      label="Model"
      models={MODELS}
      value=""
      savedValue=""
      onChange={onChange}
      {...props}
    />,
  );
  return { onChange, input: screen.getByRole('combobox', { name: 'Model' }) };
}

function key(input: HTMLElement, name: string): void {
  fireEvent.keyDown(input, { key: name });
}

describe('ModelCombobox', () => {
  it('shows the selected label when closed and a collapsed listbox', () => {
    const { input } = setup({ value: pinValue('openai', 'gpt-4o') });
    expect(input).toHaveValue('GPT-4o');
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
  });

  it('opens on focus with labelled provider groups and context length', () => {
    const { input } = setup();
    fireEvent.focus(input);
    expect(input).toHaveAttribute('aria-expanded', 'true');
    expect(input).toHaveAttribute('aria-controls', screen.getByRole('listbox').id);
    for (const name of ['anthropic', 'openai', 'openrouter']) {
      expect(screen.getByRole('group', { name })).toBeInTheDocument();
    }
    const defaults = screen.getByRole('option', { name: 'Platform default (not pinned)' });
    expect(defaults).toBeInTheDocument();
    const gpt = screen.getByRole('option', { name: /GPT-4o.*gpt-4o.*128k context/ });
    expect(gpt).toBeInTheDocument();
  });

  it("filters on typing 'llama'", () => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: 'llama' } });
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(2);
    expect(screen.queryByRole('group', { name: 'openai' })).not.toBeInTheDocument();
    const group = screen.getByRole('group', { name: 'openrouter' });
    expect(within(group).getAllByRole('option')).toHaveLength(2);
  });

  it('shows a message when nothing matches', () => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: 'zzzz' } });
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
    expect(screen.getByText('No matching models.')).toBeInTheDocument();
  });

  it('selects with ArrowDown and Enter and closes', () => {
    const { input, onChange } = setup();
    fireEvent.change(input, { target: { value: 'llama' } });
    key(input, 'ArrowDown');
    expect(input).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[1].id);
    key(input, 'Enter');
    const small = pinValue('openrouter', 'meta-llama/llama-3.1-8b-instruct');
    expect(onChange).toHaveBeenCalledWith(small);
    expect(input).toHaveAttribute('aria-expanded', 'false');
  });

  it('supports Home, End and ArrowUp', () => {
    const { input, onChange } = setup();
    fireEvent.focus(input);
    key(input, 'End');
    key(input, 'ArrowUp');
    key(input, 'Enter');
    expect(onChange).toHaveBeenCalledWith(LLAMA70);
    fireEvent.focus(input);
    key(input, 'End');
    key(input, 'Home');
    key(input, 'Enter');
    expect(onChange).toHaveBeenLastCalledWith('');
  });

  it('selects an option on click', () => {
    const { onChange } = setup();
    fireEvent.focus(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: /GPT-4o/ }));
    expect(onChange).toHaveBeenCalledWith(pinValue('openai', 'gpt-4o'));
  });

  it('closes on Escape and on blur without selecting', () => {
    const { input, onChange } = setup();
    fireEvent.focus(input);
    key(input, 'Escape');
    expect(input).toHaveAttribute('aria-expanded', 'false');
    fireEvent.change(input, { target: { value: 'gpt' } });
    expect(input).toHaveAttribute('aria-expanded', 'true');
    fireEvent.blur(input);
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(input).toHaveValue('Platform default (not pinned)');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('lists a saved model missing from the catalogue as unavailable', () => {
    const saved = pinValue('openai', 'retired');
    const { input } = setup({ value: saved, savedValue: saved });
    expect(input).toHaveValue('retired (unavailable)');
    fireEvent.focus(input);
    expect(screen.getByRole('option', { name: /retired \(unavailable\)/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('caps rendered rows and says how many more there are', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({
      provider: i % 2 ? 'openai' : 'openrouter',
      model: `vendor/model-${i}`,
      display_name: `Model ${i}`,
      default_for: [],
    }));
    const { input } = setup({ models: many });
    const start = performance.now();
    fireEvent.change(input, { target: { value: 'model' } });
    expect(performance.now() - start).toBeLessThan(1000);
    expect(screen.getAllByRole('option').length).toBeLessThanOrEqual(101);
    expect(screen.getByText(/400 more – keep typing/)).toBeInTheDocument();
  });

  it('is disabled and flags invalid via aria-invalid', () => {
    const { input } = setup({ disabled: true, invalid: true, describedBy: 'x' });
    expect(input).toBeDisabled();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', 'x');
  });
});
