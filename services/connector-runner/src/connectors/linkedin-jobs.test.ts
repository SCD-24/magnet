import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConnectError } from '@connectrpc/connect';
import type { EgressResponse } from '../egress-client.js';
import type { ConnectorInput } from '../executor.js';
import { createLinkedinJobsConnector } from './linkedin-jobs.js';
import { DESCRIPTION_MAX_CHARS } from './linkedin-jobs-html.js';

// Recorded with curl on 2026-11-23 (no cookies, no credentials): the search for
// keywords=software engineer, location=Berlin, start=0, and the posting of its first card.
const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/linkedin-jobs/${name}`, import.meta.url), 'utf8');
const SEARCH_HTML = fixture('search-software-engineer-berlin.html');
const POSTING_HTML = fixture('job-posting-4474086156.html');

const SEARCH_DEST = 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search';
const POSTING_DEST = 'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting';
const POSTING_API = `${POSTING_DEST}/4474086156`;
const JOB_ID = '4474086156';

function res(status: number, body = ''): EgressResponse {
  return { status, headers: { 'content-type': 'text/html' }, body: Buffer.from(body) };
}

function inputFor(
  action: 'search' | 'read',
  args: Record<string, unknown>,
  response: EgressResponse,
  calls: string[] = [],
): ConnectorInput {
  const destination = action === 'read' ? POSTING_DEST : SEARCH_DEST;
  return {
    toolRef: `linkedin_jobs@1:${action}`,
    action,
    arguments: args,
    rawArguments: new Uint8Array(),
    requestBody: new Uint8Array(),
    method: 'GET',
    destination,
    credentialHandle: '',
    executionToken: 'tok',
    egressFetch: (u) => {
      calls.push(u);
      return Promise.resolve(response);
    },
  };
}

const run = (input: ConnectorInput): Promise<unknown> =>
  Promise.resolve(createLinkedinJobsConnector().execute(input));

describe('linkedin_jobs search', () => {
  it('parses the recorded search page into plain-text rows after one GET', async () => {
    const calls: string[] = [];
    const args = { keywords: 'software engineer', location: 'Berlin' };
    const out = (await run(inputFor('search', args, res(200, SEARCH_HTML), calls))) as {
      rows: Record<string, string>[];
    };
    expect(calls).toEqual([`${SEARCH_DEST}?keywords=software+engineer&location=Berlin&start=0`]);
    expect(out.rows).toHaveLength(10);
    expect(out.rows[0]).toEqual({
      title: 'Senior Backend Developer (m/w/d) – C# / .NET',
      company: 'Vivecti Group',
      location: 'Berlin, Berlin, Germany',
      posted: '2026-10-06',
      url: `https://www.linkedin.com/jobs/view/${JOB_ID}`,
      job_id: JOB_ID,
    });
    expect(JSON.stringify(out)).not.toMatch(/[<>]/);
    expect(out).toMatchObject({ keywords: 'software engineer', location: 'Berlin', start: 0 });
  });

  it('caps rows at limit, clamps limit and start, and URL-encodes every parameter', async () => {
    const calls: string[] = [];
    const args = { keywords: 'a&b=c', location: 'São Paulo#x', limit: 3, start: -7.5 };
    const out = (await run(inputFor('search', args, res(200, SEARCH_HTML), calls))) as {
      rows: unknown[];
    };
    expect(out.rows).toHaveLength(3);
    expect(calls).toEqual([
      `${SEARCH_DEST}?keywords=a%26b%3Dc&location=S%C3%A3o+Paulo%23x&start=0`,
    ]);
    const many = (await run(
      inputFor('search', { keywords: 'x', limit: 999 }, res(200, SEARCH_HTML)),
    )) as {
      rows: unknown[];
    };
    expect(many.rows).toHaveLength(10);
  });

  it('returns an empty rows array for a page without job cards', async () => {
    // Hand-written: LinkedIn served fallback cards for nonsense keywords, so no empty page was recorded.
    for (const body of ['', '<!DOCTYPE html>\n']) {
      const out = await run(inputFor('search', { keywords: 'x' }, res(200, body)));
      expect(out).toEqual({ keywords: 'x', location: '', start: 0, rows: [] });
    }
  });

  it('includes salary when the card has one', async () => {
    // Hand-written card in the recorded card markup, plus the salary element it can carry.
    const card = `<li><div data-entity-urn="urn:li:jobPosting:42">
      <h3 class="base-search-card__title">Dev &amp; Ops</h3>
      <h4 class="base-search-card__subtitle"><a href="https://de.linkedin.com/company/x">Acme</a></h4>
      <span class="job-search-card__salary-info">€70,000 - €90,000</span>
      <span class="job-search-card__location">Berlin</span>
      <time class="job-search-card__listdate--new" datetime="2026-11-20">2 days ago</time></div></li>`;
    const out = await run(inputFor('search', { keywords: 'x' }, res(200, card)));
    expect(out).toMatchObject({
      rows: [
        {
          title: 'Dev & Ops',
          company: 'Acme',
          location: 'Berlin',
          posted: '2026-11-20',
          url: 'https://www.linkedin.com/jobs/view/42',
          job_id: '42',
          salary: '€70,000 - €90,000',
        },
      ],
    });
  });

  it('rejects missing keywords and a non-linkedin destination without fetching', async () => {
    const calls: string[] = [];
    await expect(run(inputFor('search', {}, res(200), calls))).rejects.toBeInstanceOf(ConnectError);
    const other = {
      ...inputFor('search', { keywords: 'x' }, res(200), calls),
      destination: 'https://evil.test/',
    };
    await expect(run(other)).rejects.toBeInstanceOf(ConnectError);
    expect(calls).toEqual([]);
  });
});

describe('linkedin_jobs read', () => {
  it('parses the recorded posting into plain-text fields', async () => {
    const calls: string[] = [];
    const jobUrl = `https://www.linkedin.com/jobs/view/${JOB_ID}`;
    const out = (await run(
      inputFor('read', { job_url: jobUrl }, res(200, POSTING_HTML), calls),
    )) as Record<string, unknown>;
    expect(calls).toEqual([POSTING_API]);
    expect(out).toMatchObject({
      job_id: JOB_ID,
      url: jobUrl,
      title: 'Senior Backend Developer (m/w/d) – C# / .NET',
      company: 'Vivecti Group',
      location: 'Berlin, Berlin, Germany',
      posted: '1 month ago',
      description_truncated: false,
      criteria: [
        { name: 'Seniority level', value: 'Mid-Senior level' },
        { name: 'Employment type', value: 'Full-time' },
        { name: 'Industries', value: 'IT Services and IT Consulting' },
      ],
    });
    const description = String(out.description);
    expect(description).toMatch(/^Du liebst sauberen Code/);
    expect(description).toContain('Sport & Gesundheit');
    expect(JSON.stringify(out)).not.toMatch(/[<>]/);
  });

  it('caps the description at the text cap', async () => {
    // Hand-written page in the recorded markup with an oversized description.
    const html = `<h2 class="top-card-layout__title">T</h2>
      <div class="show-more-less-html__markup">${'word '.repeat(DESCRIPTION_MAX_CHARS)}</div>`;
    const out = await run(inputFor('read', { job_url: JOB_ID }, res(200, html)));
    expect(out).toMatchObject({ title: 'T', description_truncated: true, criteria: [] });
    expect(String((out as { description: string }).description)).toHaveLength(
      DESCRIPTION_MAX_CHARS,
    );
  });

  it('normalises every accepted job_url form to the same posting request', async () => {
    const forms = [
      JOB_ID,
      `https://www.linkedin.com/jobs/view/${JOB_ID}`,
      `https://www.linkedin.com/jobs/view/${JOB_ID}/?trk=x&refId=y`,
      `https://www.linkedin.com/jobs/view/senior-backend-developer-m-w-d-%E2%80%93-c%23-net-at-vivecti-group-${JOB_ID}`,
      `https://linkedin.com/jobs/view/some-title-${JOB_ID}#frag`,
    ];
    for (const jobUrl of forms) {
      const calls: string[] = [];
      const out = await run(inputFor('read', { job_url: jobUrl }, res(200, POSTING_HTML), calls));
      expect(calls).toEqual([POSTING_API]);
      expect(out).toMatchObject({
        job_id: JOB_ID,
        url: `https://www.linkedin.com/jobs/view/${JOB_ID}`,
      });
    }
  });

  it('rejects a job_url with another host, scheme or path without fetching', async () => {
    const bad = [
      `http://www.linkedin.com/jobs/view/${JOB_ID}`,
      `https://evil.test/jobs/view/${JOB_ID}`,
      `https://www.linkedin.com.evil.test/jobs/view/${JOB_ID}`,
      `https://de.linkedin.com/jobs/view/${JOB_ID}`,
      `ftp://www.linkedin.com/jobs/view/${JOB_ID}`,
      `javascript:alert(${JOB_ID})`,
      `https://www.linkedin.com/jobs/search/?currentJobId=${JOB_ID}`,
      `https://www.linkedin.com/jobs/view/${JOB_ID}/apply`,
      `${JOB_ID}abc`,
      '',
    ];
    const calls: string[] = [];
    for (const jobUrl of bad) {
      await expect(
        run(inputFor('read', { job_url: jobUrl }, res(200), calls)),
      ).rejects.toBeInstanceOf(ConnectError);
    }
    expect(calls).toEqual([]);
  });

  it('fetches under the fixed destination for a slugged URL, a bare id and a no-www URL', async () => {
    const forms = [
      `https://www.linkedin.com/jobs/view/senior-dev-at-acme-${JOB_ID}`,
      JOB_ID,
      `https://linkedin.com/jobs/view/${JOB_ID}`,
    ];
    for (const jobUrl of forms) {
      const calls: string[] = [];
      const input = inputFor('read', { job_url: jobUrl }, res(200, POSTING_HTML), calls);
      await run(input);
      expect(calls).toHaveLength(1);
      expect(input.destination).toBe(POSTING_DEST);
      expect(calls[0]?.startsWith(`${POSTING_DEST}/`)).toBe(true);
    }
  });

  it('rejects a foreign-host job_url without fetching', async () => {
    const calls: string[] = [];
    const jobUrl = `https://example.com/jobs/view/${JOB_ID}`;
    await expect(
      run(inputFor('read', { job_url: jobUrl }, res(200), calls)),
    ).rejects.toBeInstanceOf(ConnectError);
    expect(calls).toEqual([]);
  });

  it('reports a 200 page that is not a job posting', async () => {
    const out = await run(inputFor('read', { job_url: JOB_ID }, res(200, '<html>authwall</html>')));
    expect(out).toEqual({ error: 'linkedin_unparseable', job_id: JOB_ID });
  });
});

describe('linkedin_jobs upstream statuses', () => {
  const cases: [number, string][] = [
    [999, 'linkedin_blocked'],
    [429, 'linkedin_rate_limited'],
    [404, 'linkedin_not_found'],
    [400, 'linkedin_http_error'],
    [302, 'linkedin_http_error'],
    [500, 'linkedin_http_error'],
  ];
  it.each(cases)('maps status %i to %s for both actions', async (status, error) => {
    // The 429 body LinkedIn really sends is a script challenge page; its text must not leak.
    const body = '<html><script>challenge()</script></html>';
    expect(await run(inputFor('search', { keywords: 'x' }, res(status, body)))).toEqual({
      error,
      status,
    });
    expect(await run(inputFor('read', { job_url: JOB_ID }, res(status, body)))).toEqual({
      error,
      status,
    });
  });

  it('rejects an unknown action', async () => {
    const input = { ...inputFor('search', { keywords: 'x' }, res(200)), action: 'apply' };
    await expect(run(input)).rejects.toBeInstanceOf(ConnectError);
  });
});
