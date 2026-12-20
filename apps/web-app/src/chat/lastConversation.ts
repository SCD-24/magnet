export interface LastConversation {
  type: 'agent' | 'room';
  id: string;
}

export const LAST_CONVERSATION_KEY_PREFIX = 'magnet.chat.last.';

export function lastConversationKey(scope: string): string {
  return `${LAST_CONVERSATION_KEY_PREFIX}${scope}`;
}

function isLastConversation(value: unknown): value is LastConversation {
  if (typeof value !== 'object' || value === null) return false;
  const { type, id } = value as Partial<Record<keyof LastConversation, unknown>>;
  return (type === 'agent' || type === 'room') && typeof id === 'string' && id !== '';
}

export function readLastConversation(scope: string): LastConversation | undefined {
  try {
    const raw = window.localStorage.getItem(lastConversationKey(scope));
    const parsed: unknown = JSON.parse(raw ?? 'null');
    return isLastConversation(parsed) ? { type: parsed.type, id: parsed.id } : undefined;
  } catch {
    return undefined;
  }
}

export function writeLastConversation(scope: string, conversation: LastConversation): void {
  try {
    window.localStorage.setItem(lastConversationKey(scope), JSON.stringify(conversation));
  } catch {}
}

export function clearLastConversation(scope: string): void {
  try {
    window.localStorage.removeItem(lastConversationKey(scope));
  } catch {}
}
