import type { AgentMessageItem } from '@magnet/api-contract';
import type { Agent, Api, ApiEvent, ThreadItem } from '../../api';
import { isAgentMessageItem } from '../../threadItem';
import { formatHandle } from '../handle';
import { belongsToThread } from '../messageThread';
import { TYPE_MESSAGE_RECEIVED } from '../userTurns';

/** The largest page GET /v1/threads/:id/events serves. */
export const EXPORT_PAGE_SIZE = 200;

const TYPE_AGENT_REPLY = 'agent.reply';
const UNKNOWN_AGENT = 'Agent';

type Names = (agentId: unknown) => string;

/**
 * Reads every item of a thread, following `nextAfter` to the last page.
 * @param api - backend client.
 * @param threadId - the thread.
 * @returns the items in the order served.
 * @throws the fetch error, or an Error when the server returns the cursor it was asked with.
 */
export async function readWholeThread(api: Api, threadId: string): Promise<ThreadItem[]> {
  const all: ThreadItem[] = [];
  let after: string | undefined;
  do {
    const page = await api.getThreadEvents(threadId, { after, limit: EXPORT_PAGE_SIZE });
    if (page.nextAfter !== null && page.nextAfter === after) {
      throw new Error('The history cursor did not advance.');
    }
    all.push(...page.events);
    after = page.nextAfter ?? undefined;
  } while (after !== undefined);
  return all;
}

function namesOf(agents: readonly Agent[]): Names {
  const handles = new Map(agents.map((agent) => [agent.id, formatHandle(agent.handle)]));
  return (agentId) => handles.get(String(agentId)) ?? UNKNOWN_AGENT;
}

function section(who: string, at: string | undefined, parts: string[]): string {
  const heading = at ? `## ${who} (${at})` : `## ${who}`;
  return [heading, ...parts.filter((part) => part !== '')].join('\n\n');
}

function attachmentLine(value: unknown): string {
  if (!Array.isArray(value)) return '';
  const names = value.flatMap((ref: { name?: unknown } | null) =>
    typeof ref?.name === 'string' ? [ref.name] : [],
  );
  return names.length > 0 ? `Attachments: ${names.join(', ')}` : '';
}

function messageSection(item: AgentMessageItem, names: Names): string {
  const who = `${names(item.sender_agent_id)} to ${names(item.recipient_agent_id)}`;
  return section(who, item.created_at, [item.text]);
}

function eventSection(event: ApiEvent, threadId: string, names: Names): string | undefined {
  const { type, payload, occurred_at: at } = event;
  const mine = type === TYPE_MESSAGE_RECEIVED;
  if (!mine && type !== TYPE_AGENT_REPLY) return undefined;
  if (payload.threadId !== threadId) return undefined;
  const text = typeof payload.text === 'string' ? payload.text : '';
  const files = attachmentLine(payload.attachments);
  if (text === '' && files === '') return undefined;
  return section(mine ? 'You' : names(payload.agentId), at, [text, files]);
}

/**
 * A thread as Markdown: the user's messages, agent replies and agent-to-agent messages; task and
 * system events are left out.
 * @param items - the thread's items, oldest first.
 * @param threadId - the thread.
 * @param agents - to name the agents.
 * @returns the document, or undefined when the thread has no message.
 */
export function threadMarkdown(
  items: readonly ThreadItem[],
  threadId: string,
  agents: readonly Agent[],
): string | undefined {
  const names = namesOf(agents);
  const sections = items.flatMap((item) => {
    if (!isAgentMessageItem(item)) return eventSection(item, threadId, names) ?? [];
    return belongsToThread(item, threadId) ? messageSection(item, names) : [];
  });
  if (sections.length === 0) return undefined;
  return `${['# Conversation', ...sections].join('\n\n')}\n`;
}
