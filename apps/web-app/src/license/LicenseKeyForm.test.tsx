import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '../api';
import type { License } from '../apiTypes';
import { LicensePage } from './LicensePage';
import type { LicenseApi } from './licenseApi';
import { licenseApi } from './licenseApi';
import { keyErrorText, keyOrigin } from './licenseModel';

const KEY = 'aaa.bbb.SECRETKEY';
const NOW = Date.parse('2026-11-20T00:00:00Z');
const NONE: License = { state: 'unregistered', instanceId: 'i-1', keySource: 'none' };

function fakeApi(
  result: () => Promise<License | null> | Promise<never>,
): LicenseApi & { saveKey: jest.Mock } {
  return { saveKey: jest.fn(result) };
}

function show(
  license: License,
  api?: LicenseApi,
  extra: Partial<Parameters<typeof LicensePage>[0]> = {},
) {
  return render(<LicensePage license={license} now={NOW} api={api} {...extra} />);
}

const field = (): HTMLTextAreaElement => screen.getByLabelText('Paste license key');
const save = (): HTMLElement => screen.getByRole('button', { name: 'Save key' });

describe('the license key section: which state shows what', () => {
  it('no key yet: the field, its help and the deploy-setting alternative', () => {
    show(
      NONE,
      fakeApi(() => Promise.resolve(null)),
    );
    expect(field()).toBeVisible();
    expect(screen.getByText(/Paste the key from your email/)).toBeVisible();
    expect(screen.getByRole('heading', { name: 'License key' })).toBeVisible();
  });

  it('a key from the deploy settings: a sentence and no field', () => {
    show(
      { ...NONE, state: 'valid', keySource: 'environment' },
      fakeApi(() => Promise.resolve(null)),
    );
    expect(screen.queryByLabelText('Paste license key')).toBeNull();
    expect(screen.getByText(/set in its deploy settings/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Save key' })).toBeNull();
  });

  it('a key saved in Settings: says so, never shows the key, and offers the field to replace it', () => {
    show(
      { ...NONE, state: 'valid', keySource: 'settings', keyId: 'key-001', tier: 'paid' },
      fakeApi(() => Promise.resolve(null)),
    );
    expect(screen.getByText(/A key is saved in Settings/)).toBeVisible();
    expect(field()).toHaveValue('');
  });

  it('an older server that says nothing of the source: no section at all', () => {
    show(
      { state: 'unregistered', instanceId: 'i-1' },
      fakeApi(() => Promise.resolve(null)),
    );
    expect(screen.queryByRole('heading', { name: 'License key' })).toBeNull();
  });

  it('no client (not an admin session): no field, unless the key is in the environment', () => {
    show(NONE, undefined);
    expect(screen.queryByLabelText('Paste license key')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'License key' })).toBeNull();
  });

  it('the field is set up not to be remembered or corrected, and has no name', () => {
    show(
      NONE,
      fakeApi(() => Promise.resolve(null)),
    );
    expect(field()).toHaveAttribute('spellcheck', 'false');
    expect(field()).toHaveAttribute('autocomplete', 'off');
    expect(field()).toHaveAttribute('autocapitalize', 'none');
    expect(field()).not.toHaveAttribute('name');
    expect(field()).toHaveAccessibleDescription(/Nothing is sent/);
  });
});

describe('saving a key', () => {
  it('sends the key without whitespace, clears the field, says so and reloads the session', async () => {
    const api = fakeApi(() => Promise.resolve({ ...NONE, state: 'valid', keySource: 'settings' }));
    const onChanged = jest.fn();
    show(NONE, api, { onChanged });
    fireEvent.change(field(), { target: { value: `  aaa.bbb\n.SECRETKEY \n` } });
    fireEvent.click(save());
    await waitFor(() => expect(api.saveKey).toHaveBeenCalledWith(KEY));
    await waitFor(() => expect(screen.getByText('License key saved.')).toBeVisible());
    expect(field()).toHaveValue('');
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain('SECRETKEY');
  });

  it('an empty field: the message, the focus on the field, nothing sent', () => {
    const api = fakeApi(() => Promise.resolve(null));
    show(NONE, api);
    fireEvent.change(field(), { target: { value: '  \n ' } });
    fireEvent.click(save());
    expect(screen.getByRole('alert')).toHaveTextContent('Paste your license key first.');
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(field()).toHaveAccessibleDescription(/Paste your license key first/);
    expect(field()).toHaveFocus();
    expect(api.saveKey).not.toHaveBeenCalled();
  });

  it.each([
    ['key_invalid', 400, /This key is not valid/],
    ['key_revoked', 400, /has been withdrawn/],
    ['key_too_large', 400, /too long to be a license key/],
    ['payload_too_large', 413, /too long to be a license key/],
    ['key_from_environment', 409, /Reload this page/],
    ['', 403, /Only administrators can save a license key/],
    ['internal_error', 500, /could not be saved/],
  ])(
    'the server says %s (%i): a sentence, the key stays for a fix, focus returns',
    async (reason, status, text) => {
      const err = new ApiError(status, status === 403 ? 'not_provisioned' : 'validation', reason);
      const api = fakeApi(() => Promise.reject(err));
      show(NONE, api);
      fireEvent.change(field(), { target: { value: KEY } });
      fireEvent.click(save());
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(text));
      expect(field()).toHaveValue(KEY);
      expect(field()).toHaveAttribute('aria-invalid', 'true');
      expect(field()).toHaveFocus();
      // The error never repeats what was pasted.
      expect(screen.getByRole('alert').textContent).not.toContain('SECRETKEY');
    },
  );

  it('a network failure gets the fixed sentence', async () => {
    show(
      NONE,
      fakeApi(() => Promise.reject(new TypeError('Failed to fetch'))),
    );
    fireEvent.change(field(), { target: { value: KEY } });
    fireEvent.click(save());
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/could not be saved/));
  });

  it('a rejected token hands over to sign-out and shows no error', async () => {
    const onUnauthorized = jest.fn();
    show(
      NONE,
      fakeApi(() => Promise.reject(new ApiError(401, 'unauthorized'))),
      { onUnauthorized },
    );
    fireEvent.change(field(), { target: { value: KEY } });
    fireEvent.click(save());
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
  });

  it('a second click while saving sends nothing more, and the button says it is busy', async () => {
    let finish: (v: License | null) => void = () => undefined;
    const api = fakeApi(() => new Promise((resolve) => (finish = resolve)));
    show(NONE, api);
    fireEvent.change(field(), { target: { value: KEY } });
    fireEvent.click(save());
    fireEvent.click(save());
    expect(save()).toHaveAttribute('aria-busy', 'true');
    expect(api.saveKey).toHaveBeenCalledTimes(1);
    await act(async () => finish(null));
    expect(save()).not.toHaveAttribute('aria-busy');
  });
});

describe('licenseApi', () => {
  const fetchMock = jest.fn();
  const reply = (status: number, body: unknown): void => {
    fetchMock.mockResolvedValueOnce({ ok: status < 300, status, json: async () => body });
  };
  beforeEach(() => {
    fetchMock.mockReset();
    (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  it('PUTs { key } to /v1/admin/license with the bearer token and reads the license of the answer', async () => {
    reply(200, { license: { state: 'valid', keySource: 'settings' } });
    const api = licenseApi({
      apiUrl: 'https://api.example',
      ingestionUrl: 'x',
      getToken: () => 'tok',
    });
    const license = await api.saveKey(KEY);
    expect(license).toMatchObject({ state: 'valid', keySource: 'settings' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example/v1/admin/license');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({ key: KEY });
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('an error answer rejects with the server code as the reason', async () => {
    reply(400, { code: 'key_invalid', message: 'x' });
    const api = licenseApi({
      apiUrl: 'https://api.example',
      ingestionUrl: 'x',
      getToken: () => 'tok',
    });
    await expect(api.saveKey(KEY)).rejects.toMatchObject({ status: 400, reason: 'key_invalid' });
  });
});

describe('model helpers', () => {
  it('keyOrigin: only the three known sources count', () => {
    expect(keyOrigin({ state: 'valid', keySource: 'settings' })).toBe('settings');
    expect(keyOrigin({ state: 'valid', keySource: 'none' })).toBe('none');
    expect(keyOrigin({ state: 'valid', keySource: 'file' })).toBe('unknown');
    expect(keyOrigin({ state: 'valid' })).toBe('unknown');
  });

  it('keyErrorText: unknown codes get the fixed sentence', () => {
    expect(keyErrorText('something_new')).toMatch(/could not be saved/);
  });
});
