import {
  detail,
  dismissAway,
  getAway,
  headline,
  markOpenChat,
  MAX_AWAY_NOTICES,
  publishAway,
  resetAway,
  setChatCovered,
  watching,
  type AwayOutcome,
} from './awayNotice';

const outcome = (over: Partial<AwayOutcome> = {}): AwayOutcome => ({
  kind: 'fork',
  failed: false,
  title: 'Plan B',
  source: 'Plan',
  link: { agentId: 'A1', threadId: 'T2', messageId: '' },
  ...over,
});

afterEach(resetAway);

describe('away notice copy', () => {
  it('names the new chat and where it came from', () => {
    expect(headline(outcome())).toBe('\u201CPlan B\u201D is ready.');
    expect(detail(outcome())).toBe('Forked from \u201CPlan\u201D.');
    expect(detail(outcome({ kind: 'rewind' }))).toBe('Rewound from \u201CPlan\u201D.');
  });

  it('never shows empty quotes and drops the source line when it has no title', () => {
    expect(headline(outcome({ title: '' }))).toBe('\u201CNew chat\u201D is ready.');
    expect(detail(outcome({ source: '' }))).toBe('');
  });

  it('says a failure changed nothing', () => {
    const failed = outcome({ failed: true, kind: 'rewind', title: 'Plan' });
    expect(headline(failed)).toBe('Couldn\u2019t rewind \u201CPlan\u201D.');
    expect(detail(failed)).toBe('Nothing was changed. Open the chat to try again.');
  });
});

describe('away notice store', () => {
  it('shows the newest first and at most three', () => {
    for (let n = 1; n <= MAX_AWAY_NOTICES + 1; n += 1) {
      const link = { agentId: 'A1', threadId: 'T' + n, messageId: '' };
      publishAway(outcome({ title: 'C' + n, link }));
    }
    expect(getAway().notices.map((notice) => notice.title)).toEqual(['C4', 'C3', 'C2']);
  });

  it('announces the latest notice in the live region text', () => {
    publishAway(outcome());
    expect(getAway().announcement).toBe(
      'New chat \u201CPlan B\u201D is ready, forked from \u201CPlan\u201D.',
    );
    publishAway(outcome({ failed: true, kind: 'rewind', title: 'Plan' }));
    expect(getAway().announcement).toBe(
      'Couldn\u2019t rewind \u201CPlan\u201D. Nothing was changed.',
    );
  });

  it('removes a notice when its chat is opened any other way', () => {
    publishAway(outcome());
    publishAway(outcome({ link: { agentId: 'A1', threadId: 'T3', messageId: '' } }));
    markOpenChat('T2');
    expect(getAway().notices.map((notice) => notice.link.threadId)).toEqual(['T3']);
  });

  it('clears the announcement when an opened chat removes a notice', () => {
    publishAway(outcome());
    expect(getAway().announcement).not.toBe('');
    markOpenChat('T2');
    expect(getAway().announcement).toBe('');
  });

  it('keeps the announcement when an opened chat matches no notice', () => {
    publishAway(outcome());
    const announcement = getAway().announcement;
    markOpenChat('T9');
    expect(getAway().announcement).toBe(announcement);
  });

  it('shows no notice for the chat that is already open, unless a page covers it', () => {
    markOpenChat('T2');
    publishAway(outcome());
    expect(getAway().notices).toHaveLength(0);
    setChatCovered(true);
    publishAway(outcome());
    expect(getAway().notices).toHaveLength(1);
    setChatCovered(false);
    expect(getAway().notices).toHaveLength(0);
  });

  it('dismisses one notice and ignores an unknown id', () => {
    publishAway(outcome());
    const before = getAway();
    dismissAway(999);
    expect(getAway()).toBe(before);
    dismissAway(before.notices[0]?.id ?? 0);
    expect(getAway().notices).toHaveLength(0);
  });

  it('counts the user as watching only in the open chat with no page over it', () => {
    expect(watching(() => true)).toBe(true);
    expect(watching(() => false)).toBe(false);
    setChatCovered(true);
    expect(watching(() => true)).toBe(false);
  });
});
