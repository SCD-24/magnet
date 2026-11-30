/** Label of the goal chip; the goal follows it. */
export const GOAL_LABEL = 'Goal';

/**
 * The thread's active goal, pinned as a small chip at the top of the conversation.
 * @param props - the goal; nothing is shown without one.
 * @returns the bar, or nothing.
 */
export function GoalChip({ goal }: { goal: string | null | undefined }) {
  if (!goal) return null;
  return (
    <div className="thread-meta-bar">
      <p className="goal-chip" title={goal}>
        <span className="goal-chip-label">{GOAL_LABEL}</span>
        <span className="goal-chip-text">{goal}</span>
      </p>
    </div>
  );
}

/**
 * Says the chat is archived (a post was refused, or it was opened archived) and offers New chat.
 * @param props - whether it is archived, and the New chat action.
 * @returns the notice, or nothing.
 */
export function ArchivedChatNotice({
  archived,
  onNewChat,
}: {
  archived: boolean;
  onNewChat?: () => void;
}) {
  if (!archived) return null;
  return (
    <div className="archived-chat" role="status">
      <p>This chat is archived</p>
      {onNewChat && (
        <button type="button" className="button button-sm" onClick={onNewChat}>
          New chat
        </button>
      )}
    </div>
  );
}
