import { createServer } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { AnswerPackageOfferResult, ComputerPackages, PackageSettings } from '@magnet/api-contract';
import type { Agents, Computer } from '@magnet/guard-proto';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleComputerPackages, isComputerPackagesRoute } from './computer-packages.js';

const USER = ulid();
const AGENT = ulid();
const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const MAX_BODY_BYTES = 16_384;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;

const basePath = `/v1/agents/${AGENT}/computer/packages`;
const settingsPath = `/v1/agents/${AGENT}/computer/package-settings`;
const OFFER = ulid();
const failed = { package: 'ffmpeg', reason: 'no candidate' };
const offer = {
  id: OFFER,
  packages: ['htop', 'ffmpeg'],
  status: 'installing',
  createdAt: '2026-11-02T10:00:00Z',
  installed: ['htop'],
  failed: [failed],
};

let getAgent: () => Promise<unknown>;
let rpc: (name: string, req: Record<string, unknown>) => Promise<unknown>;
let calls: [string, Record<string, unknown>][];
let stopServer: () => Promise<void>;
let url: string;

beforeAll(async () => {
  const method = (name: string) => (r: Record<string, unknown>) => {
    calls.push([name, r]);
    return rpc(name, r);
  };
  const server = createServer((req, res) => {
    const deps = {
      agents: { getAgent: () => getAgent() } as unknown as Client<typeof Agents>,
      computer: {
        listPackages: method('listPackages'),
        answerOffer: method('answerOffer'),
        forgetPackage: method('forgetPackage'),
        setPackageSettings: method('setPackageSettings'),
      } as unknown as Client<typeof Computer>,
    };
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    void handleComputerPackages(deps, USER, path, req, res);
  });
  const listening = await listenEphemeral(server);
  url = listening.url;
  stopServer = listening.close;
});

afterAll(() => stopServer());

const send = (method: string, path: string, body?: unknown) =>
  fetch(`${url}${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const reject = (c: Code) => () => Promise.reject(new ConnectError('x', c));

function reset(): void {
  calls = [];
  getAgent = () => Promise.resolve({});
  rpc = () => Promise.resolve({});
}

describe('computer packages', () => {
  it('routes only the package paths and methods', () => {
    expect(isComputerPackagesRoute('GET', basePath)).toBe(true);
    expect(isComputerPackagesRoute('POST', `${basePath}/offers/${OFFER}`)).toBe(true);
    expect(isComputerPackagesRoute('DELETE', `${basePath}/htop`)).toBe(true);
    expect(isComputerPackagesRoute('PUT', settingsPath)).toBe(true);
    expect(isComputerPackagesRoute('GET', settingsPath)).toBe(false);
    expect(isComputerPackagesRoute('PUT', basePath)).toBe(false);
    expect(isComputerPackagesRoute('GET', `${basePath}/htop`)).toBe(false);
  });

  it('GET lists approved packages, the offer with failures, and the shared flag', async () => {
    reset();
    rpc = () =>
      Promise.resolve({
        approved: [{ name: 'htop', approvedAt: '2026-11-01T09:00:00Z' }],
        offer,
        shared: true,
        autoReinstall: false,
      });
    const res = await send('GET', basePath);
    const body = ComputerPackages.parse(await res.json());
    expect(body).toEqual({
      approved: [{ name: 'htop', approvedAt: '2026-11-01T09:00:00Z', source: 'apt' }],
      offer: { ...offer, status: 'installing', failed: [failed] },
      shared: true,
      autoReinstall: false,
    });
    expect(calls).toEqual([['listPackages', { userId: USER, agentId: AGENT }]]);
  });

  it('GET answers a null offer when the runtime has none', async () => {
    reset();
    rpc = () => Promise.resolve({ approved: [], shared: false, autoReinstall: true });
    const body = ComputerPackages.parse(await (await send('GET', basePath)).json());
    expect(body).toEqual({ approved: [], offer: null, shared: false, autoReinstall: true });
  });

  it('GET reports a local .deb as local and never exposes its file path', async () => {
    reset();
    rpc = () =>
      Promise.resolve({
        approved: [
          {
            name: 'mytool',
            approvedAt: '2026-11-01T09:00:00Z',
            source: 'deb',
            path: '/srv/mytool.deb',
          },
          { name: 'htop', approvedAt: '2026-11-01T09:00:00Z', source: 'apt' },
          { name: 'jq', approvedAt: '2026-11-01T09:00:00Z', source: '' },
          { name: 'curl', approvedAt: '2026-11-01T09:00:00Z' },
        ],
        shared: false,
        autoReinstall: true,
      });
    const raw = await (await send('GET', basePath)).text();
    expect(raw).not.toContain('/srv/mytool.deb');
    expect(ComputerPackages.parse(JSON.parse(raw)).approved).toEqual([
      { name: 'mytool', approvedAt: '2026-11-01T09:00:00Z', source: 'local' },
      { name: 'htop', approvedAt: '2026-11-01T09:00:00Z', source: 'apt' },
      { name: 'jq', approvedAt: '2026-11-01T09:00:00Z', source: 'apt' },
      { name: 'curl', approvedAt: '2026-11-01T09:00:00Z', source: 'apt' },
    ]);
  });

  it('POST answers 202 with the runtime status and forwards the choice', async () => {
    reset();
    rpc = () => Promise.resolve({ status: 'installing' });
    const res = await send('POST', `${basePath}/offers/${OFFER}`, {
      reinstall: ['htop'],
      forget: ['ffmpeg'],
    });
    expect(res.status).toBe(HTTP_ACCEPTED);
    expect(AnswerPackageOfferResult.parse(await res.json())).toEqual({ status: 'installing' });
    expect(calls).toEqual([
      [
        'answerOffer',
        { userId: USER, agentId: AGENT, offerId: OFFER, reinstall: ['htop'], forget: ['ffmpeg'] },
      ],
    ]);
  });

  it.each([
    [Code.NotFound, HTTP_NOT_FOUND, 'not_found'],
    [Code.FailedPrecondition, HTTP_CONFLICT, 'offer_not_pending'],
    [Code.InvalidArgument, HTTP_BAD_REQUEST, 'invalid_body'],
  ])('POST maps runtime code %s to %s %s', async (code, status, error) => {
    reset();
    rpc = reject(code);
    const res = await send('POST', `${basePath}/offers/${OFFER}`, { reinstall: [], forget: [] });
    expect(res.status).toBe(status);
    expect(((await res.json()) as { code: string }).code).toBe(error);
  });

  it.each([
    [{ reinstall: ['htop'] }],
    [{ reinstall: ['Bad Name'], forget: [] }],
    [{ reinstall: [], forget: [], extra: 1 }],
  ])('POST refuses the invalid body %j without calling the runtime', async (body) => {
    reset();
    const res = await send('POST', `${basePath}/offers/${OFFER}`, body);
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(calls).toEqual([]);
  });

  it('POST answers 413 payload_too_large for an oversized body without calling the runtime', async () => {
    reset();
    const res = await send('POST', `${basePath}/offers/${OFFER}`, {
      reinstall: ['x'.repeat(MAX_BODY_BYTES)],
    });
    expect(res.status).toBe(HTTP_PAYLOAD_TOO_LARGE);
    expect(await res.json()).toEqual({
      code: 'payload_too_large',
      message: 'request body too large',
    });
    expect(calls).toEqual([]);
  });

  it('DELETE forgets a package with 204', async () => {
    reset();
    const res = await send('DELETE', `${basePath}/libstdc%2B%2B6`);
    expect(res.status).toBe(HTTP_NO_CONTENT);
    expect(calls).toEqual([['forgetPackage', { userId: USER, name: 'libstdc++6' }]]);
  });

  it('DELETE answers 404 when the runtime does not know the package', async () => {
    reset();
    rpc = reject(Code.NotFound);
    expect((await send('DELETE', `${basePath}/htop`)).status).toBe(HTTP_NOT_FOUND);
  });

  it('DELETE refuses a bad name with 400 without calling the runtime', async () => {
    reset();
    expect((await send('DELETE', `${basePath}/Bad_Name`)).status).toBe(HTTP_BAD_REQUEST);
    expect(calls).toEqual([]);
  });

  it('refuses a non-owner with 404 on every route', async () => {
    reset();
    getAgent = reject(Code.NotFound);
    const results = await Promise.all([
      send('GET', basePath),
      send('POST', `${basePath}/offers/${OFFER}`, { reinstall: [], forget: [] }),
      send('DELETE', `${basePath}/htop`),
      send('PUT', settingsPath, { autoReinstall: false }),
    ]);
    expect(results.map((r) => r.status)).toEqual(Array(results.length).fill(HTTP_NOT_FOUND));
    expect(calls).toEqual([]);
  });

  it('answers 503 when the runtime is down', async () => {
    reset();
    rpc = reject(Code.Unavailable);
    expect((await send('GET', basePath)).status).toBe(HTTP_UNAVAILABLE);
    expect((await send('DELETE', `${basePath}/htop`)).status).toBe(HTTP_UNAVAILABLE);
    const put = await send('PUT', settingsPath, { autoReinstall: true });
    expect(put.status).toBe(HTTP_UNAVAILABLE);
  });

  it('PUT package-settings saves the switch and answers the runtime value', async () => {
    reset();
    rpc = () => Promise.resolve({ autoReinstall: false });
    const res = await send('PUT', settingsPath, { autoReinstall: false });
    expect(res.status).toBe(HTTP_OK);
    expect(PackageSettings.parse(await res.json())).toEqual({ autoReinstall: false });
    expect(calls).toEqual([['setPackageSettings', { userId: USER, autoReinstall: false }]]);
  });

  it.each([[{}], [{ autoReinstall: 'yes' }], [{ autoReinstall: true, extra: 1 }]])(
    'PUT package-settings refuses the invalid body %j without calling the runtime',
    async (body) => {
      reset();
      const res = await send('PUT', settingsPath, body);
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      expect(((await res.json()) as { code: string }).code).toBe('invalid_body');
      expect(calls).toEqual([]);
    },
  );

  it('PUT package-settings answers 413 for an oversized body', async () => {
    reset();
    const res = await send('PUT', settingsPath, {
      autoReinstall: true,
      pad: 'x'.repeat(MAX_BODY_BYTES),
    });
    expect(res.status).toBe(HTTP_PAYLOAD_TOO_LARGE);
    expect(calls).toEqual([]);
  });

  it('PUT package-settings maps a runtime NotFound to 404', async () => {
    reset();
    rpc = reject(Code.NotFound);
    expect((await send('PUT', settingsPath, { autoReinstall: true })).status).toBe(HTTP_NOT_FOUND);
  });
});
