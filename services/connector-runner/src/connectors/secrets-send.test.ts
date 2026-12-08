import { describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { EgressAbortedError, EgressTimeoutError, ResponseTooLargeError } from '../egress-client.js';
import type { EgressInit, EgressResponse } from '../egress-client.js';
import type { ConnectorInput } from '../executor.js';
import { createSecretsSendConnector } from './secrets-send.js';

const DEST = 'https://api.example.test/v1/items?x=1';
const STATUS_OK = 200;
const STATUS_FORBIDDEN = 403;
const RAW_ARGS =
  '{"secret":"github","method":"POST","url":"https://api.example.test/v1/items?x=1","body":{"a":1}}';
const BODY = '{"a":1}';

type Fetch = (url: string, init?: EgressInit) => Promise<EgressResponse>;

const reply = (status: number, body: string): Fetch =>
  vi.fn<Fetch>().mockResolvedValue({ status, headers: {}, body: Buffer.from(body) });

function inputFor(method: 'GET' | 'POST', egressFetch: Fetch, action = 'send'): ConnectorInput {
  return {
    toolRef: `secrets@1:${action}`,
    action,
    arguments: JSON.parse(RAW_ARGS) as unknown,
    rawArguments: new TextEncoder().encode(RAW_ARGS),
    requestBody: method === 'POST' ? new TextEncoder().encode(BODY) : new Uint8Array(),
    method,
    destination: DEST,
    credentialHandle: '',
    executionToken: 'tok-1',
    egressFetch,
  };
}

const run = (input: ConnectorInput) => createSecretsSendConnector().execute(input);

async function refusal(p: Promise<unknown>): Promise<ConnectError> {
  const e = await p.catch((err: unknown) => err);
  expect(e).toBeInstanceOf(ConnectError);
  return e as ConnectError;
}

describe('secrets send connector', () => {
  it('GETs exactly the destination with no body and no headers', async () => {
    const fetch = reply(STATUS_OK, 'hello');
    await expect(run(inputFor('GET', fetch))).resolves.toEqual({
      status: STATUS_OK,
      body: 'hello',
    });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe(DEST);
    expect(init).toMatchObject({ method: 'GET', body: undefined, headers: {} });
  });

  it('POSTs the signed request body bytes, never the raw arguments, as JSON only', async () => {
    const fetch = reply(STATUS_OK, '{"ok":true}');
    const input = inputFor('POST', fetch);
    await expect(run(input)).resolves.toEqual({ status: STATUS_OK, body: '{"ok":true}' });
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe(DEST);
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(input.requestBody);
    expect(new TextDecoder().decode(init?.body as Uint8Array)).toBe(BODY);
    expect(init?.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('returns a non-2xx upstream status as a result, not an error', async () => {
    const fetch = reply(404, 'not found');
    await expect(run(inputFor('GET', fetch))).resolves.toEqual({ status: 404, body: 'not found' });
  });

  it.each(['request', 'list', 'other'])('refuses the action %s without sending', async (action) => {
    const fetch = reply(STATUS_OK, '');
    const e = await refusal(run(inputFor('GET', fetch, action)));
    expect(e.code).toBe(Code.InvalidArgument);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a method other than GET or POST without sending', async () => {
    const fetch = reply(STATUS_OK, '');
    const input = { ...inputFor('GET', fetch), method: 'PUT' as 'GET' };
    expect((await refusal(run(input))).code).toBe(Code.InvalidArgument);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['secret_not_attached_to_you', 'credential_path_mismatch', 'destination_not_allowed'])(
    'maps the proxy refusal %s to egress_<reason>',
    async (reason) => {
      const fetch = reply(STATUS_FORBIDDEN, JSON.stringify({ reason }));
      const e = await refusal(run(inputFor('GET', fetch)));
      expect(e.code).toBe(Code.PermissionDenied);
      expect(e.rawMessage).toBe(`egress_${reason}`);
    },
  );

  it('maps a 403 without a well-formed reason to egress_denied', async () => {
    const fetch = reply(STATUS_FORBIDDEN, '{"reason":"bad reason!"}');
    expect((await refusal(run(inputFor('GET', fetch)))).rawMessage).toBe('egress_denied');
  });

  it.each([
    [new ResponseTooLargeError(1), 'egress_response_too_large', Code.ResourceExhausted],
    [new EgressTimeoutError(), 'egress_timeout', Code.DeadlineExceeded],
    [new EgressAbortedError(), 'egress_timeout', Code.DeadlineExceeded],
    [new Error('ECONNREFUSED'), 'egress_unavailable', Code.Unavailable],
  ])('maps the transport error %s', async (err, message, code) => {
    const fetch = vi.fn<Fetch>().mockRejectedValue(err);
    const e = await refusal(run(inputFor('POST', fetch)));
    expect(e.rawMessage).toBe(message);
    expect(e.code).toBe(code);
  });
});
