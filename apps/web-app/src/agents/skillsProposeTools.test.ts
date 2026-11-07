import type { AgentToolGrant } from '@magnet/api-contract';
import { isProposeOn, withPropose } from './skillsProposeTools';

const WEB: AgentToolGrant = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };
const READ_ONLY: AgentToolGrant = { tool_id: 'skills', version: 1, actions: ['read'] };
const BOTH: AgentToolGrant = { tool_id: 'skills', version: 1, actions: ['read', 'propose'] };

describe('skillsProposeTools', () => {
  it('reads whether the skills grant has propose', () => {
    expect(isProposeOn([WEB, BOTH])).toBe(true);
    expect(isProposeOn([WEB, READ_ONLY])).toBe(false);
    expect(isProposeOn([WEB])).toBe(false);
  });

  it('adds the skills grant with read and propose when it is missing', () => {
    expect(withPropose([WEB], true)).toEqual([WEB, BOTH]);
  });

  it('adds propose to the existing skills grant, keeping its place and other grants', () => {
    expect(withPropose([READ_ONLY, WEB], true)).toEqual([BOTH, WEB]);
  });

  it('turning off removes only propose and keeps read', () => {
    expect(withPropose([WEB, BOTH], false)).toEqual([WEB, READ_ONLY]);
  });

  it('is idempotent and adds nothing when turning off without a skills grant', () => {
    expect(withPropose([WEB, BOTH], true)).toEqual([WEB, BOTH]);
    expect(withPropose([WEB, READ_ONLY], false)).toEqual([WEB, READ_ONLY]);
    expect(withPropose([WEB], false)).toEqual([WEB]);
  });
});
