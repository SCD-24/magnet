import type { ReactNode } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { AttachLine, EMPTY_CHAT_ATTACH } from './AttachLine';
import { examplePrompts, FIRST_AGENT_PROMPTS } from './examplePrompts';
import { formatHandle } from './handle';

/** Props of EmptyChat. */
export interface EmptyChatProps {
  agent: Agent;
  onPick: (text: string) => void;
  /** True for the Assistant Magnet created for a new user: greets them and suggests a first task. */
  greeting?: boolean;
  /** Shown under the prompts (the first-room card on narrow screens). */
  children?: ReactNode;
}

function Prompts({
  prompts,
  onPick,
}: {
  prompts: readonly string[];
  onPick: (text: string) => void;
}) {
  return (
    <ul className="empty-chat-prompts">
      {prompts.map((text) => (
        <li key={text}>
          <button type="button" className="prompt-chip" onClick={() => onPick(text)}>
            {text}
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * Empty state of a thread: the agent's logo, a ready line and example prompts.
 * Picking a prompt only hands its text to the caller; nothing is sent.
 * @param props - the agent, the pick callback and whether to greet a new user.
 * @returns the empty state.
 */
export function EmptyChat({ agent, onPick, greeting = false, children }: EmptyChatProps) {
  const handle = formatHandle(agent.handle);
  const prompts = greeting ? FIRST_AGENT_PROMPTS : examplePrompts(agent);
  return (
    <section className="empty-chat" aria-label="Empty conversation">
      <AgentAvatar agent={agent} />
      <h2 className="empty-chat-title">
        {greeting ? `Hi, I'm ${handle}, your assistant` : `${handle} is ready`}
      </h2>
      <p>
        {greeting
          ? 'I was set up for you. Ask me anything to get started, or try one of these.'
          : 'Try one of these, or type your own message.'}
      </p>
      <Prompts prompts={prompts} onPick={onPick} />
      {children}
      <AttachLine text={EMPTY_CHAT_ATTACH} />
    </section>
  );
}
