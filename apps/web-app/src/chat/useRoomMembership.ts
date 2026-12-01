import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Room, RoomMember, RoomWake } from '@magnet/api-contract';
import { ApiError, type Api } from '../api';
import type { RoomDetail } from '../roomsApi';
import { formatHandle } from './handle';
import { MAX_ROOM_MEMBERS } from './roomMembersModel';

/** Message shown when the room is at its member cap. */
export const MEMBER_LIMIT_NOTICE = 'Rooms hold up to ' + MAX_ROOM_MEMBERS + ' agents';
/** Inline text under a row whose change could not be saved. */
export const SAVE_FAILED_TEXT = "Couldn't save. Try again.";

type Update = (current: RoomDetail) => RoomDetail;

/** What the hook needs from its host: the loaded room and the ways to change it. */
export interface MembershipDeps {
  api: Pick<Api, 'putRoomMember' | 'removeRoomMember' | 'updateRoom'>;
  detail: RoomDetail;
  /** Replaces the loaded room (from useRoomMembers). */
  setDetail: (next: RoomDetail | Update) => void;
  /** Refetches the room in place (from useRoomMembers). */
  refresh: () => void;
  /** Called with the room the Platform returned after a lead change, so lists stay current. */
  onRoomChange?: (room: Room) => void;
  onUnauthorized: () => void;
  /** Display handle of an agent, for announcements; defaults to the agent id. */
  handleOf?: (agentId: string) => string;
}

/** The membership state and the changes the member list can make. */
export interface RoomMembership {
  /** Agents whose change is being saved. */
  saving: ReadonlySet<string>;
  /** Agents whose last change failed, with a retry. */
  failed: ReadonlyMap<string, () => void>;
  /** List-level message (the cap); empty when none. */
  notice: string;
  /** Polite live-region text for the latest result. */
  announcement: string;
  /** Adds agents with wake `mention`. Resolves with the ids that joined. */
  add: (agentIds: string[]) => Promise<string[]>;
  remove: (agentId: string) => Promise<boolean>;
  /** Makes an agent the lead, or clears the lead with null. */
  setLead: (agentId: string | null) => Promise<boolean>;
  setWake: (agentId: string, wake: RoomWake) => Promise<boolean>;
  clearNotice: () => void;
}

/** One change: how it shows optimistically, how it is undone and the call that saves it. */
interface Change {
  /** Agent the change is about (the spinner and the failure line show on its row). */
  key: string;
  apply: Update;
  undo: Update;
  /** Runs the call; resolves with a reducer that folds the server's answer in. */
  call: () => Promise<Update | void>;
  done: string;
  /** What a 404 means for the row: gone (drop it) or just a failed change (undo). */
  goneOn404: boolean;
}

function memberOf(detail: RoomDetail, agentId: string): RoomMember | undefined {
  return detail.members.find((m) => m.agent_id === agentId);
}

function withMember(agentId: string, next: RoomMember): Update {
  return (d) => ({ ...d, members: d.members.map((m) => (m.agent_id === agentId ? next : m)) });
}

function withoutMember(agentId: string): Update {
  return (d) => ({ ...d, members: d.members.filter((m) => m.agent_id !== agentId) });
}

function insertMember(member: RoomMember, index: number): Update {
  return (d) => {
    if (memberOf(d, member.agent_id)) return d;
    const members = [...d.members];
    members.splice(Math.min(index, members.length), 0, member);
    return { ...d, members };
  };
}

function reason(error: unknown): string {
  return error instanceof ApiError ? error.reason : '';
}

function isStatus(error: unknown, status: number): boolean {
  return error instanceof ApiError && error.status === status;
}

const STATUS_NOT_FOUND = 404;
const STATUS_CONFLICT = 409;
const STATUS_UNAUTHORIZED = 401;

/** Which agents are being saved and which failed (with a retry). */
function useRowStatus() {
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<ReadonlyMap<string, () => void>>(new Map());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const mark = useCallback((key: string, on: boolean) => {
    if (!mounted.current) return;
    setSaving((cur) => toggled(cur, key, on));
  }, []);
  const setFailure = useCallback((key: string, retry?: () => void) => {
    if (!mounted.current) return;
    setFailed((cur) => {
      const next = new Map(cur);
      if (retry) next.set(key, retry);
      else next.delete(key);
      return next;
    });
  }, []);
  return { saving, failed, mark, setFailure };
}

function toggled(set: ReadonlySet<string>, key: string, on: boolean): ReadonlySet<string> {
  const next = new Set(set);
  if (on) next.add(key);
  else next.delete(key);
  return next;
}

/**
 * Membership changes of one room with optimistic updates. Each change shows at once, is saved
 * with the rooms API and is undone when the save fails; the 409 and 404 answers map to the
 * messages and refetches of the member list spec.
 * @param deps - the loaded room, its updaters and the API.
 * @returns the state and the change functions.
 */
export function useRoomMembership(deps: MembershipDeps): RoomMembership {
  const latest = useRef(deps);
  latest.current = deps;
  const { saving, failed, mark, setFailure } = useRowStatus();
  const [notice, setNotice] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const run = useChangeRunner({ latest, mark, setFailure, setNotice, setAnnouncement });
  const clearNotice = useCallback(() => setNotice(''), []);
  return useMemo(
    () => ({ saving, failed, notice, announcement, clearNotice, ...changes(latest, run) }),
    [saving, failed, notice, announcement, clearNotice, run],
  );
}

type Latest = { current: MembershipDeps };

interface RunnerArgs {
  latest: Latest;
  mark: (key: string, on: boolean) => void;
  setFailure: (key: string, retry?: () => void) => void;
  setNotice: (text: string) => void;
  setAnnouncement: (text: string) => void;
}

type Run = (build: () => Change | null) => Promise<boolean>;

function useChangeRunner(args: RunnerArgs): Run {
  const { latest, mark, setFailure, setNotice, setAnnouncement } = args;
  return useCallback(
    async function run(build: () => Change | null): Promise<boolean> {
      const change = build();
      if (!change) return false;
      setNotice('');
      setFailure(change.key);
      mark(change.key, true);
      const retry = () => void run(build);
      const saved = await save(args, change, retry);
      mark(change.key, false);
      return saved;
    },
    // The callbacks are stable, so a change always reads the freshest room through `latest`.
    [latest, mark, setFailure, setNotice, setAnnouncement],
  );
}

/** Applies the change at once, saves it and folds the answer in, or undoes it on failure. */
async function save(args: RunnerArgs, change: Change, retry: () => void): Promise<boolean> {
  const { setDetail } = args.latest.current;
  setDetail(change.apply);
  try {
    const fold = await change.call();
    if (fold) setDetail(fold);
    args.setAnnouncement(change.done);
    return true;
  } catch (error) {
    applyFailure({ ...args, change, outcome: failureOf(error, change), retry });
    return false;
  }
}

interface FailureArgs extends RunnerArgs {
  change: Change;
  outcome: Outcome;
  retry: () => void;
}

function applyFailure({ latest, change, outcome, retry, ...ui }: FailureArgs): void {
  const { setDetail, refresh, onUnauthorized } = latest.current;
  setDetail(outcome.drop ? withoutMember(change.key) : change.undo);
  if (outcome.unauthorized) onUnauthorized();
  if (outcome.notice) ui.setNotice(outcome.notice);
  if (outcome.refresh) refresh();
  if (outcome.retry) ui.setFailure(change.key, retry);
  ui.setAnnouncement(outcome.notice || "Couldn't save");
}

interface Outcome {
  drop?: boolean;
  notice?: string;
  refresh?: boolean;
  retry?: boolean;
  unauthorized?: boolean;
}

function failureOf(error: unknown, change: Change): Outcome {
  if (isStatus(error, STATUS_UNAUTHORIZED)) return { unauthorized: true };
  if (isStatus(error, STATUS_CONFLICT) && reason(error) === 'member_limit') {
    return { notice: MEMBER_LIMIT_NOTICE, refresh: true };
  }
  if (isStatus(error, STATUS_NOT_FOUND)) return { drop: change.goneOn404, refresh: true };
  if (isStatus(error, STATUS_CONFLICT)) return { refresh: true, retry: true };
  return { retry: true };
}

function changes(latest: Latest, run: Run) {
  const handle = (agentId: string): string => {
    const name = latest.current.handleOf?.(agentId) ?? agentId;
    return name.startsWith('@') ? name : formatHandle(name);
  };
  const setWake = (agentId: string, wake: RoomWake): Promise<boolean> =>
    run(() => wakeChange(latest.current, agentId, wake));
  const remove = (agentId: string): Promise<boolean> =>
    run(() => removeChange(latest.current, agentId, `${handle(agentId)} removed`));
  const setLead = (agentId: string | null): Promise<boolean> =>
    run(() => leadChange(latest.current, agentId, handle));
  const add = async (agentIds: string[]): Promise<string[]> => {
    const joined: string[] = [];
    for (const agentId of agentIds) {
      const ok = await run(() => addChange(latest.current, agentId, `${handle(agentId)} added`));
      if (ok) joined.push(agentId);
    }
    return joined;
  };
  return { add, remove, setLead, setWake };
}

function wakeChange(deps: MembershipDeps, agentId: string, wake: RoomWake): Change | null {
  const before = memberOf(deps.detail, agentId);
  if (!before || before.wake === wake) return null;
  const { api, detail } = deps;
  return {
    key: agentId,
    apply: withMember(agentId, { ...before, wake }),
    undo: withMember(agentId, before),
    call: async () => withMember(agentId, await api.putRoomMember(detail.id, agentId, wake)),
    done: wake === 'all' ? 'Wake on every message' : 'Wake only when mentioned',
    goneOn404: true,
  };
}

function removeChange(deps: MembershipDeps, agentId: string, done: string): Change | null {
  const { api, detail, refresh } = deps;
  const index = detail.members.findIndex((m) => m.agent_id === agentId);
  const before = detail.members[index];
  if (!before) return null;
  return {
    key: agentId,
    apply: withoutMember(agentId),
    undo: insertMember(before, index),
    call: async () => {
      await api.removeRoomMember(detail.id, agentId);
      // The Platform may have promoted a new lead and bumped the version: show the room it keeps.
      refresh();
    },
    done,
    goneOn404: true,
  };
}

function addChange(deps: MembershipDeps, agentId: string, done: string): Change | null {
  const { api, detail, refresh } = deps;
  if (memberOf(detail, agentId)) return null;
  const placeholder: RoomMember = {
    room_id: detail.id,
    agent_id: agentId,
    wake: 'mention',
    joined_at: new Date().toISOString(),
  };
  return {
    key: agentId,
    apply: insertMember(placeholder, detail.members.length),
    undo: withoutMember(agentId),
    call: async () => {
      const joined = await api.putRoomMember(detail.id, agentId, 'mention');
      // The Platform may have filled the lead and bumped the version: show the room it keeps.
      refresh();
      return withMember(agentId, joined);
    },
    done,
    goneOn404: false,
  };
}

function leadChange(
  deps: MembershipDeps,
  agentId: string | null,
  handle: (agentId: string) => string,
): Change | null {
  const { api, detail, onRoomChange } = deps;
  const before = detail.lead_agent_id;
  if (before === agentId) return null;
  const restore: Update = (d) => ({
    ...d,
    lead_agent_id: d.lead_agent_id === agentId ? before : d.lead_agent_id,
  });
  return {
    key: agentId ?? before ?? '',
    apply: (d) => ({ ...d, lead_agent_id: agentId }),
    undo: restore,
    call: async () => {
      const room = await api.updateRoom(detail.id, detail.version, { lead_agent_id: agentId });
      onRoomChange?.(room);
      return (d) => ({ ...d, version: room.version, lead_agent_id: room.lead_agent_id });
    },
    done: agentId === null ? 'Lead cleared' : `${handle(agentId)} is now the lead`,
    goneOn404: false,
  };
}
