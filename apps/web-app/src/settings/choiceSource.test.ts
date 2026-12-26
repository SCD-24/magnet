import { choiceSource } from './choiceSource';

describe('choiceSource labels', () => {
  const saved = { value: '["openai","gpt-mini"]', label: 'GPT Mini' };
  const { labelOf } = choiceSource([], saved);

  it('names a model that is no longer offered by its id', () => {
    expect(labelOf('["openrouter","llama"]')).toBe('llama (not connected)');
  });

  it.each(['', 'null', '{"model":"llama"}', '["openrouter"'])(
    'falls back to the raw value for %j',
    (value) => {
      expect(labelOf(value)).toBe(`${value} (not connected)`);
    },
  );
});

describe('choiceSource with an unknown catalogue', () => {
  const value = '["openai","gpt-mini"]';
  const missing = { known: false, suffix: 'not connected' };

  it.each([
    [false, 'gpt-mini'],
    [true, 'gpt-mini (not connected)'],
  ])('labels the saved value when the server refused it: %s', (refused, expected) => {
    const { labelOf } = choiceSource([], { value, label: 'gpt-mini', refused }, missing);
    expect(labelOf(value)).toBe(expected);
    expect(labelOf('["openrouter","llama"]')).toBe('llama');
  });

  it('keeps the saved row disabled', () => {
    const { view } = choiceSource([], { value, label: 'gpt-mini' }, missing);
    expect(view('')).toEqual([{ value, label: 'gpt-mini', disabled: true }]);
  });
});
