import { useEffect, useRef } from 'react';
import { agentMessageDomId } from './AgentMessageCard';
import { approvalDomId } from './ApprovalCard';
import type { Approvals } from './approvals';
import type { Turn } from './chatState';

export function useFocusApproval(
  focusId: string | undefined,
  approvals: Approvals | undefined,
): void {
  const done = useRef(false);
  const list = approvals?.state.approvals;
  useEffect(() => {
    if (focusId === undefined || done.current) return;
    const card = document.getElementById(approvalDomId(focusId));
    if (!card) return;
    done.current = true;
    if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'center' });
    card.focus();
  }, [focusId, list]);
}

export function useFocusMessage(focusMessageId: string | undefined, turns: Turn[]): void {
  const done = useRef(false);
  useEffect(() => {
    if (focusMessageId === undefined || done.current) return;
    const message = document.getElementById(agentMessageDomId(focusMessageId));
    if (!message) return;
    done.current = true;
    if (typeof message.scrollIntoView === 'function') message.scrollIntoView({ block: 'center' });
    message.focus();
  }, [focusMessageId, turns]);
}
