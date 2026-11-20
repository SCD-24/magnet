import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { PinsSection } from './PinsSection';
import type { AgentPin, AgentPins } from './knowledgeApi';
import type { PinsApi } from './usePins';

const AGENT = { id: 'A1', handle: 'atlas', status: 'active' as const, version: 1 };

function pin(extra: Partial<AgentPin> = {}): AgentPin {
  return {
    id: 'P1',
    title: 'Style guide',
    sourcePath: 'notes/style.md',
    chars: 1200,
    trusted: false,
    changed: false,
    pinnedAt: '2025-01-01T00:00:00Z',
    ...extra,
  };
}

function list(pins: AgentPin[]): AgentPins {
  return { pins, usedChars: 1200, maxChars: 48_000 };
}

function fakeApi(current: AgentPins | null = list([pin()])) {
  return {
    listPins: jest.fn().mockResolvedValue(current),
    createPin: jest.fn().mockResolvedValue(pin({ id: 'P2' })),
    setPinTrusted: jest.fn().mockResolvedValue(pin({ trusted: true })),
    refreshPin: jest.fn().mockResolvedValue(pin()),
    deletePin: jest.fn().mockResolvedValue(undefined),
  };
}

async function show(api: Partial<PinsApi>) {
  const onUnauthorized = jest.fn();
  await act(async () => {
    render(<PinsSection api={api as PinsApi} agent={AGENT} onUnauthorized={onUnauthorized} />);
  });
  return onUnauthorized;
}

async function click(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

describe('PinsSection', () => {
  it.each([
    ['the feature is off', () => fakeApi(null)],
    [
      'the load fails',
      () => ({ ...fakeApi(), listPins: jest.fn().mockRejectedValue(new Error()) }),
    ],
    ['the client has no pin calls', () => ({})],
  ])('renders nothing when %s', async (_name, make) => {
    await show(make());
    expect(document.body.textContent).toBe('');
  });

  it('shows the heading, the note, the meter and the pin', async () => {
    const api = fakeApi(list([pin(), pin({ id: 'P2', title: 'Typed', sourcePath: null })]));
    await show(api);
    expect(api.listPins).toHaveBeenCalledWith('A1');
    expect(screen.getByRole('heading', { name: 'Pinned knowledge for @atlas' })).toBeVisible();
    expect(
      screen.getByText('Pinned documents are given to this agent whole, in every task.'),
    ).toBeVisible();
    expect(screen.getByText('1,200 of 48,000 characters')).toBeVisible();
    expect(screen.getByText('1,200 characters, from notes/style.md')).toBeVisible();
    expect(screen.getByText('1,200 characters, typed')).toBeVisible();
    expect(screen.getByPlaceholderText('notes/style.md')).toBeVisible();
    expect(screen.getAllByText(/^Untrusted: the agent treats it as outside content/)).toHaveLength(
      2,
    );
    expect(screen.queryByText('Changed since pinned.')).not.toBeInTheDocument();
  });

  it('shows a pin title with markup as text', async () => {
    await show(fakeApi(list([pin({ title: '<b>Bold</b> <img src=x>' })])));
    expect(screen.getByText('<b>Bold</b> <img src=x>')).toBeVisible();
    expect(document.querySelector('b, img')).toBeNull();
  });

  it('pins a shared file by path and clears the field', async () => {
    const api = fakeApi();
    await show(api);
    fireEvent.change(screen.getByLabelText('Shared file path'), {
      target: { value: ' notes/new.md ' },
    });
    await click('Pin file');
    expect(api.createPin).toHaveBeenCalledWith('A1', { path: 'notes/new.md' });
    expect(api.listPins).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Shared file path')).toHaveValue('');
  });

  it('pins a typed text with its title', async () => {
    const api = fakeApi();
    await show(api);
    expect(screen.getByRole('button', { name: 'Pin text' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Rules' } });
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Be brief.' } });
    await click('Pin text');
    expect(api.createPin).toHaveBeenCalledWith('A1', { title: 'Rules', text: 'Be brief.' });
    expect(screen.getByLabelText('Title')).toHaveValue('');
  });

  it.each([
    ['pin_limit', 'Limit reached. Remove a pinned document to add another.'],
    ['pin_too_large', 'Too large. That text does not fit in the space left for pinned documents.'],
    ['pin_source_missing', 'File not found. Check the path in the shared files.'],
    ['pin_unreadable', 'That file cannot be read as text.'],
    ['other', 'Could not change the pinned documents. Try again.'],
  ])('says %s in plain words and keeps the typed path', async (reason, text) => {
    const api = fakeApi();
    api.createPin.mockRejectedValue(new ApiError(409, 'conflict', reason));
    await show(api);
    fireEvent.change(screen.getByLabelText('Shared file path'), { target: { value: 'a.md' } });
    await click('Pin file');
    expect(screen.getByRole('alert')).toHaveTextContent(text);
    expect(screen.getByLabelText('Shared file path')).toHaveValue('a.md');
  });

  it('sets trust through setPinTrusted', async () => {
    const api = fakeApi();
    await show(api);
    const box = screen.getByRole('checkbox', { name: 'I trust this text: Style guide' });
    expect(box).not.toBeChecked();
    await act(async () => {
      fireEvent.click(box);
    });
    expect(api.setPinTrusted).toHaveBeenCalledWith('A1', 'P1', true);
  });

  it('refreshes a changed pin', async () => {
    const api = fakeApi(list([pin({ changed: true })]));
    await show(api);
    expect(screen.getByText(/Changed since pinned\./)).toBeVisible();
    await click('Refresh Style guide');
    expect(api.refreshPin).toHaveBeenCalledWith('A1', 'P1');
  });

  it('removes a pin', async () => {
    const api = fakeApi();
    await show(api);
    await click('Remove Style guide');
    expect(api.deletePin).toHaveBeenCalledWith('A1', 'P1');
    expect(api.listPins).toHaveBeenCalledTimes(2);
  });

  it('calls onUnauthorized when a change is refused as unauthorized', async () => {
    const api = fakeApi();
    api.deletePin.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const onUnauthorized = await show(api);
    await click('Remove Style guide');
    expect(onUnauthorized).toHaveBeenCalled();
    expect(within(document.body).queryByRole('alert')).not.toBeInTheDocument();
  });
});
