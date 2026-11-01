import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { Agent } from '../api';
import { actionVerb, REPLY_VERB } from './actionVerb';
import { AgentAvatar } from './AgentAvatar';
import type { MessageChain } from './agentMessageGroups';
import type { Turn } from './chatState';
import { formatHandle } from './handle';
import { timeOf } from './turnTime';

/** Replies shown before the rest of a chain collapses. */
export const MAX_VISIBLE_REPLIES = 2;

const UNKNOWN_AGENT = 'an agent';

/** Where the 'View @sender's chat' link goes. */
export interface AgentChatLink {
  agentId: string;
  threadId: string;
  messageId: string;
}

/** Props of AgentMessageCard. */
export interface AgentMessageCardProps {
  chain: MessageChain;
  agents: Agent[];
  onOpenChat?: (link: AgentChatLink) => void;
  /** Message to expand to (a collapsed reply) when the card first renders. */
  focusMessageId?: string;
}

/**
 * DOM id of one agent message, used to scroll to and focus it.
 * @param id - the message's turn id.
 * @returns the element id.
 */
export function agentMessageDomId(id: string): string {
  return `agent-message-${id}`;
}

interface Endpoint {
  agent: Pick<Agent, 'id' | 'handle'>;
  /** Handle to show, or undefined when the agent is unknown. */
  handle?: string;
}

function endpointOf(agentId: string | undefined, agents: Agent[]): Endpoint {
  const known = agents.find((candidate) => candidate.id === agentId);
  if (known) return { agent: known, handle: formatHandle(known.handle) };
  return { agent: { id: agentId ?? 'unknown', handle: 'agent' } };
}

interface MessageProps {
  turn: Turn;
  agents: Agent[];
  verb: string;
  onOpenChat?: (link: AgentChatLink) => void;
}

interface NamesProps {
  sender: Endpoint;
  recipient: Endpoint;
  verb: string;
  isResult: boolean;
}

function Names({ sender, recipient, verb, isResult }: NamesProps) {
  return (
    <span className="agent-message-names">
      <span className="visually-hidden">Agent message: </span>
      {isResult ? (
        <>
          <span className="agent-message-verb">{verb}</span> {sender.handle ?? UNKNOWN_AGENT}
        </>
      ) : (
        <>
          {sender.handle ?? UNKNOWN_AGENT} <span className="agent-message-verb">{verb}</span>{' '}
          {recipient.handle ?? UNKNOWN_AGENT}
        </>
      )}
    </span>
  );
}

function Header({ turn, agents, verb }: Omit<MessageProps, 'onOpenChat'>) {
  const sender = endpointOf(turn.senderAgentId, agents);
  const recipient = endpointOf(turn.recipientAgentId, agents);
  const isResult = turn.kind === 'delegation_result';
  return (
    <p className="agent-message-header">
      <AgentAvatar agent={sender.agent} />
      <span className="agent-message-arrow" aria-hidden="true">
        →
      </span>
      <AgentAvatar agent={recipient.agent} />
      <Names sender={sender} recipient={recipient} verb={verb} isResult={isResult} />
    </p>
  );
}

function useOverflow(text: string, expanded: boolean) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const measure = (): void => {
      const el = ref.current;
      if (el && !expanded) setOverflows(el.scrollHeight > el.clientHeight);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [text, expanded]);
  return { ref, overflows };
}

/** The message text is LLM-written and untrusted: a plain text node only, clamped to 3 lines. */
function Body({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const { ref, overflows } = useOverflow(text, expanded);
  const bodyId = useId();
  const className = expanded ? 'agent-message-text' : 'agent-message-text agent-message-clamped';
  return (
    <>
      <p id={bodyId} ref={ref} className={className}>
        {text}
      </p>
      {(overflows || expanded) && (
        <button
          type="button"
          className="agent-message-more"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </>
  );
}

/**
 * The link to the sender's chat, or undefined when the sender or its thread is unknown or the
 * sender's thread is the one already open (a card shows only in its recipient's own thread).
 */
function chatLinkOf(turn: Turn, known: boolean): AgentChatLink | undefined {
  const { senderAgentId, senderThreadId } = turn;
  if (!known || !senderAgentId || !senderThreadId || senderThreadId === turn.threadId) {
    return undefined;
  }
  return { agentId: senderAgentId, threadId: senderThreadId, messageId: turn.id };
}

function Footer({ turn, agents, onOpenChat }: Omit<MessageProps, 'verb'>) {
  const time = timeOf(turn.at);
  const sender = endpointOf(turn.senderAgentId, agents);
  const link = onOpenChat ? chatLinkOf(turn, sender.handle !== undefined) : undefined;
  return (
    <p className="agent-message-footer">
      {time && (
        <time className="turn-time" dateTime={time.iso}>
          {time.label}
        </time>
      )}
      {link && onOpenChat && (
        <button type="button" className="agent-message-link" onClick={() => onOpenChat(link)}>
          View {sender.handle}&apos;s chat
        </button>
      )}
    </p>
  );
}

function Message(props: MessageProps) {
  return (
    <div id={agentMessageDomId(props.turn.id)} tabIndex={-1} className="agent-message">
      <Header turn={props.turn} agents={props.agents} verb={props.verb} />
      <Body text={props.turn.text} />
      <Footer turn={props.turn} agents={props.agents} onOpenChat={props.onOpenChat} />
    </div>
  );
}

interface ReplyChainProps {
  replies: Turn[];
  agents: Agent[];
  onOpenChat?: (link: AgentChatLink) => void;
  focusMessageId?: string;
}

function useReplyExpansion({ replies, focusMessageId }: ReplyChainProps) {
  const focusHidden = replies.slice(MAX_VISIBLE_REPLIES).some((r) => r.id === focusMessageId);
  const [expanded, setExpanded] = useState(focusHidden);
  useEffect(() => {
    if (focusHidden) setExpanded(true);
  }, [focusHidden]);
  return { expanded, toggle: () => setExpanded((prev) => !prev) };
}

/** A chain continuation reads 'replied to', except a delegation result, which keeps its label. */
function replyVerb(turn: Turn): string {
  return turn.kind === 'delegation_result' ? actionVerb(turn.kind) : REPLY_VERB;
}

function moreLabel(hidden: number, expanded: boolean): string {
  if (expanded) return 'Hide replies';
  return `Show ${String(hidden)} more ${hidden === 1 ? 'reply' : 'replies'}`;
}

interface ReplyListProps extends ReplyChainProps {
  id: string;
}

function ReplyList({ id, replies, agents, onOpenChat }: ReplyListProps) {
  return (
    <ol id={id} className="agent-message-replies" aria-label="Replies">
      {replies.map((reply) => (
        <li key={reply.id} className="agent-message-reply">
          <Message turn={reply} agents={agents} verb={replyVerb(reply)} onOpenChat={onOpenChat} />
        </li>
      ))}
    </ol>
  );
}

function ReplyChain(props: ReplyChainProps) {
  const { replies } = props;
  const { expanded, toggle } = useReplyExpansion(props);
  const listId = useId();
  if (replies.length === 0) return null;
  const hidden = Math.max(0, replies.length - MAX_VISIBLE_REPLIES);
  const shown = expanded ? replies : replies.slice(0, MAX_VISIBLE_REPLIES);
  return (
    <div className="agent-message-chain">
      <ReplyList {...props} id={listId} replies={shown} />
      {hidden > 0 && (
        <button
          type="button"
          className="agent-message-more"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={toggle}
        >
          {moreLabel(hidden, expanded)}
        </button>
      )}
    </div>
  );
}

/**
 * Card for a handoff or delegation between agents: sender and recipient logos with the action
 * verb, a 3-line clamped body with Show more, and a footer with the time and a link to the
 * sender's chat. Messages sharing a correlation id render as an indented reply chain that
 * collapses past two replies. Message text is untrusted and never rendered as markup.
 * @param props - the chain, the agents used to label it and the chat-link callback.
 * @returns the list item holding the card.
 */
export function AgentMessageCard({
  chain,
  agents,
  onOpenChat,
  focusMessageId,
}: AgentMessageCardProps) {
  const { root, replies } = chain;
  return (
    <li className="turn turn-agent-message">
      <div className="agent-message-card">
        <Message turn={root} agents={agents} verb={actionVerb(root.kind)} onOpenChat={onOpenChat} />
        <ReplyChain
          replies={replies}
          agents={agents}
          onOpenChat={onOpenChat}
          focusMessageId={focusMessageId}
        />
      </div>
    </li>
  );
}
