/*
 * #946 step 6 without a Temporal server: a real SDK `Client` signal (a fake gRPC service captures the
 * request) feeds the payloads into the worker's own `WorkflowCodecRunner`, the object that decodes a
 * workflow activation. So the SDK 1.25.0 (pinned, context API @experimental) is asked, on the two paths
 * Magnet uses, whether it hands the workflow id to the codec. A bump that stops doing it fails here.
 * Not covered here: a live server and the Core (Rust) handling of replayed history.
 */
import { randomBytes } from 'node:crypto';
import { Client } from '@temporalio/client';
import { WorkflowCodecRunner } from '@temporalio/worker/internal';
import { AAD_METADATA, AAD_WORKFLOW_V1, AesGcmPayloadCodec } from '@magnet/service-kit/temporal';
import { describe, expect, it } from 'vitest';

const NAMESPACE = 'magnet';
const SECRET = 'approve the wire transfer';
const key = `k1:${randomBytes(32).toString('base64')}`;
const codec = new AesGcmPayloadCodec(key);

/** The metadata and data of a payload, as the SDK puts it on the wire. */
interface WirePayload {
  metadata?: Record<string, Uint8Array> | null;
  data?: Uint8Array | null;
}
/** The part of a request that carries the encoded arguments. */
interface WireRequest {
  input?: { payloads?: WirePayload[] | null } | null;
}
type SignalRequest = WireRequest;

/** A client whose gRPC service records the signal request instead of sending it. */
function recordingClient(): { client: Client; sent: SignalRequest[] } {
  const sent: SignalRequest[] = [];
  const workflowService = {
    signalWorkflowExecution: (req: SignalRequest) => {
      sent.push(req);
      return Promise.resolve({});
    },
  };
  /* The SDK only needs a ConnectionLike; the fake implements the one call this test makes. */
  const connection = {
    workflowService,
    callContextStorage: { run: (_ctx: unknown, fn: () => unknown) => fn() },
    withDeadline: (_d: unknown, fn: () => unknown) => fn(),
    withAbortSignal: (_s: unknown, fn: () => unknown) => fn(),
    withMetadata: (_m: unknown, fn: () => unknown) => fn(),
    plugins: [],
  };
  const client = new Client({
    connection: connection as never,
    namespace: NAMESPACE,
    dataConverter: { payloadCodecs: [codec] },
  });
  return { client, sent };
}

/** A workflow activation that delivers one signal carrying `input`, as Core hands it to the worker. */
function signalActivation(input: WirePayload[]) {
  return {
    runId: 'run',
    jobs: [{ signalWorkflow: { signalName: 'approvalResolved', input } }],
  };
}

/** What the worker's codec runner decodes for a workflow with this id. */
async function decodeAsWorkflow(workflowId: string, input: WirePayload[]) {
  const runner = new WorkflowCodecRunner([codec], {
    type: 'workflow',
    namespace: NAMESPACE,
    workflowId,
  });
  const out = (await runner.decodeActivation(signalActivation(input) as never)) as {
    jobs?: { signalWorkflow?: { input?: WirePayload[] } }[];
  };
  const decoded = out.jobs?.[0]?.signalWorkflow?.input ?? [];
  return decoded.map((p) => Buffer.from(p.data ?? []).toString());
}

describe('workflow-bound payloads through the SDK (#946 step 6)', () => {
  it('a client signal is sealed for its workflow and the worker decodes it for that workflow', async () => {
    const { client, sent } = recordingClient();
    await client.workflow.getHandle('task-T1').signal('approvalResolved', { approvalId: SECRET });
    const input = sent[0]?.input?.payloads ?? [];
    expect(input).toHaveLength(1);
    const meta = input[0]?.metadata ?? {};
    expect(Buffer.from(meta['encoding'] ?? []).toString()).toBe('binary/encrypted');
    // The SDK passed the workflow id to the codec on encode: the payload carries the marker.
    expect(Buffer.from(meta[AAD_METADATA] ?? []).toString()).toBe(AAD_WORKFLOW_V1);
    expect(JSON.stringify(input)).not.toContain(SECRET);
    const [json] = await decodeAsWorkflow('task-T1', input);
    expect(JSON.parse(json ?? '')).toEqual({ approvalId: SECRET });
  });

  it('the worker refuses the same ciphertext replayed as a signal to another workflow', async () => {
    const { client, sent } = recordingClient();
    await client.workflow.getHandle('task-T1').signal('approvalResolved', { approvalId: SECRET });
    const input = sent[0]?.input?.payloads ?? [];
    await expect(decodeAsWorkflow('task-T2', input)).rejects.toThrow();
  });

  it('a client start is sealed for its workflow too', async () => {
    const { client } = recordingClient();
    const started: WireRequest[] = [];
    const service = (client.workflow as unknown as { workflowService: Record<string, unknown> })
      .workflowService;
    service['startWorkflowExecution'] = (req: (typeof started)[number]) => {
      started.push(req);
      return Promise.resolve({ runId: 'r' });
    };
    await client.workflow.start('taskWorkflow', {
      taskQueue: 'q',
      workflowId: 'task-T3',
      args: [{ userText: SECRET }],
    });
    const payloads = started[0]?.input?.payloads ?? [];
    const meta = payloads[0]?.metadata ?? {};
    expect(Buffer.from(meta[AAD_METADATA] ?? []).toString()).toBe(AAD_WORKFLOW_V1);
    await expect(decodeAsWorkflow('task-T4', payloads)).rejects.toThrow();
    const [json] = await decodeAsWorkflow('task-T3', payloads);
    expect(JSON.parse(json ?? '')).toEqual({ userText: SECRET });
  });
});
