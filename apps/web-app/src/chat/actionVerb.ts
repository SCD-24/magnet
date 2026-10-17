/** What an agent-to-agent message does: starts a chain of work, or passes it onward. */
export type MessageKind = 'delegation' | 'handoff';

/**
 * Classifies a message by its hop count: hop 0 originates the work (a delegation), a later hop
 * forwards it (a handoff).
 * @param hop - the message's hop count.
 * @returns the kind of the message.
 */
export function messageKind(hop: number): MessageKind {
  return hop > 0 ? 'handoff' : 'delegation';
}

const VERBS: Record<MessageKind, string> = {
  delegation: 'delegated to',
  handoff: 'handed off to',
};

const FALLBACK_VERB = 'messaged';

/** Verb of a message that continues a chain (everything after its first message). */
export const REPLY_VERB = 'replied to';

/**
 * Phrase that joins sender and recipient in a card header ("@a delegated to @b").
 * @param kind - the message kind, if known.
 * @returns the verb phrase.
 */
export function actionVerb(kind: MessageKind | undefined): string {
  return kind ? VERBS[kind] : FALLBACK_VERB;
}
