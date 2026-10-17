import { render, screen } from '@testing-library/react';
import { ModelBadge } from './ModelBadge';
import { modelFamily } from './modelLabel';

describe('modelFamily', () => {
  it.each([
    ['grok-4', 'grok'],
    ['claude-sonnet', 'claude'],
    ['GPT-5', 'gpt'],
    ['gemini-2.5-pro', 'gemini'],
    ['llama-3', 'local'],
    [undefined, 'local'],
  ])('maps %s to %s', (model_id, family) => {
    expect(modelFamily({ model_id })).toBe(family);
  });
});

describe('ModelBadge', () => {
  it('shows the model id and its family', () => {
    const { container } = render(<ModelBadge agent={{ model_id: 'claude-sonnet' }} />);
    expect(screen.getByText('claude-sonnet')).toBeInTheDocument();
    const badge = container.firstElementChild;
    expect(badge).toHaveAttribute('data-model', 'claude');
    expect(badge).toHaveClass('model-badge');
    expect(badge).not.toHaveClass('model-badge-compact');
  });

  it('falls back to the default label and the local family', () => {
    const { container } = render(<ModelBadge agent={{}} />);
    expect(screen.getByText('Default model')).toBeInTheDocument();
    expect(container.firstElementChild).toHaveAttribute('data-model', 'local');
  });

  it('renders the compact size and the label id', () => {
    const { container } = render(<ModelBadge agent={{ model_id: 'gpt-5' }} compact labelId="x" />);
    expect(container.firstElementChild).toHaveClass('model-badge-compact');
    expect(screen.getByText('gpt-5')).toHaveAttribute('id', 'x');
  });

  it('hides the dot from assistive tech', () => {
    const { container } = render(<ModelBadge agent={{ model_id: 'grok-4' }} />);
    expect(container.querySelector('.model-badge-dot')).toHaveAttribute('aria-hidden', 'true');
  });
});
