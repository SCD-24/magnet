import type { PreviewConnectorResponse } from '@magnet/api-contract';
import { act, renderHook, waitFor } from '@testing-library/react';
import { ApiError } from '../api';
import {
  useBack,
  useConnectorForm,
  useRegister,
  type ConnectorFormProps,
} from './useConnectorForm';

const KEY = 'sk-live-Secret123';
const CONNECTION_ID = '01HZX3K6M8Q2V4W6Y8Z0A2B4C6';
const URL = 'https://mcp.tracker.example/mcp';
const PREVIEW: PreviewConnectorResponse = {
  schema_hash: 'ab12cd34ef56',
  tools: [
    {
      name: 'list_issues',
      description: 'Lists issues.',
      input_schema: { type: 'object' },
      lint_findings: [],
      annotations: {},
      proposed_class: 'read',
    },
  ],
};

function setup(preview: Partial<PreviewConnectorResponse> = { connection_id: CONNECTION_ID }) {
  const api = {
    previewConnector: jest.fn().mockResolvedValue({ ...PREVIEW, ...preview }),
    registerConnector: jest.fn().mockResolvedValue({ id: 'S1', tools: [] }),
    deleteConnection: jest.fn().mockResolvedValue(undefined),
  };
  const props: ConnectorFormProps = { api, onUnauthorized: jest.fn(), onRegistered: jest.fn() };
  const hook = renderHook(() => {
    const form = useConnectorForm(props);
    return { form, register: useRegister(form, props), back: useBack(form).back };
  });
  return { api, props, hook };
}

async function submit(hook: ReturnType<typeof setup>['hook'], key: string) {
  act(() => {
    hook.result.current.form.set('url')(URL);
    hook.result.current.form.set('name')('Issue Tracker');
    hook.result.current.form.set('key')(key);
  });
  act(() => hook.result.current.form.submitDetails());
  await waitFor(() => expect(hook.result.current.form.request.busy).toBe(false));
}

describe('useConnectorForm', () => {
  it('previews with the key, clears it and keeps the connection id for register', async () => {
    const { api, props, hook } = setup();
    await submit(hook, KEY);
    expect(api.previewConnector).toHaveBeenCalledWith({
      url: URL,
      api_key: KEY,
      name: 'Issue Tracker',
    });
    expect(hook.result.current.form.fields.key).toBe('');
    expect(hook.result.current.form.connection.id.current).toBe(CONNECTION_ID);
    act(() => hook.result.current.register());
    await waitFor(() => expect(props.onRegistered).toHaveBeenCalled());
    expect(api.registerConnector).toHaveBeenCalledWith(
      expect.objectContaining({ connection_id: CONNECTION_ID, credential_handle: '' }),
    );
    hook.unmount();
    expect(api.deleteConnection).not.toHaveBeenCalled();
  });

  it('deletes the unregistered connection once on close', async () => {
    const { api, hook } = setup();
    await submit(hook, KEY);
    hook.unmount();
    expect(api.deleteConnection).toHaveBeenCalledTimes(1);
    expect(api.deleteConnection).toHaveBeenCalledWith(CONNECTION_ID);
  });

  it('deletes on back, and again only for a new connection on re-preview', async () => {
    const { api, hook } = setup();
    await submit(hook, KEY);
    act(() => hook.result.current.back());
    expect(api.deleteConnection).toHaveBeenCalledTimes(1);
    act(() => hook.result.current.back());
    expect(api.deleteConnection).toHaveBeenCalledTimes(1);
    await submit(hook, KEY);
    await submit(hook, KEY);
    expect(api.deleteConnection).toHaveBeenCalledTimes(2);
  });

  it('ignores a failed delete', async () => {
    const { api, hook } = setup();
    api.deleteConnection.mockRejectedValue(new ApiError(502, 'unknown', `x ${KEY}`, undefined));
    await submit(hook, KEY);
    act(() => hook.result.current.back());
    expect(hook.result.current.form.request.error).toBe('');
  });

  it('leaves the no-key flow as it was', async () => {
    const { api, props, hook } = setup({});
    await submit(hook, '');
    expect(api.previewConnector).toHaveBeenCalledWith({ url: URL });
    act(() => hook.result.current.register());
    await waitFor(() => expect(props.onRegistered).toHaveBeenCalled());
    expect(api.registerConnector.mock.calls[0][0]).not.toHaveProperty('connection_id');
    hook.unmount();
    expect(api.deleteConnection).not.toHaveBeenCalled();
  });

  it('shows fixed text when the preview fails and never the key', async () => {
    const { api, hook } = setup();
    api.previewConnector.mockRejectedValue(new ApiError(502, 'unknown', KEY, { message: KEY }));
    await submit(hook, KEY);
    expect(hook.result.current.form.request.error).toBe(
      'Could not read the tools of that server. Check the address and try again.',
    );
    expect(JSON.stringify(hook.result.current.form)).not.toContain(KEY);
  });
});
