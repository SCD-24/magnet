import { dismissTeammateNudge, teammateNudgeDismissed, teammateNudgeKey } from './nudges';

beforeEach(() => window.localStorage.clear());
afterEach(() => jest.restoreAllMocks());

describe('teammate nudge memory', () => {
  it('is not dismissed by default, and dismissal is stored per user', () => {
    expect(teammateNudgeDismissed('ann')).toBe(false);
    dismissTeammateNudge('ann');
    expect(window.localStorage.getItem('magnet.nudge.teammate.ann')).toBe('dismissed');
    expect(teammateNudgeKey('ann')).toBe('magnet.nudge.teammate.ann');
    expect(teammateNudgeDismissed('ann')).toBe(true);
    expect(teammateNudgeDismissed('bob')).toBe(false);
  });

  it('treats any other stored value as not dismissed', () => {
    window.localStorage.setItem(teammateNudgeKey('ann'), '{not json');
    expect(teammateNudgeDismissed('ann')).toBe(false);
  });

  it('swallows unavailable storage on read and write', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(teammateNudgeDismissed('ann')).toBe(false);
    expect(() => dismissTeammateNudge('ann')).not.toThrow();
  });
});
