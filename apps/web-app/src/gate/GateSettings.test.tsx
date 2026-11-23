import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { ChannelsSettings } from '../settings/ChannelsSettings';
import { AGENT, BUNDLE, fakeGate, withGate } from './gateTestKit';

const api = {
  listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
  listModelProviders: jest.fn().mockResolvedValue({
    providers: [],
    webSearch: { available: true, connected: false, keyHint: null },
  }),
  listAgents: jest.fn().mockResolvedValue({
    agents: [{ id: AGENT, handle: 'ada', status: 'active' }],
    nextPageToken: null,
  }),
};

async function open(gate: ReturnType<typeof fakeGate>) {
  render(
    withGate(
      gate,
      <ChannelsSettings api={api as never} stepUp={jest.fn()} onUnauthorized={jest.fn()} />,
    ),
  );
  await act(async () => undefined);
  return gate;
}

const heading = (name: string) => screen.queryByRole('heading', { name });
const pageTitle = () => screen.getByRole('heading', { level: 1 }).textContent;

describe('what settings show in each gate mode', () => {
  it('off: nothing new, and the Account page stays as it was', async () => {
    const gate = await open(fakeGate('off'));
    expect(pageTitle()).toBe('Account');
    expect(heading('Allowed sites')).toBeNull();
    expect(heading('Site bundles')).toBeNull();
    expect(heading('Skip all approvals')).toBeNull();
    expect(gate.listAllow).not.toHaveBeenCalled();
    expect(gate.listBundles).not.toHaveBeenCalled();
  });

  it('shadow: only the allowlist and the bundles', async () => {
    await open(fakeGate('shadow'));
    expect(pageTitle()).toBe('Account');
    expect(heading('Allowed sites')).not.toBeNull();
    expect(heading('Site bundles')).not.toBeNull();
    expect(heading('Skip all approvals')).toBeNull();
  });

  it('enforce: everything', async () => {
    await open(fakeGate('enforce'));
    expect(heading('Allowed sites')).not.toBeNull();
    expect(heading('Site bundles')).not.toBeNull();
    expect(heading('Skip all approvals')).not.toBeNull();
  });
});

describe('the pull-request choices', () => {
  it('are mounted when the settings can be read, in any gate mode', async () => {
    const gate = fakeGate('off');
    gate.getPrApproval.mockResolvedValue({ open_pr: null, merge_pr: null });
    await open(gate);
    expect(heading('Pull requests')).not.toBeNull();
    expect(heading('Allowed sites')).toBeNull();
  });

  it('are absent when the read answers 404', async () => {
    await open(fakeGate('enforce'));
    expect(heading('Pull requests')).toBeNull();
    expect(heading('Allowed sites')).not.toBeNull();
  });
});

describe('the allowlist', () => {
  const DISCLOSURE =
    'Agents can send data to this site without asking, even if a page they read told them to.';
  const entry = { id: 'e1', agentId: null, host: 'a.example.com', source: 'user' };

  it('adds a host, for all agents or for one', async () => {
    const gate = await open(fakeGate('enforce'));
    fireEvent.change(screen.getByLabelText('Site'), { target: { value: 'a.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Allow site' }));
    await act(async () => undefined);
    expect(gate.addAllow).toHaveBeenCalledWith('a.example.com', undefined);
    fireEvent.change(screen.getByLabelText('Site'), { target: { value: 'b.example.com' } });
    fireEvent.change(screen.getByLabelText('For'), { target: { value: AGENT } });
    fireEvent.click(screen.getByRole('button', { name: 'Allow site' }));
    await act(async () => undefined);
    expect(gate.addAllow).toHaveBeenLastCalledWith('b.example.com', AGENT);
    expect(gate.listAllow.mock.calls.length).toBeGreaterThan(1);
  });

  it('discloses the accepted risk in enforce only', async () => {
    await open(fakeGate('enforce'));
    expect(screen.getByText(DISCLOSURE)).toBeInTheDocument();
    cleanup();
    await open(fakeGate('shadow'));
    expect(screen.queryByText(DISCLOSURE)).toBeNull();
  });

  it('says plainly why a wildcard is refused', async () => {
    const gate = fakeGate('enforce');
    gate.addAllow.mockRejectedValue(new ApiError(400, 'validation', 'host_not_exact'));
    await open(gate);
    fireEvent.change(screen.getByLabelText('Site'), { target: { value: '*.amazonaws.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Allow site' }));
    await act(async () => undefined);
    const said = screen.getAllByRole('status').map((s) => s.textContent);
    expect(said.join(' ')).toMatch(/one exact site/i);
  });

  it('lists entries and removes one, naming its agent', async () => {
    const gate = fakeGate('enforce');
    gate.listAllow.mockResolvedValue({
      entries: [entry, { ...entry, id: 'e2', agentId: AGENT, host: 'b.example.com' }],
    });
    await open(gate);
    expect(screen.getByText('a.example.com')).toBeInTheDocument();
    const rows = within(screen.getByRole('list', { name: 'Allowed sites' }));
    expect(rows.getByText('All agents')).toBeInTheDocument();
    expect(rows.getByText('@ada')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.example.com' }));
    await act(async () => undefined);
    expect(gate.removeAllow).toHaveBeenCalledWith('e1');
  });
});

describe('bundles', () => {
  const list = (allowed: boolean) => ({ bundles: [{ ...BUNDLE, allowed }] });

  it('ships none: a new user sees an empty list', async () => {
    await open(fakeGate('shadow'));
    expect(screen.getByText('No bundles yet.')).toBeInTheDocument();
  });

  it('adds one from a name and one host per line', async () => {
    const gate = await open(fakeGate('shadow'));
    fireEvent.change(screen.getByLabelText('Bundle name'), { target: { value: 'Docs' } });
    fireEvent.change(screen.getByLabelText('Sites, one per line'), {
      target: { value: 'a.example.com\n\n  b.example.com \n' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add bundle' }));
    await act(async () => undefined);
    expect(gate.addBundle).toHaveBeenCalledWith('Docs', ['a.example.com', 'b.example.com']);
  });

  it('turns one on, edits it and removes it', async () => {
    const gate = fakeGate('shadow');
    gate.listBundles.mockResolvedValue(list(false));
    await open(gate);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow Sales sites' }));
    await act(async () => undefined);
    expect(gate.setBundleAllowed).toHaveBeenCalledWith(BUNDLE.id, true);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Sales sites' }));
    fireEvent.change(screen.getByLabelText('Sites of Sales sites, one per line'), {
      target: { value: 'c.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save Sales sites' }));
    await act(async () => undefined);
    expect(gate.editBundle).toHaveBeenCalledWith(BUNDLE.id, 'Sales sites', ['c.example.com']);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Sales sites' }));
    await act(async () => undefined);
    expect(gate.removeBundle).toHaveBeenCalledWith(BUNDLE.id);
  });

  it('says which sites of a bundle that is on were removed from the allowed sites', async () => {
    const [kept, removed] = BUNDLE.hosts;
    const gate = fakeGate('shadow');
    gate.listBundles.mockResolvedValue(list(true));
    gate.listAllow.mockResolvedValue({
      entries: [
        { id: 'e1', agentId: null, host: kept, source: `bundle:${BUNDLE.id}` },
        { id: 'e2', agentId: AGENT, host: removed, source: 'user' },
      ],
    });
    await open(gate);
    expect(screen.getByText(`Removed from allowed sites: ${removed}`)).toBeInTheDocument();
    cleanup();
    const off = fakeGate('shadow');
    off.listBundles.mockResolvedValue(list(false));
    await open(off);
    expect(screen.queryByText(/Removed from allowed sites/)).toBeNull();
  });

  it('adds the web-reach template and reloads the list', async () => {
    const gate = await open(fakeGate('shadow'));
    const listed = gate.listBundles.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Add from template' }));
    await act(async () => undefined);
    expect(gate.addBundleFromTemplate).toHaveBeenCalledWith('web-reach');
    expect(gate.listBundles.mock.calls.length).toBe(listed + 1);
    expect(screen.getByText('Added web-reach.')).toBeInTheDocument();
  });

  it('says when the template cannot be added', async () => {
    const gate = fakeGate('shadow');
    gate.addBundleFromTemplate.mockRejectedValue(new ApiError(500, 'unknown', 'internal'));
    await open(gate);
    fireEvent.click(screen.getByRole('button', { name: 'Add from template' }));
    await act(async () => undefined);
    expect(screen.getByText('Something went wrong. Try again.')).toBeInTheDocument();
  });

  it('says when a name is taken', async () => {
    const gate = fakeGate('shadow');
    gate.addBundle.mockRejectedValue(new ApiError(409, 'conflict', 'bundle_name_taken'));
    await open(gate);
    fireEvent.change(screen.getByLabelText('Bundle name'), { target: { value: 'Docs' } });
    fireEvent.change(screen.getByLabelText('Sites, one per line'), {
      target: { value: 'a.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add bundle' }));
    await act(async () => undefined);
    expect(
      screen
        .getAllByRole('status')
        .map((s) => s.textContent)
        .join(' '),
    ).toMatch(/name/i);
  });
});
