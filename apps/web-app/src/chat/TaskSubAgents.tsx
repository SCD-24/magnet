import { createContext, useContext, useMemo, useRef, type ReactNode } from 'react';
import { SubAgentsSection, type SubAgentsMemo } from '../agents/SubAgentsSection';
import type { ChatState, Turn } from './chatTypes';

interface Signals {
  versions: Record<string, number>;
  pending: string[];
  memos: Map<string, SubAgentsMemo>;
}

const SignalsContext = createContext<Signals | undefined>(undefined);
const NONE: Record<string, number> = {};

export function SubAgentSignals({ state, children }: { state: ChatState; children: ReactNode }) {
  const memos = useRef(new Map<string, SubAgentsMemo>());
  const { subAgents = NONE, pending } = state;
  const value = useMemo(
    () => ({ versions: subAgents, pending, memos: memos.current }),
    [subAgents, pending],
  );
  return <SignalsContext.Provider value={value}>{children}</SignalsContext.Provider>;
}

function memoOf(memos: Map<string, SubAgentsMemo>, taskId: string): SubAgentsMemo {
  const known = memos.get(taskId);
  if (known) return known;
  const made: SubAgentsMemo = {};
  memos.set(taskId, made);
  return made;
}

export interface TaskSubAgentsProps {
  taskId?: string;
  pending?: boolean;
}

export function TaskSubAgents({ taskId, pending }: TaskSubAgentsProps) {
  const signals = useContext(SignalsContext);
  if (!signals) return null;
  const candidates = pending ? signals.pending : [];
  const ids = (taskId ? [taskId] : candidates).filter((id) => signals.versions[id] !== undefined);
  return (
    <>
      {ids.map((id) => (
        <SubAgentsSection
          key={id}
          taskId={id}
          signal={signals.versions[id]}
          memo={memoOf(signals.memos, id)}
          ended={!signals.pending.includes(id)}
        />
      ))}
    </>
  );
}

export function ReplySubAgents({ turns, index }: { turns: Turn[]; index: number }) {
  const signals = useContext(SignalsContext);
  const taskId = turns[index]?.taskId;
  if (!signals || !taskId || signals.versions[taskId] === undefined) return null;
  if (signals.pending.includes(taskId)) return null;
  const isReplyOfTask = (turn: Turn): boolean => turn.role === 'agent' && turn.taskId === taskId;
  if (turns.slice(index + 1).some(isReplyOfTask)) return null;
  return <TaskSubAgents taskId={taskId} />;
}
