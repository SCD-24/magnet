import { parseSecretWhere } from './secretWhere';

const line = (over: Record<string, unknown> = {}) => ({
  kind: 'shared',
  id: 'vm1',
  agentIds: ['A1'],
  state: 'attached',
  rootNow: false,
  rootBefore: false,
  ...over,
});

describe('parseSecretWhere', () => {
  it('reads each secret by id', () => {
    const map = parseSecretWhere({
      secrets: [{ id: 's1', secretState: 'ok', computers: [line({ rootNow: true })] }],
    });
    expect(map.s1).toEqual({
      secretState: 'ok',
      computers: [
        {
          kind: 'shared',
          id: 'vm1',
          agentIds: ['A1'],
          state: 'attached',
          rootNow: true,
          rootBefore: false,
        },
      ],
    });
  });

  it.each([
    ['an unknown state', line({ state: 'quantum' })],
    ['a missing state', line({ state: undefined })],
    ['a state that is not text', line({ state: 7 })],
    ['a known state on an unknown kind of computer', line({ kind: 'cloud' })],
  ])('turns %s into unknown, never attached', (_name, computer) => {
    const map = parseSecretWhere({
      secrets: [{ id: 's1', secretState: 'ok', computers: [computer] }],
    });
    expect(map.s1?.computers[0]?.state).toBe('unknown');
  });

  it('keeps every state code the server may send', () => {
    const states = [
      'attached',
      'withheld_shared_computer',
      'needs_window',
      'secret_not_attached_to_you',
    ];
    const map = parseSecretWhere({
      secrets: [{ id: 's1', secretState: 'ok', computers: states.map((state) => line({ state })) }],
    });
    expect(map.s1?.computers.map((c) => c.state)).toEqual(states);
  });

  it('reads a root flag only when it is a real boolean; anything else is unknown, not false', () => {
    const map = parseSecretWhere({
      secrets: [
        { id: 's1', secretState: 'ok', computers: [line({ rootNow: 'yes', rootBefore: 1 })] },
      ],
    });
    expect(map.s1?.computers[0]).toMatchObject({ rootNow: 'unknown', rootBefore: 'unknown' });
  });

  it('keeps an explicit false and treats a missing flag as unknown', () => {
    const withoutNow = { ...line({ rootBefore: false }), rootNow: undefined };
    const map = parseSecretWhere({
      secrets: [{ id: 's1', secretState: 'ok', computers: [withoutNow] }],
    });
    expect(map.s1?.computers[0]).toMatchObject({ rootNow: 'unknown', rootBefore: false });
  });

  it('turns an unknown secretState into unknown and drops non-text agent ids', () => {
    const map = parseSecretWhere({
      secrets: [
        { id: 's1', secretState: 'fine', computers: [line({ agentIds: ['A1', 4, null] })] },
      ],
    });
    expect(map.s1?.secretState).toBe('unknown');
    expect(map.s1?.computers[0]?.agentIds).toEqual(['A1']);
  });

  it('reads no_agents_ticked', () => {
    const map = parseSecretWhere({
      secrets: [{ id: 's1', secretState: 'no_agents_ticked', computers: [] }],
    });
    expect(map.s1?.secretState).toBe('no_agents_ticked');
  });

  it.each([[null], [[]], [{}], [{ secrets: 'x' }], ['text']])('refuses the body %j', (body) => {
    expect(() => parseSecretWhere(body)).toThrow();
  });
});
