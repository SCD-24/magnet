import { createContext, useContext, useMemo, useRef, type ReactNode } from 'react';
import { SubAgentsSection, type SubAgentsMemo } from '../agents/SubAgentsSection';
import type { ChatState, Turn } from './chatTypes';

interface Signals {
  /** By task id: present once the task has sub-agents, changed when their list may have. */
  versions: Record<string, number>;
  /** Tasks of the thread still working. */
  pending: string[];
  memos: Map<string, SubAgentsMemo>;
}

const SignalsContext = createContext<Signals | undefined>(undefined);
const NONE: Record<string, number> = {};

/**
 * Tells the thread under it which tasks have sub-agents, from the conversation's state. Without
 * it the thread shows no sub-agents and asks for none.
 * @param props - the conversation state and the thread.
 * @returns the provider.
 */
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

/** Props of TaskSubAgents. */
export interface TaskSubAgentsProps {
  /** The task the row is about, when the row knows it. */
  taskId?: string;
  /** Without a task id: show every task still working (a 1:1 chat's single working row). */
  pending?: boolean;
}

/**
 * The sub-agents of the task a row is about, under that row. Renders nothing, and loads nothing,
 * for a task that is not known to have sub-agents.
 * @param props - the task id, or `pending` for the tasks still working.
 * @returns one section per task with sub-agents.
 */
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

/**
 * The sub-agents of the task an agent reply belongs to, under the task's last reply. While the
 * task is still working they show under its working row instead, so never twice.
 * @param props - the thread's turns and the reply's index.
 * @returns the section, or nothing.
 */
export function ReplySubAgents({ turns, index }: { turns: Turn[]; index: number }) {
  const signals = useContext(SignalsContext);
  const taskId = turns[index]?.taskId;
  if (!signals || !taskId || signals.versions[taskId] === undefined) return null;
  if (signals.pending.includes(taskId)) return null;
  const isReplyOfTask = (turn: Turn): boolean => turn.role === 'agent' && turn.taskId === taskId;
  if (turns.slice(index + 1).some(isReplyOfTask)) return null;
  return <TaskSubAgents taskId={taskId} />;
}
