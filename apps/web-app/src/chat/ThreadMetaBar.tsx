import { useDecisionsView, type DecisionsProps } from './decisions/Decisions';

export const GOAL_LABEL = 'Goal';

export function GoalChip({ goal }: { goal: string | null | undefined }) {
  if (!goal) return null;
  return (
    <p className="goal-chip" title={goal}>
      <span className="goal-chip-label">{GOAL_LABEL}</span>
      <span className="goal-chip-text">{goal}</span>
    </p>
  );
}

export function ThreadMetaBar(props: DecisionsProps) {
  const { chipNode, panel, close } = useDecisionsView(props);
  if (!props.goal && !chipNode) return null;
  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- Escape closes the disclosure from anywhere inside it
    <div onKeyDown={close}>
      <div className="thread-meta-bar">
        <GoalChip goal={props.goal} />
        {chipNode}
      </div>
      {panel}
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
