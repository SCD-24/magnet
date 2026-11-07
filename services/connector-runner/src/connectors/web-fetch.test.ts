import { describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { EgressAbortedError, EgressTimeoutError, ResponseTooLargeError } from '../egress-client.js';
import type { EgressInit, EgressResponse } from '../egress-client.js';
import type { ConnectorInput } from '../executor.js';
import { createWebFetchConnector } from './web-fetch.js';

const URL_ = 'https://example.test/docs/page?a=1';
const STATUS_OK = 200;
const MIB = 1_048_576;
const PAGE_LIMIT = 8000;
const DEFAULT_WINDOW = 6000;
const WORKER_CAP = 8000;

interface Call {
  url: string;
  init?: EgressInit;
}

function res(
  status: number,
  contentType: string | undefined,
  body: string | Buffer,
  extra: Record<string, string> = {},
): EgressResponse {
  const headers: Record<string, string> = { ...extra };
  if (contentType !== undefined) headers['content-type'] = contentType;
  return { status, headers, body: Buffer.from(body) };
}

function inputFor(
  respond: () => EgressResponse | Error,
  args: unknown = { url: URL_ },
  destination = URL_,
  calls: Call[] = [],
): ConnectorInput {
  return {
    toolRef: 'web_fetch@1:fetch',
    action: 'fetch',
    arguments: args,
    rawArguments: new Uint8Array(),
    requestBody: new Uint8Array(),
    method: 'GET',
    destination,
    credentialHandle: '',
    executionToken: 'tok',
    egressFetch: (url, init) => {
      calls.push({ url, init });
      const r = respond();
      return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
    },
  };
}

const run = (input: ConnectorInput): Promise<unknown> =>
  Promise.resolve(createWebFetchConnector().execute(input));

async function rejection(p: Promise<unknown>): Promise<ConnectError> {
  try {
    await p;
  } catch (e) {
    return ConnectError.from(e);
  }
  throw new Error('expected rejection');
}

describe('web_fetch connector', () => {
  it('converts HTML to text, dropping script/style and rendering links', async () => {
    const html = `<html><head><title> My &amp; Page </title><style>p{color:red}</style></head>
      <body><script>alert(1)</script><noscript>nojs</noscript><svg><text>svgtext</text></svg>
      <h1>Hello</h1><p>See   <a href="/other">the  docs</a> now.</p><p>Second</p></body></html>`;
    const calls: Call[] = [];
    const out = await run(
      inputFor(() => res(STATUS_OK, 'text/html; charset=utf-8', html), { url: URL_ }, URL_, calls),
    );
    expect(out).toEqual({
      url: URL_,
      final_url: URL_,
      status: STATUS_OK,
      content_type: 'text/html',
      title: 'My & Page',
      text: 'Hello\nSee the docs (https://example.test/other) now.\nSecond',
      offset: 0,
      next_offset: null,
      total_chars: 'Hello\nSee the docs (https://example.test/other) now.\nSecond'.length,
    });
    expect(calls[0]?.init?.method).toBe('GET');
    expect(calls[0]?.init?.headers?.['user-agent']).toBe('MagnetBot/1');
    expect(calls[0]?.init?.headers?.accept).toContain('text/html');
  });

  it('decodes the declared charset', async () => {
    const body = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
    const out = await run(inputFor(() => res(STATUS_OK, 'text/plain; charset=iso-8859-1', body)));
    expect(out).toMatchObject({ text: 'café', total_chars: 4 });
  });

  it('pages with offset/next_offset/total_chars and clamps max_chars to 8000', async () => {
    const text = 'x'.repeat(20000);
    const respond = (): EgressResponse => res(STATUS_OK, 'text/plain', text);
    const first = (await run(inputFor(respond, { url: URL_, max_chars: 100000 }))) as {
      text: string;
      next_offset: number | null;
      total_chars: number;
      offset: number;
    };
    expect(first.text.length).toBeLessThan(PAGE_LIMIT);
    expect(first.text.length).toBeGreaterThan(PAGE_LIMIT - 500);
    expect(first.next_offset).toBe(first.text.length);
    expect(first.total_chars).toBe(20000);
    const last = (await run(inputFor(respond, { url: URL_, offset: 16000, max_chars: 8000 }))) as {
      text: string;
      next_offset: number | null;
      offset: number;
    };
    expect(last.offset).toBe(16000);
    expect(last.text.length).toBe(4000);
    expect(last.next_offset).toBeNull();
    const tiny = (await run(inputFor(respond, { url: URL_, max_chars: 0 }))) as { text: string };
    expect(tiny.text.length).toBe(1);
  });

  it('defaults max_chars to 6000 and keeps paging fields ahead of text', async () => {
    const respond = (): EgressResponse => res(STATUS_OK, 'text/plain', 'x'.repeat(20000));
    const out = (await run(inputFor(respond))) as { text: string; next_offset: number };
    expect(out.text.length).toBe(DEFAULT_WINDOW);
    expect(out.next_offset).toBe(DEFAULT_WINDOW);
    const json = JSON.stringify(out);
    expect(Object.keys(out).at(-1)).toBe('text');
    expect(json.length).toBeLessThanOrEqual(WORKER_CAP);
    const prefix = json.slice(0, WORKER_CAP);
    expect(prefix).toContain('"next_offset":6000');
    expect(prefix).toContain('"total_chars":20000');
  });

  it('keeps next_offset in an 8000-char prefix of a clamped window', async () => {
    const respond = (): EgressResponse => res(STATUS_OK, 'text/plain', 'x'.repeat(20000));
    const out = await run(inputFor(respond, { url: URL_, max_chars: 100000 }));
    const { next_offset: next } = out as { next_offset: number };
    const prefix = JSON.stringify(out).slice(0, WORKER_CAP);
    expect(prefix).toContain(`"next_offset":${next}`);
    expect(prefix).toContain('"total_chars":20000');
  });

  async function pageAll(contentType: string, text: string, maxChars?: number): Promise<string> {
    const respond = (): EgressResponse => res(STATUS_OK, contentType, text);
    let offset = 0;
    let joined = '';
    for (let guard = 0; guard < 10000; guard++) {
      const args =
        maxChars === undefined ? { url: URL_, offset } : { url: URL_, offset, max_chars: maxChars };
      const out = (await run(inputFor(respond, args))) as {
        text: string;
        next_offset: number | null;
      };
      expect(escapeLikeWorker(JSON.stringify(out)).length).toBeLessThanOrEqual(WORKER_CAP);
      joined += out.text;
      if (out.next_offset === null) return joined;
      expect(out.next_offset).toBe(offset + out.text.length);
      offset = out.next_offset;
    }
    throw new Error('paging did not terminate');
  }

  const escapeLikeWorker = (s: string): string =>
    s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

  it.each([undefined, 8000])(
    'pages markup-heavy text to the end without skipping or duplicating (max_chars %s)',
    async (maxChars) => {
      const text = '<a href="x">&\\</a>\n\t'.repeat(3000) + '😀'.repeat(500) + 'end';
      expect(await pageAll('text/plain', text, maxChars)).toBe(text);
    },
  );

  it('never splits a surrogate pair across pages', async () => {
    const text = '😀'.repeat(1000);
    const joined = await pageAll('text/plain', text, 3);
    expect(joined).toBe(text);
    const out = (await run(
      inputFor(() => res(STATUS_OK, 'text/plain', text), { url: URL_, max_chars: 1 }),
    )) as { text: string; next_offset: number };
    expect(out.text).toBe('😀');
    expect(out.next_offset).toBe(2);
  });

  it('fits raw XML/RSS at the default window', async () => {
    const item = '<item><title>A &amp; B</title><link>https://e.test/?a=1&b=2</link></item>\n';
    const rss = `<?xml version="1.0"?><rss><channel>${item.repeat(1500)}</channel></rss>`;
    expect(await pageAll('application/rss+xml', rss)).toBe(rss);
  });

  it('caps a huge title so paging fields stay in the worker cut', async () => {
    const html = `<title>${'T'.repeat(9000)}</title>${'word '.repeat(4000)}`;
    const out = await run(inputFor(() => res(STATUS_OK, 'text/html', html)));
    const prefix = JSON.stringify(out).slice(0, WORKER_CAP);
    expect(prefix).toContain('"next_offset":6000');
    expect(prefix).toContain('"total_chars":');
  });

  it('uses x-magnet-final-url as final_url and as the link base', async () => {
    const finalUrl = 'https://example.test/moved/here';
    const out = await run(
      inputFor(() =>
        res(STATUS_OK, 'text/html', '<a href="next">go</a>', { 'x-magnet-final-url': finalUrl }),
      ),
    );
    expect(out).toMatchObject({
      url: URL_,
      final_url: finalUrl,
      text: 'go (https://example.test/moved/next)',
    });
  });

  it('resolves a leftover redirect_to against the final url', async () => {
    const out = await run(
      inputFor(() =>
        res(302, undefined, '', {
          location: 'other',
          'x-magnet-final-url': 'https://example.test/m/n',
        }),
      ),
    );
    expect(out).toEqual({ status: 302, redirect_to: 'https://example.test/m/other' });
  });

  it('maps the caller timeout to timeout and an immediately aborted transfer to upstream_aborted', async () => {
    expect(await run(inputFor(() => new EgressTimeoutError()))).toEqual({ error: 'timeout' });
    expect(await run(inputFor(() => new EgressAbortedError()))).toEqual({
      error: 'upstream_aborted',
    });
  });

  it('maps a proxy 504/502 JSON reason to {error}', async () => {
    const gw = (status: number, reason: string): EgressResponse =>
      res(status, 'application/json', JSON.stringify({ reason }));
    expect(await run(inputFor(() => gw(504, 'upstream_timeout')))).toEqual({
      error: 'upstream_timeout',
    });
    expect(await run(inputFor(() => gw(502, 'upstream_unreachable')))).toEqual({
      error: 'upstream_unreachable',
    });
    expect(await run(inputFor(() => gw(502, 'response_too_large')))).toEqual({
      error: 'response_too_large',
    });
    expect(await run(inputFor(() => res(502, 'text/html', 'bad gateway')))).toEqual({
      status: 502,
      text: 'bad gateway',
    });
  });

  it('reports a site 403 (HTML) as an upstream status, not denied', async () => {
    const out = await run(inputFor(() => res(403, 'text/html', '<h1>Forbidden</h1>')));
    expect(out).toEqual({ status: 403, text: '<h1>Forbidden</h1>' });
    const json = await run(inputFor(() => res(403, 'application/json', '{"message":"no"}')));
    expect(json).toEqual({ status: 403, text: '{"message":"no"}' });
  });

  it('reports application/pdf as unsupported_content_type', async () => {
    const out = await run(inputFor(() => res(STATUS_OK, 'application/pdf', '%PDF')));
    expect(out).toEqual({
      status: STATUS_OK,
      content_type: 'application/pdf',
      error: 'unsupported_content_type',
    });
  });

  it('returns redirect_to (resolved) for a 3xx with Location', async () => {
    const out = await run(inputFor(() => res(302, undefined, '', { location: '/moved' })));
    expect(out).toEqual({ status: 302, redirect_to: 'https://example.test/moved' });
  });

  it('returns status and the first 2000 chars for 4xx/5xx', async () => {
    const out = await run(inputFor(() => res(404, 'text/html', 'n'.repeat(5000))));
    expect(out).toEqual({ status: 404, text: 'n'.repeat(2000) });
  });

  it('maps an oversized body to {error: response_too_large}', async () => {
    const big = Buffer.alloc(2.5 * MIB, 0x61);
    expect(await run(inputFor(() => res(STATUS_OK, 'text/plain', big)))).toEqual({
      error: 'response_too_large',
    });
    expect(await run(inputFor(() => new ResponseTooLargeError(2 * MIB)))).toEqual({
      error: 'response_too_large',
    });
  });

  it('returns an egress 403 reason as a successful result', async () => {
    const body = '{"reason":"destination_private"}';
    const out = await run(inputFor(() => res(403, 'application/json', body)));
    expect(out).toEqual({ error: 'destination_private' });
  });

  it('does not decode binary or unsupported error bodies as text', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    expect(await run(inputFor(() => res(500, 'image/png', png)))).toEqual({
      status: 500,
      content_type: 'image/png',
      error: 'unsupported_content_type',
    });
    expect(await run(inputFor(() => res(404, 'application/pdf', '%PDF')))).toMatchObject({
      status: 404,
      error: 'unsupported_content_type',
    });
    expect(await run(inputFor(() => res(500, undefined, png)))).toMatchObject({
      error: 'unsupported_content_type',
    });
  });

  it('honours <meta charset> when the header has no charset', async () => {
    const latin = (s: string): Buffer => Buffer.from(s, 'latin1');
    const meta = latin('<html><head><meta charset="iso-8859-1"></head><body>caf\xe9</body></html>');
    expect(await run(inputFor(() => res(STATUS_OK, 'text/html', meta)))).toMatchObject({
      text: 'café',
    });
    const equiv = latin(
      '<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">caf\xe9',
    );
    expect(await run(inputFor(() => res(STATUS_OK, 'text/html', equiv)))).toMatchObject({
      text: 'café',
    });
    expect(await run(inputFor(() => res(404, 'text/html', equiv)))).toEqual({
      status: 404,
      text: '<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">café',
    });
    const header = res(
      STATUS_OK,
      'text/html; charset=utf-8',
      latin('<meta charset="iso-8859-1">é'),
    );
    expect(await run(inputFor(() => header))).toMatchObject({ text: '\ufffd' });
  });

  it('sniffs a missing Content-Type conservatively', async () => {
    const ok = (body: string | Buffer): Promise<unknown> =>
      run(inputFor(() => res(STATUS_OK, undefined, body)));
    expect(await ok('{"a":1}')).toMatchObject({ content_type: '', text: '{"a":1}' });
    expect(await ok('<!DOCTYPE html><title>T</title><p>hi</p>')).toMatchObject({
      title: 'T',
      text: 'hi',
    });
    expect(await ok('plain ünïcode text')).toMatchObject({ text: 'plain ünïcode text' });
    const unsupported = { status: STATUS_OK, content_type: '', error: 'unsupported_content_type' };
    expect(await ok(Buffer.from([0x61, 0x00, 0x62]))).toEqual(unsupported);
    expect(await ok(Buffer.from([0x63, 0x61, 0x66, 0xe9]))).toEqual(unsupported);
    expect(await ok('%PDF-1.4')).toEqual(unsupported);
  });

  it.each(['application/ld+json', 'application/atom+xml', 'application/vnd.api+json'])(
    'accepts the %s suffix media type',
    async (type) => {
      const out = await run(inputFor(() => res(STATUS_OK, type, '{"a":1}')));
      expect(out).toMatchObject({ content_type: type, text: '{"a":1}' });
    },
  );

  it.each([
    'https://example.test/a%2Fb',
    'https://example.test/a%2fb',
    'https://example.test/a%5Cb',
    'https://example.test/a%5cb',
    'https://example.test/a\\b',
  ])('rejects %s as unsupported_url without fetching', async (url) => {
    const calls: Call[] = [];
    const out = await run(inputFor(() => res(STATUS_OK, 'text/plain', 'x'), { url }, url, calls));
    const detail = url.includes('\\') ? 'backslash in path' : 'encoded slash in path';
    expect(out).toEqual({ error: 'unsupported_url', detail });
    expect(calls).toHaveLength(0);
  });

  it('allows an encoded slash in the query string', async () => {
    const url = 'https://example.test/a?next=%2Fb';
    const out = await run(inputFor(() => res(STATUS_OK, 'text/plain', 'x'), { url }, url));
    expect(out).toMatchObject({ text: 'x' });
  });

  it('refuses destination != url with InvalidArgument', async () => {
    const err = await rejection(
      run(inputFor(() => res(STATUS_OK, 'text/plain', 'x'), { url: URL_ }, 'https://other.test/')),
    );
    expect(err.code).toBe(Code.InvalidArgument);
  });

  it('refuses non-http(s) urls with InvalidArgument', async () => {
    const file = 'file:///etc/passwd';
    const err = await rejection(
      run(inputFor(() => res(STATUS_OK, 'text/plain', 'x'), { url: file }, file)),
    );
    expect(err.code).toBe(Code.InvalidArgument);
  });
});
