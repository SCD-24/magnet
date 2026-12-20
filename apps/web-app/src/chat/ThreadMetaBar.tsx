export const GOAL_LABEL = 'Goal';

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
