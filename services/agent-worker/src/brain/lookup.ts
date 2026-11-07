import { create } from '@bufbuild/protobuf';
import { AfterErrorRequestSchema } from '@magnet/guard-proto';
import { callShapeOf } from '@magnet/runtime-contracts';
import type { AgentTool } from '@magnet/runtime-contracts';
import { errorClassOf as toolOutcomeClassOf } from '../activities/tool-outcome.js';
import type { BrainClient } from './client.js';
import type { Call, ToolContext, ToolResultBlock } from '../activities/tools.js';

/** Deadline of one after-error lookup, in milliseconds. */
export const AFTER_ERROR_DEADLINE_MS = 300;
/** Guard's cap on a result it parses for an error class (record.rs MAX_RESULT_PARSE_BYTES). */
const MAX_RESULT_PARSE_BYTES = 65_536;
/** Guard's cap on a kept `error` token (record.rs MAX_ERROR_TOKEN_LEN). */
const MAX_ERROR_TOKEN_LENGTH = 32;
/** Lowest status the Guard counts as a failure. */
const MIN_FAILED_STATUS = 400;
/** Status classes of `http_error_class` (crates/call-shape/src/lib.rs). */
const HTTP_CLASS_SIZE = 100;
const HTTP_FIRST_CLASS = 2;
const HTTP_LAST_CLASS = 5;
const MAX_STATUS = 65_535;
const ERROR_TOKEN = /^[A-Za-z0-9_\-.:]+$/;

/**
 * Results that are not tool failures worth a lookup: the Guard's ASK/BLOCK/approval texts
 * (worker-outcome.ts), the view error blocks (untrusted-output.ts) and the PDF error results
 * (pdf-text.ts). The tool-unavailable text is checked by the caller (it lives in tools.ts).
 */
const EXCLUDED_RESULT =
  /^(action not permitted \(|approval not granted in time|approval unavailable|attachment_refused:|image_too_large:|not_text:|pdf_[a-z]+:|<untrusted_tool_output )/;

function httpClass(status: number): string {
  const hundreds = Math.floor(status / HTTP_CLASS_SIZE);
  const known = hundreds >= HTTP_FIRST_CLASS && hundreds <= HTTP_LAST_CLASS;
  return known ? `http:${String(hundreds)}xx` : 'http:other';
}

/** The Guard's class of a result body (record.rs result_error_class); undefined where it says `ok`. */
function guardClassOf(content: string): string | undefined {
  if (content.length > MAX_RESULT_PARSE_BYTES) return undefined;
  let top: unknown;
  try {
    top = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (typeof top !== 'object' || top === null || Array.isArray(top)) return undefined;
  const { status, error } = top as { status?: unknown; error?: unknown };
  const failed = Number.isInteger(status) && (status as number) >= MIN_FAILED_STATUS;
  if (failed && (status as number) <= MAX_STATUS) return httpClass(status as number);
  if (typeof error !== 'string' || error === '') return undefined;
  const token = error.length <= MAX_ERROR_TOKEN_LENGTH && ERROR_TOKEN.test(error);
  return token ? `error:${error}` : 'error';
}

/**
 * Error class of a failed result: the Guard's class for a result body it classes (top-level
 * numeric `status` >= 400, or `error` string), else the worker's tool-outcome class.
 */
export function errorClassOf(settled: ToolResultBlock): string {
  if (!settled.isError) return 'ok';
  return guardClassOf(settled.content) ?? toolOutcomeClassOf(settled);
}

function afterErrorRequest(ctx: ToolContext, tool: AgentTool, call: Call, result: ToolResultBlock) {
  return create(AfterErrorRequestSchema, {
    ...{ userId: ctx.userId, agentId: ctx.agentId, taskId: ctx.taskId },
    threadId: ctx.threadId ?? '',
    toolRef: tool.toolRef,
    callShape: callShapeOf(tool.toolRef, tool.action, call.input),
    errorClass: errorClassOf(result),
    taskTaint: ctx.taint ?? [],
    askLifted: false,
    alreadyServedIds: [...(ctx.servedIds ?? [])],
  });
}

/**
 * The answer of one Brain call, or a rejection once the deadline passes (the call is aborted).
 * @param deadlineMs - the deadline in milliseconds.
 * @param send - makes the call with the abort signal.
 * @returns the answer.
 */
export async function answerWithin<T>(
  deadlineMs: number,
  send: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error('deadline'));
    }, deadlineMs);
  });
  try {
    return await Promise.race([send(abort.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Block text for a failed result; records the served ids on the context. */
async function fetchBlockText(
  ctx: ToolContext,
  client: BrainClient,
  tool: AgentTool,
  call: Call,
  result: ToolResultBlock,
): Promise<string> {
  const request = afterErrorRequest(ctx, tool, call, result);
  const res = await answerWithin(AFTER_ERROR_DEADLINE_MS, (signal) =>
    client.afterError(request, { signal }),
  );
  ctx.servedIds = [...(ctx.servedIds ?? []), ...res.servedIds];
  return res.blockText;
}

/**
 * Append the Brain's after-error block text to a failed tool result. Fail-open: a missing client,
 * an excluded result, a timeout or any error returns the result unchanged (the failure is logged
 * as brain.after_error_failed).
 * @param ctx - step context; supplies the client, ids, taint, served ids and logger.
 * @param call - the call as the model made it.
 * @param result - the settled result of the call.
 * @returns the result, with block text appended to its content when the Brain answered one.
 */
export async function withAfterError(
  ctx: ToolContext,
  call: Call,
  result: ToolResultBlock,
): Promise<ToolResultBlock> {
  const tool = ctx.tools.find((t) => t.modelName === call.modelName);
  const skip = !result.isError || EXCLUDED_RESULT.test(result.content);
  const client = ctx.brainClient;
  if (client === undefined || tool === undefined || skip) return result;
  try {
    const text = await fetchBlockText(ctx, client, tool, call, result);
    return text === '' ? result : { ...result, content: `${result.content}\n\n${text}` };
  } catch (err) {
    const { taskId, agentId } = ctx;
    const error = err instanceof Error ? err.name : 'unknown';
    ctx.logger?.warn({ taskId, agentId, toolRef: tool.toolRef, error }, 'brain.after_error_failed');
    return result;
  }
}
