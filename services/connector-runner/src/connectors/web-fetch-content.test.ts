import { describe, expect, it } from 'vitest';
import type { EgressResponse } from '../egress-client.js';
import type { ConnectorInput } from '../executor.js';
import { createWebFetchConnector } from './web-fetch.js';

const URL_ = 'https://example.test/docs/page';
const STATUS_OK = 200;

function res(contentType: string | undefined, body: string | Buffer): EgressResponse {
  const headers: Record<string, string> = {};
  if (contentType !== undefined) headers['content-type'] = contentType;
  return { status: STATUS_OK, headers, body: Buffer.from(body) };
}

function inputFor(response: EgressResponse, url: string, calls: string[] = []): ConnectorInput {
  return {
    toolRef: 'web_fetch@1:fetch',
    action: 'fetch',
    arguments: { url },
    rawArguments: new Uint8Array(),
    requestBody: new Uint8Array(),
    method: 'GET',
    destination: url,
    credentialHandle: '',
    executionToken: 'tok',
    egressFetch: (target) => {
      calls.push(target);
      return Promise.resolve(response);
    },
  };
}

const run = (input: ConnectorInput): Promise<unknown> =>
  Promise.resolve(createWebFetchConnector().execute(input));

describe('web_fetch content handling', () => {
  it('does not sniff JSON-looking bodies with control chars or invalid UTF-8 as text', async () => {
    const ok = (body: string | Buffer): Promise<unknown> =>
      run(inputFor(res(undefined, body), URL_));
    const unsupported = { status: STATUS_OK, content_type: '', error: 'unsupported_content_type' };
    expect(await ok('{"a":"\u0001"}')).toEqual(unsupported);
    expect(await ok(Buffer.from('{"a":"caf\xe9"}', 'latin1'))).toEqual(unsupported);
    expect(await ok('{"a":"café"}')).toMatchObject({ text: '{"a":"café"}' });
  });

  it('returns image/svg+xml as raw XML source text', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>hi</text></svg>';
    const out = await run(inputFor(res('image/svg+xml', svg), URL_));
    expect(out).toMatchObject({ content_type: 'image/svg+xml', text: svg, title: '' });
  });

  it('reads a <meta charset> of utf-16 as utf-8', async () => {
    const html = '<html><head><meta charset="utf-16"></head><body>café</body></html>';
    expect(await run(inputFor(res('text/html', html), URL_))).toMatchObject({ text: 'café' });
  });
});

describe('web_fetch encoded slashes outside the path', () => {
  it.each([
    'https://example.test/a%252Fb',
    'https://example.test/a#frag%2Fx',
    'https://example.test/a#frag%5Cx',
    'https://example.test/a?q=%5Cx',
  ])('fetches %s', async (url) => {
    const calls: string[] = [];
    const out = await run(inputFor(res('text/plain', 'x'), url, calls));
    expect(calls).toHaveLength(1);
    expect(out).toMatchObject({ text: 'x' });
  });
});
