/**
 * The parts of a model request and where each one goes, so the request prefix stays the same from
 * call to call within a task and as long as possible across tasks. The system prompt and the stable
 * context (prompt-context.ts `stableContext`) go first; the history follows; the task's own context
 * (`volatileContext`) rides in the task's user message, after the history, and is built once per
 * task so it does not change between the task's calls.
 */
import type { ModelMessage, RunAgentStepInput } from '@magnet/runtime-contracts';
import type { RoutinesSnapshot } from './environment-block.js';
import { selfIdentityLine, stableContext, volatileContext } from './prompt-context.js';
import type { BlockInit } from './block-init.js';
import type { GenerateRequest } from './step.js';

/** Opens the task's own context inside its user message. */
export const TASK_CONTEXT_OPEN = '<task_context>';
/** Closes the task's own context; the user's text follows after a blank line. */
export const TASK_CONTEXT_CLOSE = '</task_context>';
/** Says what the block is; its blocks keep their own data framing. */
const TASK_CONTEXT_INTRO =
  "Context for this task, added by the platform. The user's message follows the closing tag.";
/** An opening or closing `<task_context>` tag, any case, with stray whitespace. */
const TASK_CONTEXT_TAG = /<\s*(\/?)\s*task_context\s*>/gi;
/** What ends the task context and starts the user's text. */
const TASK_CONTEXT_END = `\n${TASK_CONTEXT_CLOSE}\n\n`;

/**
 * The text of the task's user message: its own context, delimited, then the user's text.
 * @param volatile - the task's own context; empty = none.
 * @param userText - what the user wrote.
 * @returns the user text alone when there is no context.
 */
export function withTaskContext(volatile: string, userText: string): string {
  if (volatile === '') return userText;
  const body = volatile.replace(TASK_CONTEXT_TAG, '&lt;$1task_context&gt;');
  return `${TASK_CONTEXT_OPEN}\n${TASK_CONTEXT_INTRO}\n${body}${TASK_CONTEXT_END}${userText}`;
}

/**
 * The conversation a fresh step starts with: the thread's earlier turns as they are, then the
 * task's user message carrying the task's own context.
 * @param input - the step input.
 * @param routines - this agent's routines read at step start; set only with a routines tool.
 * @returns the messages.
 */
export function taskMessages(
  input: RunAgentStepInput,
  routines?: RoutinesSnapshot,
): ModelMessage[] {
  const turns = input.context.turns.map((t) => ({
    role: t.role === 'agent' ? ('assistant' as const) : ('user' as const),
    blocks: [{ type: 'text' as const, text: t.text }],
  }));
  const volatile = volatileContext(input.context, { ...input, routines });
  const text = withTaskContext(volatile, input.userText);
  return [...turns, { role: 'user', blocks: [{ type: 'text', text }] }];
}

function carriesTaskContext(m: ModelMessage): boolean {
  return (
    m.role === 'user' &&
    m.blocks.some((b) => b.type === 'text' && b.text.startsWith(TASK_CONTEXT_OPEN))
  );
}

/**
 * True when the step resumes messages stored before the task context moved into the task's user
 * message: none of its user messages carries a task context. Such a step gets the task context in
 * `context` instead, as before, so the agent still sees it; the stored messages stay as they are.
 */
function isLegacyResume(input: RunAgentStepInput): boolean {
  return input.resume !== undefined && !input.resume.messages.some(carriesTaskContext);
}

/**
 * The agent's profile, the first block of the gateway `context`: its identity line, then its
 * instructions, each only when not empty.
 * @param input - the step input.
 * @returns the profile text; empty when the agent has neither.
 */
export function profileBlock(input: RunAgentStepInput): string {
  return [selfIdentityLine(input.context), input.instructions].filter((s) => s !== '').join('\n\n');
}

/**
 * The gateway `context` text without the profile: the stable context; for a legacy resume (see `isLegacyResume`) the
 * task's own context first, then the stable context.
 * @param input - the step input.
 * @param routines - this agent's routines read at step start; set only with a routines tool.
 * @param toolRoundCap - the step's finite tool-round cap, when one is set; it adds the budget notice.
 * @returns the context string; empty when there is nothing to say.
 */
export function requestContext(
  input: RunAgentStepInput,
  routines?: RoutinesSnapshot,
  toolRoundCap?: number,
): string {
  const stable = stableContext(input.context, { ...input, toolRoundCap });
  if (!isLegacyResume(input)) return stable;
  const volatile = volatileContext(input.context, { ...input, routines });
  return [volatile, stable].filter((s) => s !== '').join('\n\n');
}

/** Character counts of the parts of a model request; characters, not tokens. */
export interface PromptSize {
  /** The shared base (`req.system`): platform text from the offered tools alone. */
  systemChars: number;
  stableContextChars: number;
  volatileContextChars: number;
  /** Tool names, descriptions and input schemas as sent. */
  toolChars: number;
  /** Message text, tool inputs and tool results, without the task context; images not counted. */
  historyChars: number;
  toolCount: number;
}

type Message = GenerateRequest['messages'][number];

function blockChars({ block }: BlockInit): number {
  if (block.case === 'text') return block.value.length;
  if (block.case === 'toolUse') return block.value.name.length + block.value.inputJson.length;
  // Carried reasoning is the provider's own state, not history text; it is not counted.
  if (block.case === 'reasoning') return 0;
  return block.value.content.length;
}

function messageTexts(m: Message): string[] {
  const texts = (m.blocks ?? []).flatMap((b) => (b.block.case === 'text' ? [b.block.value] : []));
  return [m.text, ...texts];
}

/** Characters of the newest task context in the messages; 0 when none carries one. */
function taskContextChars(messages: readonly Message[]): number {
  for (const text of messages.flatMap(messageTexts).reverse()) {
    if (!text.startsWith(TASK_CONTEXT_OPEN)) continue;
    const end = text.indexOf(TASK_CONTEXT_END);
    if (end !== -1) return end + TASK_CONTEXT_END.length;
  }
  return 0;
}

/**
 * Characters of the stable context, the agent's profile included (it is the head of `req.context`);
 * for a legacy resume `req.context` also holds the task's own context, which is left out.
 */
function stableChars(req: GenerateRequest, input?: RunAgentStepInput, cap?: number): number {
  if (input === undefined || !isLegacyResume(input)) return req.context.length;
  const stable = stableContext(input.context, { ...input, toolRoundCap: cap });
  return [profileBlock(input), stable].filter((s) => s !== '').join('\n\n').length;
}

/**
 * How big each part of a request is.
 * @param req - the request as sent to the gateway.
 * @param input - the step input; with a legacy resume, the task context in `context` is counted.
 * @param cap - the step's finite tool-round cap, as given to `requestContext`.
 * @returns the character counts and the tool count.
 */
export function promptSizeOf(
  req: GenerateRequest,
  input?: RunAgentStepInput,
  cap?: number,
): PromptSize {
  const stableContextChars = stableChars(req, input, cap);
  const historyContextChars = taskContextChars(req.messages);
  const volatileContextChars = historyContextChars + req.context.length - stableContextChars;
  const messageChars = req.messages.reduce(
    (n, m) => n + m.text.length + (m.blocks ?? []).reduce((k, b) => k + blockChars(b), 0),
    0,
  );
  const toolChars = req.tools.reduce(
    (n, t) => n + t.name.length + t.description.length + t.inputSchemaJson.length,
    0,
  );
  return {
    systemChars: req.system.length,
    stableContextChars,
    volatileContextChars,
    toolChars,
    historyChars: messageChars - historyContextChars,
    toolCount: req.tools.length,
  };
}
