import type { Agent } from '../api';
import { addCandidates, emptyRoomView } from './emptyRoomModel';

const agent = (id: string, status = 'active'): Agent => ({ id, handle: id, status }) as Agent;
const [atlas, bea, cy] = [agent('atlas'), agent('bea'), agent('cy')];

describe('emptyRoomView', () => {
  it('names the lead and @everyone for a team with a lead', () => {
    const view = emptyRoomView({
      title: 'Ops',
      members: [atlas, bea],
      leadAgentId: 'atlas',
      archived: false,
    });
    expect(view.heading).toBe('Ops is ready');
    expect(view.body).toBe('Messages that name no one go to @atlas. @everyone asks all 2 members.');
    expect(view.chips).toEqual([
      '@atlas what should we tackle first?',
      '@everyone introduce yourselves in one line each.',
      '@atlas plan the first task and assign it to @bea.',
    ]);
  });

  it('offers the single-member chips and body for one member that leads', () => {
    const view = emptyRoomView({
      title: 'Ops',
      members: [atlas],
      leadAgentId: 'atlas',
      archived: false,
    });
    expect(view.body).toBe('Messages that name no one go to @atlas.');
    expect(view.chips).toEqual([
      '@atlas what can you help this room with?',
      '@atlas plan the first task.',
    ]);
  });

  it('says messages go to the only member when there is no lead', () => {
    const view = emptyRoomView({
      title: 'Ops',
      members: [atlas],
      leadAgentId: null,
      archived: false,
    });
    expect(view.body).toBe('Messages go to @atlas.');
  });

  it('asks to pick a lead for a team without one, and falls back to the first member', () => {
    const view = emptyRoomView({
      title: 'Ops',
      members: [atlas, bea],
      leadAgentId: null,
      archived: false,
    });
    expect(view.body).toBe('Pick a lead below, so messages that name no one have one answer.');
    expect(view.chips[0]).toBe('@atlas what should we tackle first?');
  });

  it('does not point at a Pick a lead prompt when the lead is archived (it only shows for no lead)', () => {
    const gone = agent('gone', 'archived');
    const view = emptyRoomView({
      title: 'Ops',
      members: [gone, bea, cy],
      leadAgentId: 'gone',
      archived: false,
    });
    expect(view.body).toBe('Messages that name no one have no one to answer. Name a member.');
    expect(view.body).not.toMatch(/Pick a lead/);
  });

  it('treats an archived lead as no usable lead and skips archived members', () => {
    const gone = agent('gone', 'archived');
    const view = emptyRoomView({
      title: 'Ops',
      members: [gone, bea, cy],
      leadAgentId: 'gone',
      archived: false,
    });
    expect(view.lead).toBeUndefined();
    expect(view.active.map((a) => a.id)).toEqual(['bea', 'cy']);
    expect(view.chips[2]).toBe('@bea plan the first task and assign it to @cy.');
  });

  it('has no chips and says so for no members', () => {
    const view = emptyRoomView({ title: 'Ops', members: [], leadAgentId: null, archived: false });
    expect(view.heading).toBe('Ops has no members');
    expect(view.body).toBe('Add an agent to start.');
    expect(view.chips).toEqual([]);
  });

  it('has no chips in an archived room', () => {
    const view = emptyRoomView({
      title: 'Ops',
      members: [atlas, bea],
      leadAgentId: 'atlas',
      archived: true,
    });
    expect(view.heading).toBe('Ops is archived');
    expect(view.body).toBe('It has no messages.');
    expect(view.chips).toEqual([]);
  });
});

describe('addCandidates', () => {
  it('lists active agents that are not members', () => {
    const list = addCandidates([atlas, bea, cy, agent('old', 'archived')], [atlas]);
    expect(list.map((a) => a.id)).toEqual(['bea', 'cy']);
  });
});
