/** The conversation that was open last: an agent's chat or a room. */
export interface LastConversation {
  type: 'agent' | 'room';
  /** The agent or room id. */
  id: string;
}

/** Prefix of the localStorage keys: `magnet.chat.last.<scope>`. */
export const LAST_CONVERSATION_KEY_PREFIX = 'magnet.chat.last.';

/**
 * Storage key of one user's last conversation.
 * @param scope - who it belongs to (the username).
 * @returns the localStorage key.
 */
export function lastConversationKey(scope: string): string {
  return `${LAST_CONVERSATION_KEY_PREFIX}${scope}`;
}

function isLastConversation(value: unknown): value is LastConversation {
  if (typeof value !== 'object' || value === null) return false;
  const { type, id } = value as Partial<Record<keyof LastConversation, unknown>>;
  return (type === 'agent' || type === 'room') && typeof id === 'string' && id !== '';
}

/**
 * Reads the last conversation; tolerates missing, corrupt, misshapen or unavailable storage.
 * @param scope - who it belongs to.
 * @returns the stored conversation, or undefined.
 */
export function readLastConversation(scope: string): LastConversation | undefined {
  try {
    const raw = window.localStorage.getItem(lastConversationKey(scope));
    const parsed: unknown = JSON.parse(raw ?? 'null');
    return isLastConversation(parsed) ? { type: parsed.type, id: parsed.id } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Stores the last conversation; storage failures (quota, private mode) are ignored.
 * @param scope - who it belongs to.
 * @param conversation - the open conversation.
 */
export function writeLastConversation(scope: string, conversation: LastConversation): void {
  try {
    window.localStorage.setItem(lastConversationKey(scope), JSON.stringify(conversation));
  } catch {
    // A refresh then opens the default chat.
  }
}

/**
 * Forgets the last conversation; storage failures are ignored.
 * @param scope - who it belongs to.
 */
export function clearLastConversation(scope: string): void {
  try {
    window.localStorage.removeItem(lastConversationKey(scope));
  } catch {
    // The stale value is checked again on the next load.
  }
}
