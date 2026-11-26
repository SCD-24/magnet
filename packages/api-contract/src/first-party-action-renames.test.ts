import { describe, expect, it } from 'vitest';
import {
  FIRST_PARTY_ACTION_RENAMES,
  renameFirstPartyActions,
  type FirstPartyActionRenames,
} from './first-party-action-renames.js';
import {
  FIRST_PARTY_ACTIONS_EVER,
  type FirstPartyActionsEver,
} from './first-party-actions-ever.js';
import { FIRST_PARTY_TOOL_SEEDS } from './first-party-tools.js';
import { TOOL_RISKS } from './tool-catalog.js';

const seedRisks = (id: string): Record<string, string> =>
  FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === id)?.riskClasses ?? {};
const known = (id: string): string[] => Object.keys(seedRisks(id));
const rank = (risk: string): number => TOOL_RISKS.indexOf(risk as never);

/**
 * Everything wrong with a rename map: the guard of #835 plus the two gaps of #841. G2: an old
 * name must be one the tool once had (a typo in a `to: null` entry would otherwise pass) and no
 * longer has. G1: the stored `risk` must be the old action's class, and the new action must not
 * be riskier, so a rename cannot widen what a stored spec grants.
 * @param renames - the map to check.
 * @param ever - every action each tool ever had, with its risk class.
 * @returns one message per problem; empty when the map is sound.
 */
function problems(renames: FirstPartyActionRenames, ever: FirstPartyActionsEver): string[] {
  const out: string[] = [];
  for (const [toolId, forTool] of Object.entries(renames)) {
    if (!FIRST_PARTY_TOOL_SEEDS.some((s) => s.id === toolId)) out.push(`${toolId}: not a tool`);
    for (const [oldName, { to, risk }] of Object.entries(forTool)) {
      const at = `${toolId}:${oldName}`;
      const was = Object.hasOwn(ever[toolId] ?? {}, oldName) ? ever[toolId]?.[oldName] : undefined;
      if (was === undefined) out.push(`${at}: never existed (not in FIRST_PARTY_ACTIONS_EVER)`);
      else if (was !== risk) out.push(`${at}: risk ${risk} but it was ${was}`);
      if (known(toolId).includes(oldName)) out.push(`${at}: still a current action`);
      if (to === null) continue;
      if (!known(toolId).includes(to)) out.push(`${at}: target ${to} is not a current action`);
      else if (rank(seedRisks(toolId)[to] ?? '') > rank(risk)) {
        out.push(`${at}: target ${to} is riskier (${seedRisks(toolId)[to]}) than ${risk}`);
      }
    }
  }
  return out;
}

describe('FIRST_PARTY_ACTIONS_EVER (#841)', () => {
  it('holds every current seed action, so it must grow with the seeds', () => {
    for (const seed of FIRST_PARTY_TOOL_SEEDS) {
      for (const action of known(seed.id)) {
        expect(
          FIRST_PARTY_ACTIONS_EVER[seed.id],
          `${seed.id}:${action} is in the seeds but not in FIRST_PARTY_ACTIONS_EVER`,
        ).toHaveProperty(action);
      }
    }
  });

  it('records for every current seed action the risk class the seed gives it now (#952)', () => {
    // A risk raise, or a removed name that a later seed reuses with a riskier class, would let a
    // stored spec that names the action pick up a grant that was never approved at that risk.
    // Do not edit the recorded class to make this pass: give the new action a new name.
    for (const seed of FIRST_PARTY_TOOL_SEEDS) {
      for (const [action, risk] of Object.entries(seedRisks(seed.id))) {
        const recorded = Object.hasOwn(FIRST_PARTY_ACTIONS_EVER[seed.id] ?? {}, action)
          ? FIRST_PARTY_ACTIONS_EVER[seed.id]?.[action]
          : undefined;
        expect(
          recorded,
          `${seed.id}:${action} is ${risk} in the seeds but FIRST_PARTY_ACTIONS_EVER records ${String(recorded)}: a risk change or a reused action name needs a review and a new action name`,
        ).toBe(risk);
      }
    }
  });

  it('names only first-party tools, and every class is a known risk', () => {
    const ids = FIRST_PARTY_TOOL_SEEDS.map((s) => s.id);
    for (const [toolId, actions] of Object.entries(FIRST_PARTY_ACTIONS_EVER)) {
      expect(ids).toContain(toolId);
      for (const risk of Object.values(actions)) expect(TOOL_RISKS).toContain(risk);
    }
  });

  it('still holds an action that left the seeds, unless it was renamed or removed on the map', () => {
    for (const [toolId, actions] of Object.entries(FIRST_PARTY_ACTIONS_EVER)) {
      for (const action of Object.keys(actions)) {
        if (known(toolId).includes(action)) continue;
        expect(
          Object.hasOwn(FIRST_PARTY_ACTION_RENAMES[toolId] ?? {}, action),
          `${toolId}:${action} left the seeds without an entry in FIRST_PARTY_ACTION_RENAMES`,
        ).toBe(true);
      }
    }
  });
});

/**
 * The shapes tool-mcp-registry gives non-first-party tool ids: a user tool id is a ULID
 * (`newUlid`, admin-common.ts), an MCP tool id is `mcp_<server ULID>_<name>` (`mcpToolId`,
 * mcp-introspector.ts). Its tests pin both shapes to the same patterns.
 */
const USER_TOOL_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const MCP_TOOL_ID_PREFIX = 'mcp_';

describe('first-party ids against user and MCP tool ids (#861)', () => {
  // The rename map and the audit of #841 key on the tool id, and a grant and a tool_ref scope an
  // action by its tool id, so a user or MCP action can share a first-party action's name. What
  // must never meet is the tool id itself: a first-party id that a user or MCP tool could also
  // get would let the rename map, the first-party sync or the first-party audit act on it.
  const ids = new Set([
    ...FIRST_PARTY_TOOL_SEEDS.map((s) => s.id),
    ...Object.keys(FIRST_PARTY_ACTIONS_EVER),
    ...Object.keys(FIRST_PARTY_ACTION_RENAMES),
  ]);

  it('no first-party id, current, ever or in the rename map, has a user or MCP tool id shape', () => {
    expect(ids.size).toBeGreaterThan(0);
    for (const id of ids) {
      expect(USER_TOOL_ID.test(id), `${id} has the shape of a user tool id`).toBe(false);
      expect(
        id.toLowerCase().startsWith(MCP_TOOL_ID_PREFIX),
        `${id} has the prefix of an MCP tool id`,
      ).toBe(false);
    }
  });

  it('the shape check catches the ids it is meant to', () => {
    expect(USER_TOOL_ID.test('01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe(true);
    expect(`mcp_01ARZ3NDEKTSV4RRFFQ69G5FAV_search`.startsWith(MCP_TOOL_ID_PREFIX)).toBe(true);
    expect(USER_TOOL_ID.test('files')).toBe(false);
  });
});

describe('FIRST_PARTY_ACTION_RENAMES (#835, #841)', () => {
  it('has no problem: old names existed and are gone, targets are current and not riskier', () => {
    expect(problems(FIRST_PARTY_ACTION_RENAMES, FIRST_PARTY_ACTIONS_EVER)).toEqual([]);
  });

  describe('the check itself', () => {
    // A frozen history in which `files:peek` and `files:fetchall` once existed.
    const ever: FirstPartyActionsEver = {
      ...FIRST_PARTY_ACTIONS_EVER,
      files: {
        ...FIRST_PARTY_ACTIONS_EVER['files'],
        peek: 'read',
        wipe: 'write-irreversible',
      },
    };

    it('accepts a rename to an action of the same or a lower risk, and a removal', () => {
      expect(
        problems(
          {
            files: {
              peek: { to: 'read', risk: 'read' },
              wipe: { to: 'write', risk: 'write-irreversible' },
            },
          },
          ever,
        ),
      ).toEqual([]);
      expect(problems({ files: { peek: { to: null, risk: 'read' } } }, ever)).toEqual([]);
    });

    it('G1: rejects a rename that points at a riskier action', () => {
      const found = problems({ files: { peek: { to: 'delete', risk: 'read' } } }, ever);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(/files:peek: target delete is riskier/);
    });

    it('G1: rejects an entry whose stored risk is not the old action’s class', () => {
      const found = problems({ files: { wipe: { to: 'read', risk: 'read' } } }, ever);
      expect(found).toEqual(['files:wipe: risk read but it was write-irreversible']);
      // Understating the risk is how a riskier target would slip past the rank check.
      expect(
        problems({ files: { peek: { to: 'delete', risk: 'write-irreversible' } } }, ever),
      ).toEqual(['files:peek: risk write-irreversible but it was read']);
    });

    it('G2: rejects a mistyped old name, also for a removal', () => {
      expect(problems({ files: { pek: { to: null, risk: 'read' } } }, ever)).toEqual([
        'files:pek: never existed (not in FIRST_PARTY_ACTIONS_EVER)',
      ]);
      const proto = Object.fromEntries([['constructor', { to: null, risk: 'read' as const }]]);
      expect(problems({ files: proto }, ever)).toEqual([
        'files:constructor: never existed (not in FIRST_PARTY_ACTIONS_EVER)',
      ]);
    });

    it('rejects an old name that is still current, an unknown target and an unknown tool', () => {
      expect(problems({ files: { read: { to: 'list', risk: 'read' } } }, ever)).toEqual([
        'files:read: still a current action',
      ]);
      expect(problems({ files: { peek: { to: 'nope', risk: 'read' } } }, ever)).toEqual([
        'files:peek: target nope is not a current action',
      ]);
      expect(problems({ ghost: { peek: { to: null, risk: 'read' } } }, ever)).toContain(
        'ghost: not a tool',
      );
    });
  });
});

describe('renameFirstPartyActions (#835)', () => {
  const renames: FirstPartyActionRenames = {
    files: {
      readfile: { to: 'read', risk: 'read' },
      gone: { to: null, risk: 'read' },
      list_all: { to: 'list', risk: 'read' },
    },
  };

  it('maps an old name to the new one and keeps the current names', () => {
    expect(renameFirstPartyActions('files', ['readfile', 'write'], renames)).toEqual([
      'read',
      'write',
    ]);
  });

  it('drops a removed action', () => {
    expect(renameFirstPartyActions('files', ['gone', 'write'], renames)).toEqual(['write']);
  });

  it('does not repeat an action when the old and the new name are both stored', () => {
    expect(
      renameFirstPartyActions('files', ['read', 'readfile', 'list_all', 'list'], renames),
    ).toEqual(['read', 'list']);
  });

  it('leaves another tool, an unknown action and the Object prototype alone', () => {
    expect(renameFirstPartyActions('web_fetch', ['readfile'], renames)).toEqual(['readfile']);
    expect(renameFirstPartyActions('files', ['typo', 'constructor'], renames)).toEqual([
      'typo',
      'constructor',
    ]);
    expect(renameFirstPartyActions('constructor', ['x'], renames)).toEqual(['x']);
  });

  it('is the identity while the shipped map is empty', () => {
    expect(renameFirstPartyActions('files', ['read', 'delete'])).toEqual(['read', 'delete']);
  });
});
