import type { ModelMessage, RunAgentStepInput } from '@magnet/runtime-contracts';
import type { RoutinesSnapshot } from './environment-block.js';
import { selfIdentityLine, stableContext, volatileContext } from './prompt-context.js';
import type { BlockInit } from './block-init.js';
import type { GenerateRequest } from './step.js';

export const TASK_CONTEXT_OPEN = '<task_context>';
export const TASK_CONTEXT_CLOSE = '</task_context>';
const TASK_CONTEXT_INTRO =
  "Context for this task, added by the platform. The user's message follows the closing tag.";
const TASK_CONTEXT_TAG = /<\s*(\/?)\s*task_context\s*>/gi;
const TASK_CONTEXT_END = `\n${TASK_CONTEXT_CLOSE}\n\n`;

export function withTaskContext(volatile: string, userText: string): string {
  if (volatile === '') return userText;
  const body = volatile.replace(TASK_CONTEXT_TAG, '&lt;$1task_context&gt;');
  return `${TASK_CONTEXT_OPEN}\n${TASK_CONTEXT_INTRO}\n${body}${TASK_CONTEXT_END}${userText}`;
}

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

export function isLegacyResume(input: RunAgentStepInput): boolean {
  return input.resume !== undefined && !input.resume.messages.some(carriesTaskContext);
}

export function profileBlock(input: RunAgentStepInput): string {
  return [selfIdentityLine(input.context), input.instructions].filter((s) => s !== '').join('\n\n');
}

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

export interface PromptSize {
  systemChars: number;
  stableContextChars: number;
  volatileContextChars: number;
  toolChars: number;
  historyChars: number;
  toolCount: number;
}

type Message = GenerateRequest['messages'][number];

function blockChars({ block }: BlockInit): number {
  if (block.case === 'text') return block.value.length;
  if (block.case === 'toolUse') return block.value.name.length + block.value.inputJson.length;
  if (block.case === 'reasoning') return 0;
  return block.value.content.length;
}

function messageTexts(m: Message): string[] {
  const texts = (m.blocks ?? []).flatMap((b) => (b.block.case === 'text' ? [b.block.value] : []));
  return [m.text, ...texts];
}

function taskContextChars(messages: readonly Message[]): number {
  for (const text of messages.flatMap(messageTexts).reverse()) {
    if (!text.startsWith(TASK_CONTEXT_OPEN)) continue;
    const end = text.indexOf(TASK_CONTEXT_END);
    if (end !== -1) return end + TASK_CONTEXT_END.length;
  }
  return 0;
}

function stableChars(req: GenerateRequest, input?: RunAgentStepInput, cap?: number): number {
  if (input === undefined || !isLegacyResume(input)) return req.context.length;
  const stable = stableContext(input.context, { ...input, toolRoundCap: cap });
  return [profileBlock(input), stable].filter((s) => s !== '').join('\n\n').length;
}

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
