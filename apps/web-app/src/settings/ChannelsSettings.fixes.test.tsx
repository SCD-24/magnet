import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChannelsSettings } from './ChannelsSettings';

const PREVIEW = { kind: 'slack', display: 'Acme', address: 'U999' };

function makeApi() {
  return {
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    previewChannelLink: jest.fn().mockResolvedValue(PREVIEW),
    confirmChannelLink: jest.fn().mockResolvedValue({}),
  };
}

function setup(api = makeApi()) {
  render(<ChannelsSettings api={api as never} stepUp={jest.fn()} onUnauthorized={jest.fn()} />);
  return api;
}

function type(value: string): void {
  fireEvent.change(screen.getByLabelText('Link code'), { target: { value } });
}

describe('link confirm', () => {
  it('clears the preview when the code is edited', async () => {
    setup();
    type('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('button', { name: 'Confirm link' });
    type('ABCD234');
    expect(screen.queryByRole('button', { name: 'Confirm link' })).not.toBeInTheDocument();
  });

  it('ignores a stale preview response after the code changed', async () => {
    const api = makeApi();
    let finish: (v: unknown) => void = () => undefined;
    api.previewChannelLink.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    setup(api);
    type('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    type('ABCD2346');
    finish(PREVIEW);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Confirm link' })).not.toBeInTheDocument();
    expect(api.confirmChannelLink).not.toHaveBeenCalled();
  });

  it('ignores a stale preview error after the code changed', async () => {
    const api = makeApi();
    let fail: (e: unknown) => void = () => undefined;
    api.previewChannelLink.mockReturnValueOnce(new Promise((_r, reject) => (fail = reject)));
    setup(api);
    type('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    type('ABCD2346');
    fail(new Error('expired'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled());
    expect(screen.queryByText(/Could not check that code/)).not.toBeInTheDocument();
  });
});
