import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { Code, ConnectError } from '@connectrpc/connect';
import { PrChoice } from '@magnet/guard-proto';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { dispatchGate } from './gate-settings.js';
import type { GateSettingsDeps } from './gate-settings.js';

const USER = ulid();
const URL_PATH = '/v1/gate/pr-approval';

const getPrApproval = vi.fn();
const setPrApproval = vi.fn();
const guard = { getPrApproval, setPrApproval } as unknown as GateSettingsDeps['guard'];

function request(method: string, body?: unknown): IncomingMessage {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const headers = { authorization: 'Bearer tok-a' };
  return Object.assign(Readable.from(raw), { method, url: URL_PATH, headers }) as IncomingMessage;
}

/** Sends one request through the gate dispatcher; the flag is on unless `on` says otherwise. */
async function call(method: string, body?: unknown, on = true) {
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const deps = { guard, nativeDevelopment: on } as unknown as GateSettingsDeps;
  const out = dispatchGate(
    deps,
    USER,
    request(method, body),
    URL_PATH,
    res as unknown as ServerResponse,
  );
  await out;
  const sent = res.end.mock.calls[0]?.[0];
  return {
    status: res.writeHead.mock.calls[0]?.[0] as number | undefined,
    body: sent === undefined ? undefined : (JSON.parse(String(sent)) as unknown),
  };
}

const unset = { clearOpenPr: false, clearMergePr: false };

describe('GET /v1/gate/pr-approval', () => {
  it('reads the settings, with an unspecified choice as null', async () => {
    getPrApproval.mockResolvedValueOnce({ openPr: PrChoice.AUTO, mergePr: PrChoice.ASK });
    expect(await call('GET')).toEqual({ status: 200, body: { open_pr: 'auto', merge_pr: 'ask' } });
    expect(getPrApproval).toHaveBeenLastCalledWith({ userOidcToken: 'tok-a' });
    getPrApproval.mockResolvedValueOnce({ openPr: PrChoice.UNSPECIFIED, mergePr: PrChoice.AUTO });
    expect((await call('GET')).body).toEqual({ open_pr: null, merge_pr: null });
  });

  it('answers 404 not_found with the flag off, without asking the guard', async () => {
    getPrApproval.mockClear();
    const out = await call('GET', undefined, false);
    expect(out.status).toBe(404);
    expect(out.body).toMatchObject({ code: 'not_found' });
    expect(getPrApproval).not.toHaveBeenCalled();
  });
});

describe('PUT /v1/gate/pr-approval', () => {
  it('sets a choice and answers the stored settings', async () => {
    setPrApproval.mockResolvedValueOnce({ openPr: PrChoice.AUTO, mergePr: PrChoice.UNSPECIFIED });
    const out = await call('PUT', { open_pr: 'auto' });
    expect(out).toEqual({ status: 200, body: { open_pr: 'auto', merge_pr: null } });
    expect(setPrApproval).toHaveBeenLastCalledWith({
      ...{ userOidcToken: 'tok-a', openPr: PrChoice.AUTO },
      ...unset,
    });
  });

  it('clears a key set to null and leaves the other as it is', async () => {
    setPrApproval.mockResolvedValueOnce({ openPr: PrChoice.ASK, mergePr: PrChoice.UNSPECIFIED });
    await call('PUT', { merge_pr: null });
    expect(setPrApproval).toHaveBeenLastCalledWith({
      userOidcToken: 'tok-a',
      clearOpenPr: false,
      clearMergePr: true,
    });
  });

  it('passes the guard step-up answer through as 403 step_up_required', async () => {
    const err = new ConnectError('step_up_required', Code.FailedPrecondition);
    setPrApproval.mockRejectedValueOnce(err);
    const out = await call('PUT', { open_pr: 'auto' });
    expect(out.status).toBe(403);
    expect(out.body).toMatchObject({ code: 'step_up_required' });
  });

  it('answers 502 guard_unavailable when the guard call fails', async () => {
    setPrApproval.mockRejectedValueOnce(new Error('down'));
    const out = await call('PUT', { open_pr: 'ask' });
    expect(out.status).toBe(502);
    expect(out.body).toMatchObject({ code: 'guard_unavailable' });
  });

  it.each([{ merge_pr: 'auto' }, {}, { open_pr: 'sometimes' }, { open_pr: 'ask', extra: 1 }])(
    'answers 422 invalid_body for %j without asking the guard',
    async (body) => {
      setPrApproval.mockClear();
      const out = await call('PUT', body);
      expect(out.status).toBe(422);
      expect(out.body).toMatchObject({ code: 'invalid_body' });
      expect(setPrApproval).not.toHaveBeenCalled();
    },
  );

  it('answers 404 not_found with the flag off, without asking the guard', async () => {
    setPrApproval.mockClear();
    const out = await call('PUT', { open_pr: 'ask' }, false);
    expect(out.status).toBe(404);
    expect(setPrApproval).not.toHaveBeenCalled();
  });
});
