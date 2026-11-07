import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect as h2connect } from 'node:http2';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { Code } from '@connectrpc/connect';
import { Executor, ExecuteRequestSchema, ExecuteResponseSchema } from '@magnet/guard-proto';
import { createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { egressFetch } from './egress-client.js';
import { MCP_CONNECTOR_ID, createExecuteHandler } from './executor.js';
import type { Connector, ConnectorInput } from './executor.js';

const TOKEN = 'tok-SECRET-123';
const ID = '01HZ0000000000000000000000';
const ids = { decisionId: ID, requestId: ID, taskId: ID, agentId: ID, userId: ID };
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

let grpc: GrpcServer | undefined;
let closeHttp: (() => Promise<void>) | undefined;
const lines: string[] = [];
const logger = createLogger('t', 'debug', { write: (s: string) => void lines.push(s) });

beforeEach(() => {
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
});

afterEach(async () => {
  await grpc?.close();
  await closeHttp?.();
  grpc = undefined;
  closeHttp = undefined;
  vi.unstubAllEnvs();
});

async function clientFor(connectors: Map<string, Connector>) {
  const execute = createExecuteHandler({
    connectors,
    logger,
    egressProxyUrl: 'http://127.0.0.1:1',
  });
  grpc = await startGrpcServer({
    service: 't',
    port: 0,
    host: '127.0.0.1',
    logger,
    routes: (r) => r.service(Executor, { execute }),
  });
  return { execute: (req: Record<string, unknown>) => callExecute(grpc?.port ?? 0, req) };
}

const GRPC_HEADER_BYTES = 5;

/** Minimal gRPC unary client (connect-node is not a dependency of this package). */
function callExecute(port: number, fields: Record<string, unknown>) {
  const msg = toBinary(ExecuteRequestSchema, create(ExecuteRequestSchema, fields));
  const frame = Buffer.alloc(GRPC_HEADER_BYTES + msg.length);
  frame.writeUInt32BE(msg.length, 1);
  frame.set(msg, GRPC_HEADER_BYTES);
  const session = h2connect(`http://127.0.0.1:${port}`);
  const req = session.request({
    ':method': 'POST',
    ':path': '/guard.v1.Executor/Execute',
    'content-type': 'application/grpc',
    te: 'trailers',
  });
  return new Promise<{ code: number; message: string; result: Uint8Array; status: string }>(
    (resolve, reject) => {
      const chunks: Buffer[] = [];
      let code = 0;
      let message = '';
      req.on('response', (h) => {
        if (h['grpc-status'] !== undefined) code = Number(h['grpc-status']);
        message = String(h['grpc-message'] ?? message);
      });
      req.on('trailers', (t) => {
        code = Number(t['grpc-status'] ?? code);
        message = String(t['grpc-message'] ?? message);
      });
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('error', reject);
      req.on('end', () => {
        session.close();
        const body = Buffer.concat(chunks);
        const res =
          body.length > GRPC_HEADER_BYTES
            ? fromBinary(ExecuteResponseSchema, body.subarray(GRPC_HEADER_BYTES))
            : create(ExecuteResponseSchema);
        resolve({ code, message, result: res.result, status: res.status });
      });
      req.end(frame);
    },
  );
}

const base = {
  ...ids,
  toolRef: 'echo@1:run',
  arguments: enc('{"a":1}'),
  executionToken: TOKEN,
  method: 'POST',
};

describe('Executor.Execute', () => {
  it('passes parsed arguments to the connector and returns its result', async () => {
    let seen: ConnectorInput | undefined;
    const echo: Connector = {
      execute: (input) => {
        seen = input;
        return Promise.resolve({ ok: true });
      },
    };
    const client = await clientFor(new Map([['echo', echo]]));
    const res = await client.execute(base);
    expect(seen?.arguments).toEqual({ a: 1 });
    expect(res.code).toBe(0);
    expect(seen?.action).toBe('run');
    expect(JSON.parse(new TextDecoder().decode(res.result))).toEqual({ ok: true });
    expect(res.status).toBe('ok');
    expect(lines.join('')).not.toContain(TOKEN);
  });

  it('never logs the token when it is smuggled into the action', async () => {
    lines.length = 0;
    const echo: Connector = { execute: () => Promise.resolve({}) };
    const client = await clientFor(new Map([['echo', echo]]));
    const res = await client.execute({ ...base, toolRef: `echo@1:${TOKEN}` });
    expect(res.code).toBe(0);
    expect(lines.join('')).not.toContain(TOKEN);
  });

  it('rejects ULIDs whose first char exceeds 7', async () => {
    const client = await clientFor(new Map());
    const res = await client.execute({ ...base, decisionId: 'Z'.repeat(26) });
    expect(res.code).toBe(Code.InvalidArgument);
  });

  it('Q4: rejects the all-zero system user id and a non-ULID userId; a normal ULID passes validation', async () => {
    const client = await clientFor(new Map());
    for (const userId of ['0'.repeat(26), 'not-a-ulid']) {
      const bad = await client.execute({ ...base, userId });
      expect(bad.code).toBe(Code.InvalidArgument);
      expect(bad.message).toBe('invalid%20execute%20request');
    }
    const ok = await client.execute(base);
    expect(ok.code).toBe(Code.FailedPrecondition);
  });

  it('rejects unknown tools with FailedPrecondition', async () => {
    const client = await clientFor(new Map());
    const res = await client.execute(base);
    expect(res.code).toBe(Code.FailedPrecondition);
    expect(res.message).toBe('no_connector');
  });

  it('passes method and byte-identical raw arguments', async () => {
    let seen: ConnectorInput | undefined;
    const echo: Connector = {
      execute: (input) => {
        seen = input;
        return Promise.resolve({});
      },
    };
    const client = await clientFor(new Map([['echo', echo]]));
    const raw = enc('{ "b":  2,\n "a":1 }');
    await client.execute({ ...base, arguments: raw, method: 'GET' });
    expect(seen?.method).toBe('GET');
    expect(Array.from(seen?.rawArguments ?? [])).toEqual(Array.from(raw));
    expect(seen?.arguments).toEqual({ a: 1, b: 2 });
  });

  it('passes byte-identical requestBody, empty when not sent', async () => {
    const seen: ConnectorInput[] = [];
    const echo: Connector = {
      execute: (input) => {
        seen.push(input);
        return Promise.resolve({});
      },
    };
    const client = await clientFor(new Map([['echo', echo]]));
    const body = enc('{ "jsonrpc":"2.0",\n "id": 1,  "method":"tools/list" }');
    await client.execute({ ...base, requestBody: body });
    await client.execute(base);
    expect(Array.from(seen[0]?.requestBody ?? [])).toEqual(Array.from(body));
    expect(seen[1]?.requestBody.length).toBe(0);
  });

  it.each(['mcp_introspect@1:list', 'mcp_github@1:call'])(
    'routes %s to the connector registered as mcp',
    async (toolRef) => {
      const seen: string[] = [];
      const mcp: Connector = {
        execute: (input) => {
          seen.push(input.toolRef);
          return Promise.resolve({});
        },
      };
      const client = await clientFor(new Map([[MCP_CONNECTOR_ID, mcp]]));
      const res = await client.execute({ ...base, toolRef });
      expect(res.code).toBe(0);
      expect(seen).toEqual([toolRef]);
    },
  );

  it('does not route non-mcp ids to the mcp connector and prefers an exact id', async () => {
    const mcp: Connector = { execute: () => Promise.resolve({ via: 'mcp' }) };
    const exact: Connector = { execute: () => Promise.resolve({ via: 'exact' }) };
    const client = await clientFor(new Map([[MCP_CONNECTOR_ID, mcp]]));
    expect((await client.execute(base)).code).toBe(Code.FailedPrecondition);
    expect((await client.execute({ ...base, toolRef: 'mcpx@1:run' })).code).toBe(
      Code.FailedPrecondition,
    );
    const both = await clientFor(
      new Map([
        [MCP_CONNECTOR_ID, mcp],
        ['mcp_introspect', exact],
      ]),
    );
    const res = await both.execute({ ...base, toolRef: 'mcp_introspect@1:list' });
    expect(JSON.parse(new TextDecoder().decode(res.result))).toEqual({ via: 'exact' });
  });

  it.each(['', 'PUT', 'get'])('rejects invalid method %j', async (method) => {
    const echo: Connector = { execute: () => Promise.resolve({}) };
    const client = await clientFor(new Map([['echo', echo]]));
    const res = await client.execute({ ...base, method });
    expect(res.code).toBe(Code.InvalidArgument);
  });

  it('rejects a missing token with InvalidArgument', async () => {
    const client = await clientFor(new Map());
    const res = await client.execute({ ...base, executionToken: '' });
    expect(res.code).toBe(Code.InvalidArgument);
  });
});

describe('egressFetch', () => {
  it('uses absolute-form via the proxy, sends the token and drops Authorization', async () => {
    let url: string | undefined;
    let headers: IncomingHttpHeaders = {};
    const http = createServer((req, res) => {
      url = req.url;
      headers = req.headers;
      res.end('hi');
    });
    const listening = await listenEphemeral(http);
    closeHttp = listening.close;
    const port = listening.port;
    const res = await egressFetch(`http://127.0.0.1:${port}`, TOKEN, 'http://example.test/x?y=1', {
      headers: {
        AUTHORIZATION: 'Bearer leak',
        'Proxy-AuthoriZation': 'Basic leak',
        'X-Other': 'v',
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe('hi');
    expect(url).toBe('http://example.test/x?y=1');
    expect(headers['x-execution-token']).toBe(TOKEN);
    expect(headers.authorization).toBeUndefined();
    expect(headers['proxy-authorization']).toBeUndefined();
    expect(headers.host).toBe('example.test');
    expect(headers['x-other']).toBe('v');
  });
});
