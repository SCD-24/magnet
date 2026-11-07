/**
 * A registered remote MCP server reached the only way the platform allows: Policy Guard builds and
 * signs the JSON-RPC body, the Connector Runner posts it unchanged through the Egress Proxy, and the
 * proxy, not the runner, injects the user's credential. Real Guard and proxy binaries, the real
 * runner, real mTLS and a real database (see mcp-e2e-harness.ts). In this file: the MCP server, a
 * stateless Streamable HTTP fake that keeps every request it receives, and the Guard's ToolRisk
 * (the server's two tools, bound to it) and IntentJudge (always allow) fakes. With DATABASE_URL set
 * every dependency is required: a missing binary or tool fails this file, it never skips. Without
 * DATABASE_URL the suites skip like every other `*.db.test.ts`. The credential is a random
 * throwaway value and is never printed.
 */
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import {
  ActionKind,
  IntentJudge,
  JudgeVerdict,
  Outcome,
  RiskClass,
  ToolRisk,
} from '@magnet/guard-proto';
import type { ActionOutcome, ExecuteRequest } from '@magnet/guard-proto';
import { listenEphemeral } from '@magnet/service-kit/testing';
import type { EphemeralServer } from '@magnet/service-kit/testing';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CREDENTIAL_HANDLE,
  DEF_VERSION,
  MCP_TOOL_ID,
  guardAs,
  runnerAs,
  startWorld,
  stopWorld,
} from './mcp-e2e-harness.js';
import type { World } from './mcp-e2e-harness.js';

const WORLD_TIMEOUT_MS = 600_000;
const CASE_TIMEOUT_MS = 30_000;
const MCP_PATH = '/mcp';
const NEXT_CURSOR = 'page-2';
const ZERO_ULID = '00000000000000000000000000';
const TOOL_REGISTRY = 'tool-mcp-registry';
const INTROSPECT_REF = 'mcp_introspect@1:list';
const MCP_TOOLS = [
  { name: 'echo', description: 'Echoes its arguments.', inputSchema: { type: 'object' } },
  { name: 'write', description: 'Writes a note.', inputSchema: { type: 'object' } },
];
/** Risk class of each tool, by its name on the server. */
const RISKS: Record<string, RiskClass> = {
  echo: RiskClass.READ,
  write: RiskClass.WRITE_REVERSIBLE,
};

const hasDb = Boolean(process.env['DATABASE_URL']);

/** One request the fake MCP server received. */
interface SeenRequest {
  headers: IncomingHttpHeaders;
  body: string;
}

interface Rpc {
  id?: unknown;
  method?: unknown;
  params?: { cursor?: unknown; arguments?: unknown };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function mcpResult(rpc: Rpc): unknown {
  if (rpc.method === 'tools/list') {
    if (rpc.params?.cursor === NEXT_CURSOR) return { tools: [MCP_TOOLS[1]] };
    return { tools: [MCP_TOOLS[0]], nextCursor: NEXT_CURSOR };
  }
  const text = `echo ${JSON.stringify(rpc.params?.arguments ?? null)}`;
  return { content: [{ type: 'text', text }] };
}

/** A stateless Streamable HTTP MCP server: one JSON response per POST, no session. */
async function startFakeMcp(seen: SeenRequest[]): Promise<EphemeralServer> {
  const http = createServer((req, res) => {
    void readBody(req).then((body) => {
      seen.push({ headers: req.headers, body });
      const rpc = JSON.parse(body) as Rpc;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: mcpResult(rpc) }));
    });
  });
  return listenEphemeral(http);
}

/** What the tool registry reports for one tool of the server at `url`. */
function toolInfo(url: string, toolRef: string) {
  const action = toolRef.split(':')[1] ?? '';
  const riskClass = RISKS[action];
  if (riskClass === undefined) throw new ConnectError('unknown tool', Code.NotFound);
  const fixed = { toolId: MCP_TOOL_ID, version: '1', action, riskClass, mcpTool: action };
  const bound = { fixedDestination: url, credentialHandle: CREDENTIAL_HANDLE };
  return { ...fixed, ...bound, allowedDomains: ['127.0.0.1'] };
}

function registryFakes(url: string) {
  return (router: ConnectRouter): void => {
    router.service(ToolRisk, {
      getToolRisk: (req) => toolInfo(url, req.toolRef),
      getToolRisks: (req) => ({
        results: req.toolRefs.map((toolRef) => ({
          toolRef,
          result: { case: 'info' as const, value: toolInfo(url, toolRef) },
        })),
      }),
    });
    router.service(IntentJudge, { judge: () => ({ verdict: JudgeVerdict.ALLOW, reason: 'e2e' }) });
  };
}

const seen: SeenRequest[] = [];
let mcp: EphemeralServer | undefined;
let world: World | undefined;

function theWorld(): World {
  if (world === undefined) throw new Error('the MCP e2e world did not start');
  return world;
}

function endpoint(): string {
  return `${mcp?.url ?? ''}${MCP_PATH}`;
}

beforeAll(async () => {
  if (!hasDb) return;
  mcp = await startFakeMcp(seen);
  world = await startWorld({
    port: mcp.port,
    endpoint: endpoint(),
    fakes: registryFakes(endpoint()),
  });
}, WORLD_TIMEOUT_MS);

afterAll(async () => {
  if (!hasDb) return;
  await stopWorld(world);
  await mcp?.close();
}, CASE_TIMEOUT_MS);

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

function last<T>(items: T[]): T {
  const item = items.at(-1);
  if (item === undefined) throw new Error('nothing was recorded');
  return item;
}

/** A new running task of the seeded agent, in a run. */
async function newTask(w: World): Promise<string> {
  const taskId = ulid();
  await withUserContext(w.pool, w.userId, (client) =>
    client.query(
      `INSERT INTO runtime.task
         (id, owner_agent_id, user_id, mode, delegation_depth, status, run_id, definition_version)
       VALUES ($1, $2, $3, 'normal', 0, 'running', $4, $5)`,
      [taskId, w.agentId, w.userId, ulid(), DEF_VERSION],
    ),
  );
  return taskId;
}

async function taskTaint(w: World, taskId: string): Promise<string[]> {
  const rows = await withUserContext(w.pool, w.userId, (client) =>
    client.query<{ inherited_taint: string[] }>(
      'SELECT inherited_taint FROM runtime.task WHERE id = $1',
      [taskId],
    ),
  );
  return rows.rows[0]?.inherited_taint ?? [];
}

/** Every field of a runner-bound request as text, to search for the credential. */
function visible(req: ExecuteRequest): string {
  const { arguments: args, requestBody, ...rest } = req;
  return JSON.stringify({ ...rest, args: text(args), body: text(requestBody) });
}

/** The credential appears in none of `outputs`, nor anywhere the Guard or the proxy logged. */
function expectNoCredential(w: World, ...outputs: string[]): void {
  const logs = JSON.stringify([w.guard.logs(), w.proxy.logs()]);
  for (const out of [...outputs, logs]) expect(out.includes(w.secret)).toBe(false);
}

function propose(taskId: string, tool: string, args: string): Promise<ActionOutcome> {
  const w = theWorld();
  return guardAs(w, `agent/${w.agentId}`).proposeAction({
    ...{ requestId: ulid(), taskId, agentId: w.agentId, definitionVersion: String(DEF_VERSION) },
    ...{ kind: ActionKind.TOOL_CALL, toolRef: `${MCP_TOOL_ID}@1:${tool}` },
    ...{ arguments: bytes(args), destination: endpoint(), credentialHandle: CREDENTIAL_HANDLE },
  });
}

function introspect(workload: string, url = endpoint(), cursor = '') {
  const w = theWorld();
  const req = { userId: w.userId, url, credentialHandle: CREDENTIAL_HANDLE, cursor };
  return guardAs(w, workload).introspectMcpServer(req);
}

function refused(code: Code, message: string) {
  return { code, rawMessage: expect.stringContaining(message) as unknown };
}

describe.skipIf(!hasDb)('MCP tools/call: Guard -> Connector Runner -> Egress Proxy', () => {
  it(
    'posts the exact Guard-built body and only the proxy adds the credential',
    async () => {
      const w = theWorld();
      const out = await propose(await newTask(w), 'echo', '{"message":"hi","n":1}');
      expect(out.outcome, out.reason).toBe(Outcome.ALLOW);
      const envelope = `{"id":"${out.decisionId}","jsonrpc":"2.0","method":"tools/call","params":{"arguments":{"message":"hi","n":1},"name":"echo"}}`;
      const sent = last(w.relay.seen);
      const wire = [sent.method, sent.destination, text(sent.requestBody)];
      expect(wire).toEqual(['POST', endpoint(), envelope]);
      const received = last(seen);
      expect(received.body).toBe(envelope);
      expect(received.headers['authorization']).toBe(w.secret);
      expect(received.headers['x-execution-token']).toBeUndefined();
      const result = text(out.result);
      expect(JSON.parse(result)).toEqual({
        isError: false,
        text: 'echo {"message":"hi","n":1}',
        droppedParts: 0,
      });
      expectNoCredential(w, visible(sent), result);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'taints the task with the MCP result, so a later write in it asks',
    async () => {
      const w = theWorld();
      const taskId = await newTask(w);
      const read = await propose(taskId, 'echo', '{"q":"x"}');
      expect(read.outcome, read.reason).toBe(Outcome.ALLOW);
      expect(await taskTaint(w, taskId)).toContain('web');
      const before = seen.length;
      const write = await propose(taskId, 'write', '{"note":"n"}');
      expect([write.outcome, write.reason]).toEqual([Outcome.ASK, 'tainted_connector_input']);
      expect(seen).toHaveLength(before);
    },
    CASE_TIMEOUT_MS,
  );
});

describe.skipIf(!hasDb)('a body other than the one the Guard signed', () => {
  it(
    'is refused by the egress proxy with body_mismatch, while the signed body passes',
    async () => {
      const w = theWorld();
      w.relay.hold = true;
      await introspect(TOOL_REGISTRY).finally(() => (w.relay.hold = false));
      const signed = last(w.relay.seen);
      const before = seen.length;
      const other = '{"id":"x","jsonrpc":"2.0","method":"tools/list","params":{"cursor":"x"}}';
      const runner = runnerAs(w, 'policy-guard');
      const tampered = await runner.execute({ ...signed, requestBody: bytes(other) });
      expect(JSON.parse(text(tampered.result))).toEqual({ error: 'egress_body_mismatch' });
      expect(seen).toHaveLength(before);
      const original = await runner.execute(signed);
      expect(JSON.parse(text(original.result))).toMatchObject({ tools: [{ name: 'echo' }] });
      expect(last(seen).body).toBe(text(signed.requestBody));
    },
    CASE_TIMEOUT_MS,
  );
});

describe.skipIf(!hasDb)('MCP introspection only through the Guard', () => {
  it(
    'lists every page for the tool registry, with the proxy adding the credential',
    async () => {
      const w = theWorld();
      const first = await introspect(TOOL_REGISTRY);
      expect(JSON.parse(first.toolsJson)).toEqual([MCP_TOOLS[0]]);
      expect(first.nextCursor).toBe(`2:${NEXT_CURSOR}`);
      const listed = last(seen);
      expect(listed.body).toBe(text(last(w.relay.seen).requestBody));
      expect(JSON.parse(listed.body)).toMatchObject({ jsonrpc: '2.0', method: 'tools/list' });
      const second = await introspect(TOOL_REGISTRY, endpoint(), first.nextCursor);
      expect(JSON.parse(second.toolsJson)).toEqual([MCP_TOOLS[1]]);
      expect(second.nextCursor).toBe('');
      expect((JSON.parse(last(seen).body) as Rpc).params).toEqual({ cursor: NEXT_CURSOR });
      expect(last(seen).headers['authorization']).toBe(w.secret);
      expectNoCredential(w, first.toolsJson, second.toolsJson, visible(last(w.relay.seen)));
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'refuses every other workload with caller_not_allowed',
    async () => {
      const w = theWorld();
      const before = [seen.length, w.relay.seen.length];
      for (const workload of ['platform-api', `agent/${w.agentId}`]) {
        const denied = introspect(workload);
        await expect(denied).rejects.toBeInstanceOf(ConnectError);
        await expect(denied).rejects.toMatchObject(
          refused(Code.PermissionDenied, 'caller_not_allowed'),
        );
      }
      expect([seen.length, w.relay.seen.length]).toEqual(before);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'the runner refuses an introspection without a Guard-signed token, and any caller but the Guard',
    async () => {
      const w = theWorld();
      const before = seen.length;
      const body = '{"id":"forged","jsonrpc":"2.0","method":"tools/list"}';
      const req = {
        ...{ decisionId: ulid(), requestId: ulid(), taskId: ZERO_ULID, agentId: ZERO_ULID },
        ...{ userId: w.userId, toolRef: INTROSPECT_REF, destination: endpoint(), method: 'POST' },
        ...{ credentialHandle: CREDENTIAL_HANDLE, requestBody: bytes(body) },
        executionToken: 'not-a-guard-token',
      };
      const forged = await runnerAs(w, 'policy-guard').execute(req);
      expect(JSON.parse(text(forged.result))).toEqual({ error: 'egress_token_invalid' });
      const direct = runnerAs(w, TOOL_REGISTRY).execute(req);
      await expect(direct).rejects.toMatchObject(
        refused(Code.PermissionDenied, 'caller_not_allowed'),
      );
      expect(seen).toHaveLength(before);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'maps a private destination off the allowlist to mcp_server_private',
    async () => {
      const url = `http://127.0.0.1:${String(theWorld().privatePort)}${MCP_PATH}`;
      const before = seen.length;
      const denied = introspect(TOOL_REGISTRY, url);
      await expect(denied).rejects.toMatchObject(
        refused(Code.FailedPrecondition, 'mcp_server_private'),
      );
      await expect(denied).rejects.toMatchObject(
        refused(Code.FailedPrecondition, 'destination_private'),
      );
      expect(seen).toHaveLength(before);
    },
    CASE_TIMEOUT_MS,
  );
});
