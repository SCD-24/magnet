import type { AgentMarkState } from '../AgentMark';
import { basePose } from './pose';
import { DONE_TURN_S, noise, statePose, type PoseInput } from './poseStates';

const STATES: AgentMarkState[] = ['idle', 'thinking', 'working', 'waiting', 'blocked', 'done'];
const SEED = 42;

const at = (state: AgentMarkState, over: Partial<PoseInput> = {}) =>
  statePose({ state, time: 1.5, stateAge: 1.5, seed: SEED, reducedMotion: false, ...over });

describe('statePose', () => {
  it('gives each of the six states a distinct pose at a fixed time', () => {
    const poses = STATES.map((state) => JSON.stringify(at(state)));
    expect(new Set(poses).size).toBe(STATES.length);
  });

  it('is deterministic for (state, time, seed) and differs by seed', () => {
    for (const state of STATES) expect(at(state)).toEqual(at(state));
    expect(at('idle', { seed: SEED + 1 })).not.toEqual(at('idle'));
  });

  it('holds a time-independent pose per state under reduced motion', () => {
    for (const state of STATES) {
      const early = at(state, { reducedMotion: true, time: 0, stateAge: 0 });
      const late = at(state, { reducedMotion: true, time: 123.4, stateAge: 50 });
      expect(late).toEqual(early);
    }
    expect(at('blocked', { reducedMotion: true }).marks).toEqual({ dots: 0, bang: 1 });
    expect(at('thinking', { reducedMotion: true }).marks).toEqual({ dots: 1, bang: 0 });
    expect(at('idle', { reducedMotion: true })).toEqual(basePose());
  });

  it('plays one done celebration, then holds rest', () => {
    const time = 20;
    const mid = at('done', { time, stateAge: DONE_TURN_S / 2 });
    const justAfter = at('done', { time, stateAge: DONE_TURN_S });
    const muchLater = at('done', { time, stateAge: DONE_TURN_S * 10 });
    expect(mid).not.toEqual(justAfter);
    expect(muchLater).toEqual(justAfter);
  });
});

describe('noise', () => {
  it('stays in [0, 1)', () => {
    for (let n = 0; n < 200; n++) {
      const v = noise(SEED, n);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});
