import { act, createEvent, fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentRail } from './AgentRail';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active' };

function renderRail() {
  render(<AgentRail agents={[ATLAS, BOLT]} selectedId="A1" onSelect={jest.fn()} />);
  return screen.getAllByRole('button').map((b) => b);
}

describe('rail tooltip', () => {
  it('shows the handle on hover and hides it on leave', () => {
    const [, bolt] = renderRail();
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.pointerEnter(bolt);
    expect(screen.getByRole('tooltip')).toHaveTextContent('@bolt');
    fireEvent.pointerLeave(bolt);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('shows the handle on keyboard focus and hides it on blur', () => {
    const [atlas] = renderRail();
    act(() => atlas.focus());
    expect(screen.getByRole('tooltip')).toHaveTextContent('@atlas');
    act(() => atlas.blur());
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('dismisses on Escape', () => {
    const [atlas] = renderRail();
    act(() => atlas.focus());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('does not show for touch pointers', () => {
    const [atlas] = renderRail();
    // jsdom has no PointerEvent, so the init dictionary would drop pointerType.
    const enter = createEvent.pointerEnter(atlas);
    Object.defineProperty(enter, 'pointerType', { value: 'touch' });
    fireEvent(atlas, enter);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('keeps the row name as the handle', () => {
    renderRail();
    expect(screen.getByRole('button', { name: /@bolt/ })).toBeInTheDocument();
  });

  it('names the Shared files item on hover, focus and leave', () => {
    render(
      <AgentRail agents={[ATLAS]} selectedId="A1" onSelect={jest.fn()} onSharedFiles={jest.fn()} />,
    );
    const item = screen.getByRole('button', { name: 'Shared files' });
    fireEvent.pointerEnter(item);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Shared files');
    fireEvent.pointerLeave(item);
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => item.focus());
    expect(screen.getByRole('tooltip')).toHaveTextContent('Shared files');
  });
});
