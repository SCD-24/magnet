import type { AgentTool, ModelBlock, RunAgentStepInput } from '@magnet/runtime-contracts';
import { isComputerTool, isFilesTool } from '../computer/client.js';
import { isWorkerExecutedTool } from './worker-tools.js';
import { storedTaint } from './taint.js';
import { VM_OUTPUT_TAINT } from './untrusted-output.js';

const READ_RISK = 'read';

export interface StoredLabelsScope {
  tools: readonly AgentTool[];
  storedTaint?: string[];
  storedReadTaint?: string[];
  storedLabelsMissing?: boolean;
}

type Messages = readonly { blocks: readonly ModelBlock[] }[];

function readsOutside(tool: AgentTool): boolean {
  if (isFilesTool(tool.toolRef) || isWorkerExecutedTool(tool.toolRef)) return false;
  return isComputerTool(tool.toolRef) || tool.risk === READ_RISK;
}

export function connectorReadTaint(messages: Messages, tools: readonly AgentTool[]): string[] {
  const reads = new Set<string>();
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.type !== 'tool_use') continue;
      const tool = tools.find((t) => t.modelName === b.name);
      if (tool !== undefined && readsOutside(tool)) reads.add(b.id);
    }
  }
  const answered = messages.some((m) =>
    m.blocks.some((b) => b.type === 'tool_result' && reads.has(b.toolUseId)),
  );
  return answered ? [VM_OUTPUT_TAINT] : [];
}

function labelsUnknown(input: Pick<RunAgentStepInput, 'taintComplete' | 'context'>): boolean {
  const { turns } = input.context;
  return (
    input.taintComplete !== true ||
    turns.some((t) => t.taint === undefined || t.taintComplete !== true)
  );
}

export function setStoredLabels(
  messages: Messages,
  ctx: StoredLabelsScope,
  input: Pick<RunAgentStepInput, 'taint' | 'taintComplete' | 'context'>,
): void {
  ctx.storedTaint = storedTaint(messages, ctx, input);
  ctx.storedReadTaint = connectorReadTaint(messages, ctx.tools);
  ctx.storedLabelsMissing = labelsUnknown(input);
}
