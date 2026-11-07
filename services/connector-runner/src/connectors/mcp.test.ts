import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { egressFetch } from '../egress-client.js';
import type { ConnectorInput } from '../executor.js';
import { createMcpConnector, MCP_PROTOCOL_VERSION } from './mcp.js';

const TOKEN = 'tok-mcp';
const DEST = 'https://mcp.example.test/mcp/';
const ID = '01HZX3J8K9M2N4P6Q8R0S2T4V6';
const CALL_BODY = `{"id":"${ID}","jsonrpc":"2.0","method":"tools/call","params":{"arguments":{"q":"é"},"name":"search"}}`;
const LIST_BODY = `{"id":"${ID}","jsonrpc":"2.0","method":"tools/list"}`;
const JSON_TYPE = { 'content-type': 'application/json' };
const SSE_TYPE = { 'content-type': 'text/event-stream' };
const CLOSED_PORT = 1;

const closers: (() => Promise<void>)[] = [];
let seen: { url?: string; method?: string; headers: IncomingHttpHeaders; body: Buffer };

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function stub(
  status: number,
  headers: Record<string, string>,
  body: string,
): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen = {
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      res.writeHead(status, headers);
      res.end(body);
    });
  });
  const listening = await listenEphemeral(server);
  closers.push(listening.close);
  return listening.url;
}

function inputVia(proxy: string, body = CALL_BODY): ConnectorInput {
  return {
    toolRef: 'mcp_github@1:search',
    action: 'search',
    arguments: {},
    rawArguments: new Uint8Array(),
    requestBody: new TextEncoder().encode(body),
    method: 'POST',
    destination: DEST,
    credentialHandle: 'cred-1',
    executionToken: TOKEN,
    egressFetch: (url, init) => egressFetch(proxy, TOKEN, url, init),
  };
}

function rpc(result: unknown, id: unknown = ID): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

const TEXT_RESULT = { content: [{ type: 'text', text: 'hello' }] };

async function run(
  status: number,
  headers: Record<string, string>,
  body: string,
  req?: string,
): Promise<unknown> {
  const proxy = await stub(status, headers, body);
  return createMcpConnector().execute(inputVia(proxy, req));
}

describe('mcp connector', () => {
  it('POSTs the signed body byte-identical with the MCP headers', async () => {
    const out = await run(200, JSON_TYPE, rpc(TEXT_RESULT));
    expect(out).toEqual({ isError: false, text: 'hello', droppedParts: 0 });
    expect(seen.url).toBe(DEST);
    expect(seen.method).toBe('POST');
    expect(seen.body.equals(Buffer.from(inputVia('').requestBody))).toBe(true);
    expect(seen.headers['content-type']).toBe('application/json');
    expect(seen.headers.accept).toBe('application/json, text/event-stream');
    expect(seen.headers['mcp-protocol-version']).toBe(MCP_PROTOCOL_VERSION);
    expect(seen.headers['x-execution-token']).toBe(TOKEN);
  });

  it('takes the matching response from an SSE stream, skipping notifications', async () => {
    const sse = [
      'event: message',
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
      '',
      `data: ${rpc(TEXT_RESULT)}`,
      '',
    ].join('\n');
    expect(await run(200, SSE_TYPE, sse)).toEqual({
      isError: false,
      text: 'hello',
      droppedParts: 0,
    });
  });

  it('ignores a response with a mismatched id', async () => {
    const sse = `data: ${rpc({ content: [{ type: 'text', text: 'other' }] }, 'X')}\n\ndata: ${rpc(TEXT_RESULT)}\n\n`;
    expect(await run(200, SSE_TYPE, sse)).toEqual({
      isError: false,
      text: 'hello',
      droppedParts: 0,
    });
    expect(await run(200, JSON_TYPE, rpc(TEXT_RESULT, 'X'))).toEqual({
      error: 'mcp_response_missing',
    });
  });

  it('refuses a server-to-client request instead of answering it', async () => {
    const sampling = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'sampling/createMessage' });
    const sse = `data: ${sampling}\n\ndata: ${rpc(TEXT_RESULT)}\n\n`;
    expect(await run(200, SSE_TYPE, sse)).toEqual({ error: 'mcp_server_request_refused' });
  });

  it('maps upstream 401 to connection_needs_attention', async () => {
    expect(await run(401, JSON_TYPE, '{}')).toEqual({ error: 'connection_needs_attention' });
  });

  it('maps an egress 403 reason to egress_<reason>; a server 403 is upstream_403', async () => {
    const denied = await run(403, JSON_TYPE, '{"reason":"host_not_allowed"}');
    expect(denied).toEqual({ error: 'egress_host_not_allowed' });
    expect(await run(403, {}, 'forbidden')).toEqual({ error: 'upstream_403' });
  });

  it('maps a session-required 400/404 to mcp_protocol_unsupported', async () => {
    const noSession = '{"jsonrpc":"2.0","error":{"code":-32000,"message":"No valid session ID"}}';
    expect(await run(400, JSON_TYPE, noSession)).toEqual({ error: 'mcp_protocol_unsupported' });
    expect(await run(404, JSON_TYPE, '{}')).toEqual({ error: 'mcp_protocol_unsupported' });
  });

  it('maps tools/call content: text joined, non-text dropped, structuredContent kept', async () => {
    const result = {
      isError: true,
      content: [
        { type: 'text', text: 'a' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'text', text: 'b' },
      ],
      structuredContent: { n: 1 },
    };
    expect(await run(200, JSON_TYPE, rpc(result))).toEqual({
      isError: true,
      text: 'a\nb',
      droppedParts: 1,
      structuredContent: { n: 1 },
    });
  });

  it('maps tools/list to {tools:[{name,description,inputSchema,annotations}], nextCursor}', async () => {
    const tool = {
      name: 't',
      description: 'd',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true },
    };
    const result = { tools: [{ ...tool, title: 'x' }], nextCursor: 'c2' };
    const out = await run(200, JSON_TYPE, rpc(result), LIST_BODY);
    expect(JSON.parse(JSON.stringify(out))).toEqual({ tools: [tool], nextCursor: 'c2' });
    const last = await run(200, JSON_TYPE, rpc({ tools: [] }), LIST_BODY);
    expect(last).toEqual({ tools: [] });
  });

  it('returns a JSON-RPC error for the request as mcp_rpc_error', async () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: ID,
      error: { code: -32602, message: 'bad' },
    });
    expect(await run(200, JSON_TYPE, body)).toEqual({
      error: 'mcp_rpc_error',
      code: -32602,
      message: 'bad',
    });
  });

  it('rejects a body that is not a tools/call or tools/list request without sending it', async () => {
    const connector = createMcpConnector();
    const bad = connector.execute(
      inputVia(`http://127.0.0.1:${String(CLOSED_PORT)}`, '{"id":1,"method":"initialize"}'),
    );
    const err = await bad.catch((e: unknown) => ConnectError.from(e));
    expect((err as ConnectError).code).toBe(Code.InvalidArgument);
  });

  it('maps a refused proxy connection to Unavailable', async () => {
    const connector = createMcpConnector();
    const err = await connector
      .execute(inputVia(`http://127.0.0.1:${String(CLOSED_PORT)}`))
      .catch((e: unknown) => ConnectError.from(e));
    expect((err as ConnectError).rawMessage).toBe('egress_unavailable');
  });
});
