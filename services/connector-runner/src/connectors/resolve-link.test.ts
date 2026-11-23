import { describe, expect, it } from 'vitest';
import { ConnectError } from '@connectrpc/connect';
import type { EgressInit, EgressResponse } from '../egress-client.js';
import type { ConnectorInput } from '../executor.js';
import { createResolveLinkConnector } from './resolve-link.js';

const SHORT_URL = 'https://lnkd.in/eAbCd123';
const PAGE_URL = 'https://example.test/a';
const TARGET = 'https://jobs.example.org/apply?id=7&ref=li';
const STATUS_OK = 200;
const STATUS_FOUND = 302;

// Hand-written from the observed structure of the LinkedIn external-link interstitial (an anchor
// marked external_url_click whose href is the target, entity-encoded); NOT a recorded response.
const INTERSTITIAL = `<!DOCTYPE html><html><head><title>Redirecting</title></head><body>
  <p>This link will take you to a page that's not on LinkedIn</p>
  <a data-tracking-control-name="other" href="https://www.linkedin.com/help">Help</a>
  <a data-tracking-control-name="external_url_click" class="x" href="https://jobs.example.org/apply?id=7&amp;ref=li">Continue</a>
</body></html>`;

interface Call {
  url: string;
  init?: EgressInit;
}

function res(status: number, body = '', headers: Record<string, string> = {}): EgressResponse {
  return { status, headers, body: Buffer.from(body) };
}

function inputFor(url: string, response: EgressResponse, calls: Call[] = []): ConnectorInput {
  return {
    toolRef: 'resolve_link@1:resolve',
    action: 'resolve',
    arguments: { url },
    rawArguments: new Uint8Array(),
    requestBody: new Uint8Array(),
    method: 'GET',
    destination: url,
    credentialHandle: '',
    executionToken: 'tok',
    egressFetch: (u, init) => {
      calls.push({ url: u, init });
      return Promise.resolve(response);
    },
  };
}

const run = (input: ConnectorInput): Promise<unknown> =>
  Promise.resolve(createResolveLinkConnector().execute(input));

describe('resolve_link connector', () => {
  it('returns the Location of a redirect after exactly one GET', async () => {
    const calls: Call[] = [];
    const out = await run(inputFor(PAGE_URL, res(STATUS_FOUND, '', { location: TARGET }), calls));
    expect(out).toEqual({ final_url: TARGET, status: STATUS_FOUND });
    expect(calls.map((c) => c.url)).toEqual([PAGE_URL]);
  });

  it('resolves a relative Location against the requested URL', async () => {
    const out = await run(inputFor(PAGE_URL, res(STATUS_FOUND, '', { location: '/b?x=1' })));
    expect(out).toEqual({ final_url: 'https://example.test/b?x=1', status: STATUS_FOUND });
  });

  it('reports a redirect without a Location or to a non-http target', async () => {
    expect(await run(inputFor(PAGE_URL, res(STATUS_FOUND)))).toEqual({
      error: 'redirect_without_location',
      status: STATUS_FOUND,
    });
    const odd = res(STATUS_FOUND, '', { location: 'javascript:alert(1)' });
    expect(await run(inputFor(PAGE_URL, odd))).toEqual({
      error: 'redirect_target_not_http',
      status: STATUS_FOUND,
    });
  });

  it('parses the target out of the lnkd.in interstitial without fetching it', async () => {
    const calls: Call[] = [];
    const out = await run(inputFor(SHORT_URL, res(STATUS_OK, INTERSTITIAL), calls));
    expect(out).toEqual({ final_url: TARGET, status: STATUS_OK });
    expect(calls.map((c) => c.url)).toEqual([SHORT_URL]);
  });

  it('returns the requested URL for a non-redirect page, ignoring page links', async () => {
    const out = await run(inputFor(PAGE_URL, res(STATUS_OK, INTERSTITIAL)));
    expect(out).toEqual({ final_url: PAGE_URL, status: STATUS_OK });
  });

  it('reports an lnkd.in page with malformed or target-less HTML', async () => {
    const bad = [
      '<a data-tracking-control-name="external_url_click" href="ftp://x.test/f">go',
      '<a data-tracking-control-name="external_url_click"',
      '<html><body>no links',
      '',
    ];
    for (const html of bad) {
      expect(await run(inputFor(SHORT_URL, res(STATUS_OK, html)))).toEqual({
        error: 'interstitial_target_not_found',
        status: STATUS_OK,
      });
    }
  });

  it('rejects a non-http(s) scheme, a malformed URL and a mismatched destination', async () => {
    for (const url of ['ftp://example.test/f', 'file:///etc/passwd', 'not a url', '']) {
      await expect(run(inputFor(url, res(STATUS_OK)))).rejects.toBeInstanceOf(ConnectError);
    }
    const mismatch = { ...inputFor(PAGE_URL, res(STATUS_OK)), destination: 'https://other.test/' };
    await expect(run(mismatch)).rejects.toBeInstanceOf(ConnectError);
  });
});
