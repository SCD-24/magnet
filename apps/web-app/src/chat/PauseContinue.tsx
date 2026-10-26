import { useCallback, useMemo, useRef, useState } from 'react';
import type { ResumeRoomPauseResult } from '@magnet/api-contract';
import type { Agent } from '../api';
import { RESUME_COPY, type Turn } from './chatState';
import { isContinuablePause, resumedTurn } from './droppedNotes';
import { formatHandle } from './handle';

/** Resumes a room's hop_limit pause by its correlation id. */
export type ResumePause = (correlationId: string) => Promise<ResumeRoomPauseResult>;

/** Where one pause's Continue request stands. */
type ResumeEntry = { phase: 'pending' } | { phase: 'error' } | { phase: 'done'; skipped: string[] };

/** What the Continue control of a pause shows, and how to send its request. */
export interface PauseControl {
  /** 'pending' while the request is in flight, 'error' after it failed, else 'idle'. */
  phase: (correlationId: string) => 'idle' | 'pending' | 'error';
  /** Sends the resume request; a second call while one is in flight is ignored. */
  resume: (correlationId: string) => void;
}

/**
 * The DOM id of a continuable pause note, which its Continue button is described by.
 * @param turn - the pause note.
 */
export function pauseNoteDomId(turn: Turn): string {
  return `pause-note-${turn.correlationId ?? ''}`;
}

/** The turns with each pause resumed through Continue marked resumed (the event may come later). */
function withResumes(turns: Turn[], entries: Record<string, ResumeEntry>): Turn[] {
  const resumed = (turn: Turn): Turn => {
    const entry = isContinuablePause(turn) ? entries[turn.correlationId ?? ''] : undefined;
    return entry?.phase === 'done' ? resumedTurn(turn, entry.skipped) : turn;
  };
  return Object.values(entries).some((entry) => entry.phase === 'done')
    ? turns.map(resumed)
    : turns;
}

function useResumeRequest(onResumePause: ResumePause | undefined) {
  const [entries, setEntries] = useState<Record<string, ResumeEntry>>({});
  const inFlight = useRef(new Set<string>());
  const resume = useCallback(
    (correlationId: string) => {
      if (!onResumePause || inFlight.current.has(correlationId)) return;
      const set = (entry: ResumeEntry) => setEntries((all) => ({ ...all, [correlationId]: entry }));
      inFlight.current.add(correlationId);
      set({ phase: 'pending' });
      onResumePause(correlationId)
        .then((result) => set({ phase: 'done', skipped: result.skippedAgentIds }))
        .catch(() => set({ phase: 'error' }))
        .finally(() => inFlight.current.delete(correlationId));
    },
    [onResumePause],
  );
  return { entries, resume };
}

/**
 * The Continue requests of a room's pause notes: the turns with each pause resumed through
 * Continue shown resumed, and the control the notes render (undefined without onResumePause).
 * @param turns - the thread's turns.
 * @param onResumePause - resumes a pause; unset outside an active room.
 */
export function usePauseResume(turns: Turn[], onResumePause: ResumePause | undefined) {
  const { entries, resume } = useResumeRequest(onResumePause);
  const shown = useMemo(() => withResumes(turns, entries), [turns, entries]);
  const control = useMemo<PauseControl | undefined>(() => {
    if (!onResumePause) return undefined;
    const phase = (id: string) => {
      const entry = entries[id];
      return entry === undefined || entry.phase === 'done' ? 'idle' : entry.phase;
    };
    return { phase, resume };
  }, [onResumePause, entries, resume]);
  return { turns: shown, control };
}

/** Props of PauseContinue. */
export interface PauseContinueProps {
  /** A continuable hop_limit pause note. */
  turn: Turn;
  agents: Agent[];
  control: PauseControl;
}

function skippedName(id: string, agents: Agent[]): string {
  const agent = agents.find((candidate) => candidate.id === id);
  return agent ? formatHandle(agent.handle) : RESUME_COPY.unknownAgent;
}

function ContinueButton({ turn, control }: Omit<PauseContinueProps, 'agents'>) {
  const correlationId = turn.correlationId ?? '';
  const phase = control.phase(correlationId);
  return (
    <>
      <button
        type="button"
        className="turn-retry"
        disabled={phase === 'pending'}
        aria-describedby={pauseNoteDomId(turn)}
        onClick={() => control.resume(correlationId)}
      >
        {RESUME_COPY.continue}
      </button>
      {phase === 'error' && (
        <span className="status-error" role="alert">
          {' '}
          {RESUME_COPY.failed}
        </span>
      )}
    </>
  );
}

/**
 * The rows under a room's hop_limit pause note: a Continue button that resumes the pause, then
 * 'Resumed' and one line per held agent that left the room and was skipped.
 * @param props - the note, the agents to name the skipped ones and the resume control.
 * @returns the rows.
 */
export function PauseContinue({ turn, agents, control }: PauseContinueProps) {
  return (
    <>
      <li className="turn-note">
        {turn.resumed ? RESUME_COPY.resumed : <ContinueButton turn={turn} control={control} />}
      </li>
      {(turn.skippedAgentIds ?? []).map((id) => (
        <li key={id} className="turn-note">
          {RESUME_COPY.skipped(skippedName(id, agents))}
        </li>
      ))}
    </>
  );
}
