import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Agent } from '../api';
import { ProfileConflictError } from '../agentsApi';
import { ProfileSection } from './ProfileSection';

const ATLAS: Agent = {
  id: 'A1',
  handle: 'atlas',
  status: 'active',
  title: 'Architect',
  description: 'Designs things',
  instructions: 'Be brief.',
  version: 2,
};

function setup(agent: Agent = ATLAS) {
  const updateAgentProfile = jest.fn();
  const onSaved = jest.fn();
  render(
    <ProfileSection
      api={{ updateAgentProfile }}
      agent={agent}
      onSaved={onSaved}
      onUnauthorized={jest.fn()}
    />,
  );
  return { updateAgentProfile, onSaved };
}

const edit = (): void => {
  fireEvent.click(screen.getByRole('button', { name: 'Edit profile' }));
};

const savedStatus = (): HTMLElement => {
  const node = document.querySelector<HTMLElement>('.profile-status');
  if (!node) throw new Error('Profile saved live region is missing');
  return node;
};

describe('ProfileSection', () => {
  it('shows the profile read-only with an Edit profile button', () => {
    setup();
    expect(screen.getByText('Architect')).toBeInTheDocument();
    expect(screen.getByText('Designs things')).toBeInTheDocument();
    expect(screen.getByText('Be brief.')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('has no edit button for an archived agent', () => {
    setup({ ...ATLAS, status: 'archived' });
    expect(screen.queryByRole('button', { name: 'Edit profile' })).not.toBeInTheDocument();
    expect(screen.getByText("Archived agents can't be edited.")).toBeInTheDocument();
  });

  it('focuses the title when editing starts and keeps Save disabled until a change', () => {
    setup();
    edit();
    expect(screen.getByLabelText('Title')).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled();
  });

  it('shows a title error and disables Save for an empty title', () => {
    setup();
    edit();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: '  ' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Title is required');
    expect(screen.getByLabelText('Title')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled();
  });

  it('saves only the changed field and reports Profile saved', async () => {
    const { updateAgentProfile, onSaved } = setup();
    const saved = { ...ATLAS, title: 'Lead', version: 3 };
    updateAgentProfile.mockResolvedValue(saved);
    edit();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Lead' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved));
    expect(updateAgentProfile).toHaveBeenCalledWith('A1', 2, { title: 'Lead' });
    expect(await screen.findByText('Profile saved')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit profile' })).toHaveFocus();
  });

  it('cancel returns to the saved values', () => {
    setup();
    edit();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Other' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Architect')).toBeInTheDocument();
  });

  it('keeps the draft with a conflict note after a 409', async () => {
    const { updateAgentProfile, onSaved } = setup();
    const current = { ...ATLAS, description: 'Changed elsewhere', version: 3 };
    updateAgentProfile.mockRejectedValue(new ProfileConflictError(current));
    edit();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Lead' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    expect(await screen.findByText(/changed elsewhere\. Your edits are kept/)).toBeInTheDocument();
    expect(onSaved).toHaveBeenCalledWith(current);
    expect(screen.getByLabelText('Title')).toHaveValue('Lead');
    expect(screen.getByLabelText('Description')).toHaveValue('Changed elsewhere');
  });

  it('shows a failure with Retry that saves again', async () => {
    const { updateAgentProfile } = setup();
    updateAgentProfile.mockRejectedValueOnce(new Error('boom'));
    edit();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Lead' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the profile.');
    updateAgentProfile.mockResolvedValue({ ...ATLAS, title: 'Lead', version: 3 });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(updateAgentProfile).toHaveBeenCalledTimes(2));
  });

  it('hides instructions when the backend sends none', () => {
    const older: Agent = { ...ATLAS };
    delete older.instructions;
    setup(older);
    expect(screen.queryByText('Instructions')).not.toBeInTheDocument();
    edit();
    expect(screen.queryByLabelText('Instructions')).not.toBeInTheDocument();
  });

  describe('keyboard', () => {
    const typeTitle = (value: string): void => {
      fireEvent.change(screen.getByLabelText('Title'), { target: { value } });
    };

    it('Escape on a clean draft returns to read mode without reaching the panel', () => {
      setup();
      edit();
      const outer = jest.fn();
      document.addEventListener('keydown', outer);
      fireEvent.keyDown(screen.getByLabelText('Title'), { key: 'Escape' });
      document.removeEventListener('keydown', outer);
      expect(screen.getByRole('button', { name: 'Edit profile' })).toHaveFocus();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(outer).not.toHaveBeenCalled();
    });

    it('Escape with unsaved edits keeps the form and the text and is not passed on', () => {
      setup();
      edit();
      typeTitle('Lead');
      const outer = jest.fn();
      document.addEventListener('keydown', outer);
      const notPrevented = fireEvent.keyDown(screen.getByLabelText('Title'), { key: 'Escape' });
      document.removeEventListener('keydown', outer);
      expect(notPrevented).toBe(false);
      expect(outer).not.toHaveBeenCalled();
      expect(screen.getByLabelText('Title')).toHaveValue('Lead');
    });

    it.each([
      ['Control', { ctrlKey: true }],
      ['Meta', { metaKey: true }],
    ])('%s+Enter saves from the description', async (_name, modifier) => {
      const { updateAgentProfile } = setup();
      updateAgentProfile.mockResolvedValue({ ...ATLAS, description: 'New', version: 3 });
      edit();
      const description = screen.getByLabelText('Description');
      fireEvent.change(description, { target: { value: 'New' } });
      fireEvent.keyDown(description, { key: 'Enter', ...modifier });
      await waitFor(() =>
        expect(updateAgentProfile).toHaveBeenCalledWith('A1', 2, { description: 'New' }),
      );
    });

    it('plain Enter in the description does not save', () => {
      const { updateAgentProfile } = setup();
      edit();
      const description = screen.getByLabelText('Description');
      fireEvent.change(description, { target: { value: 'New' } });
      fireEvent.keyDown(description, { key: 'Enter' });
      expect(updateAgentProfile).not.toHaveBeenCalled();
    });
  });

  describe('Profile saved live region', () => {
    it('is the same, initially empty status node before and after a save', async () => {
      const { updateAgentProfile } = setup();
      updateAgentProfile.mockResolvedValue({ ...ATLAS, title: 'Lead', version: 3 });
      const status = savedStatus();
      expect(status).toBeEmptyDOMElement();
      edit();
      expect(savedStatus()).toBe(status);
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Lead' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
      await waitFor(() => expect(status).toHaveTextContent('Profile saved'));
      expect(savedStatus()).toBe(status);
    });

    it('clears after four seconds and on the next edit', async () => {
      jest.useFakeTimers();
      try {
        const { updateAgentProfile } = setup();
        updateAgentProfile.mockResolvedValue({ ...ATLAS, title: 'Lead', version: 3 });
        const status = savedStatus();
        edit();
        fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Lead' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
        await act(async () => {
          await Promise.resolve();
        });
        expect(status).toHaveTextContent('Profile saved');
        act(() => {
          jest.advanceTimersByTime(4000);
        });
        expect(status).toBeEmptyDOMElement();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('conflict live region', () => {
    it('is mounted empty before a 409 and receives the conflict text after it', async () => {
      const { updateAgentProfile } = setup();
      updateAgentProfile.mockRejectedValue(
        new ProfileConflictError({ ...ATLAS, description: 'Changed elsewhere', version: 3 }),
      );
      edit();
      const status = document.querySelector<HTMLElement>('.profile-conflict');
      expect(status).toHaveAttribute('role', 'status');
      expect(status).toBeEmptyDOMElement();
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Lead' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
      await waitFor(() =>
        expect(status).toHaveTextContent(/changed elsewhere\. Your edits are kept/),
      );
      expect(document.querySelector('.profile-conflict')).toBe(status);
    });

    it('keeps role alert for a failed save', async () => {
      const { updateAgentProfile } = setup();
      updateAgentProfile.mockRejectedValue(new Error('boom'));
      edit();
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Lead' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the profile.');
      expect(document.querySelector('.profile-conflict')).toBeEmptyDOMElement();
    });
  });

  describe('unsaved edits live region', () => {
    it('is mounted empty before and receives the text after leaving edit with a dirty draft', () => {
      const other: Agent = { ...ATLAS, id: 'A2', handle: 'beta', title: 'Builder' };
      const props = {
        api: { updateAgentProfile: jest.fn() },
        onSaved: jest.fn(),
        onUnauthorized: jest.fn(),
      };
      const { rerender } = render(<ProfileSection {...props} agent={ATLAS} />);
      const status = savedStatus();
      expect(status).toHaveAttribute('role', 'status');
      expect(status).toBeEmptyDOMElement();
      edit();
      expect(savedStatus()).toBe(status);
      expect(status).toBeEmptyDOMElement();
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Lead' } });
      // switching agents leaves edit mode and keeps the draft
      rerender(<ProfileSection {...props} agent={other} />);
      expect(status).toBeEmptyDOMElement();
      rerender(<ProfileSection {...props} agent={ATLAS} />);
      expect(savedStatus()).toBe(status);
      expect(status).toHaveTextContent('You have unsaved profile edits.');
    });
  });

  describe('instructions', () => {
    it('explains when changes apply, linked to the textarea', () => {
      setup();
      edit();
      const help = screen.getByText(
        'The agent follows these on every turn. Changes apply from its next turn.',
      );
      const described = screen.getByLabelText('Instructions').getAttribute('aria-describedby');
      expect(described?.split(' ')).toContain(help.id);
    });

    it('shows the counter from 30,000 characters and warns from 32,000', () => {
      setup();
      edit();
      const area = screen.getByLabelText('Instructions');
      const type = (length: number): void => {
        fireEvent.change(area, { target: { value: 'a'.repeat(length) } });
      };
      type(29999);
      expect(screen.queryByText(/\/ 32,768/)).not.toBeInTheDocument();
      type(30000);
      const counter = screen.getByText('30,000 / 32,768');
      expect(counter).not.toHaveAttribute('data-warn');
      expect(area.getAttribute('aria-describedby')).toContain(counter.id);
      type(32000);
      expect(screen.getByText('32,000 / 32,768')).toHaveAttribute('data-warn', 'true');
      type(32769);
      expect(screen.getByText('32,769 / 32,768')).toHaveAttribute('data-over', 'true');
    });

    it('has a description placeholder', () => {
      setup();
      edit();
      expect(screen.getByLabelText('Description')).toHaveAttribute(
        'placeholder',
        'What this agent is for, in one line',
      );
    });
  });

  describe('clamped instructions', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    function overflow(scrollHeight: number): void {
      const real = window.getComputedStyle.bind(window);
      jest.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
        const style = real(element, pseudo);
        if (!element.classList.contains('profile-clamp')) return style;
        // jsdom loads no stylesheet, so the clamp's 24px line height is given here
        return new Proxy(style, {
          get(target, prop) {
            if (prop === 'lineHeight') return '24px';
            const value: unknown = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });
      jest.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight);
    }

    it('has no toggle when the text fits in four lines', () => {
      overflow(96);
      setup();
      expect(screen.queryByRole('button', { name: 'Show all' })).not.toBeInTheDocument();
    });

    it('toggles Show all and Show less with aria-expanded and aria-controls', () => {
      overflow(240);
      setup({ ...ATLAS, instructions: 'Long\n'.repeat(10) });
      const toggle = screen.getByRole('button', { name: 'Show all' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      const target = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
      expect(target).toHaveClass('profile-clamp');
      expect(target?.style.maxHeight).toBe('');
      fireEvent.click(toggle);
      expect(screen.getByRole('button', { name: 'Show less' })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      expect(target?.style.maxHeight).toBe('240px');
      fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
      expect(screen.getByRole('button', { name: 'Show all' })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
    });
  });
});
