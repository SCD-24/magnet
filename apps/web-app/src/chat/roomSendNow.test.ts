import type { Agent } from '../api';
import type { RoomDetail } from '../roomsApi';
import { initialChatState, type ChatState } from './chatTypes';
import { roomWakeTargets, targetedTaskIds } from './roomSendNow';

const AGENTS: Agent[] = [
  { id: 'A1', handle: '@atlas', status: 'active' },
  { id: 'A2', handle: 'bea', status: 'active' },
  { id: 'A3', handle: 'cy', status: 'active' },
];
const member = (agentId: string, wake = 'mention') => ({ room_id: 'R', agent_id: agentId, wake });
const room = (over: Partial<RoomDetail> = {}) =>
  ({
    id: 'R',
    archived_at: null,
    lead_agent_id: 'A1',
    members: [member('A1'), member('A2')],
    ...over,
  }) as RoomDetail;
const targets = (text: string, over?: Partial<RoomDetail>) =>
  roomWakeTargets(text, room(over), AGENTS);

describe('roomWakeTargets', () => {
  it.each([
    ['plain text wakes the lead', 'go on', ['A1']],
    ['the first named member wakes', '@bea then @atlas', ['A2']],
    ['@everyone wakes every member', '@everyone stop', ['A1', 'A2']],
    ['@here wakes nobody', '@here', []],
    ['a non-member falls back to the lead', '@cy help', ['A1']],
  ])('%s', (_name, text, expected) => {
    expect(targets(text)).toEqual(expected);
  });

  it('wakes nobody in a paused or archived room', () => {
    expect(targets('hi', { active_pause: { id: 'P', correlationId: 'P' } })).toEqual([]);
    expect(targets('hi', { archived_at: '2026-01-01T00:00:00Z' })).toEqual([]);
  });

  it('caps a lead-less room at the shared default', () => {
    const members = ['A1', 'A2', 'A3', 'A4'].map((id) => member(id));
    const over = { lead_agent_id: null, members } as Partial<RoomDetail>;
    expect(targets('hi', over)).toEqual(['A1', 'A2', 'A3']);
  });
});

describe('targetedTaskIds', () => {
  it('keeps the pending tasks of the targeted agents only', () => {
    const state: ChatState = {
      ...initialChatState,
      pending: ['T1', 'T2', 'T3'],
      owners: { T1: 'A1', T2: 'A2' },
    };
    expect(targetedTaskIds(state, ['A2'])).toEqual(['T2']);
    expect(targetedTaskIds(state, [])).toEqual([]);
  });
});
