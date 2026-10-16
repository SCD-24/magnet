import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { examplePrompts } from './examplePrompts';
import { formatHandle } from './handle';

/** Props of EmptyChat. */
export interface EmptyChatProps {
  agent: Agent;
  onPick: (text: string) => void;
}

/**
 * Empty state of a thread: the agent's logo, a ready line and example prompts.
 * Picking a prompt only hands its text to the caller; nothing is sent.
 * @param props - the agent and the pick callback.
 * @returns the empty state.
 */
export function EmptyChat({ agent, onPick }: EmptyChatProps) {
  return (
    <section className="empty-chat" aria-label="Empty conversation">
      <AgentAvatar agent={agent} />
      <h2 className="empty-chat-title">{formatHandle(agent.handle)} is ready</h2>
      <p>Try one of these, or type your own message.</p>
      <ul className="empty-chat-prompts">
        {examplePrompts(agent).map((text) => (
          <li key={text}>
            <button type="button" className="prompt-chip" onClick={() => onPick(text)}>
              {text}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
