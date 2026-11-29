import { describe, expect, it } from 'vitest';
import { A, dbUrl, PG_UNIQUE_VIOLATION, randomUlid } from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';
import {
  DONE,
  OTHER,
  OWNER,
  PG_NOT_NULL_VIOLATION,
  SHA,
  THIRD,
  accessRow,
  addItem,
  countOf,
  expectConstraint,
  expectInsertRefused,
  factRow,
  insert,
  itemRow,
  refOk,
  type Row,
} from './__fixtures__/work-item.js';

/** Every character a title or claim must not hold, besides being 1 to N characters long. */
const BREAKS: [string, string][] = [
  ['LF', '\n'],
  ['CR', '\r'],
  ['VT', '\v'],
  ['FF', '\f'],
  ['NEL (U+0085)', '\u0085'],
  ['LINE SEPARATOR (U+2028)', '\u2028'],
  ['PARAGRAPH SEPARATOR (U+2029)', '\u2029'],
];

describe.skipIf(!dbUrl)('runtime work-item store (0260, integration)', () => {
  it('accepts a minimal item with its defaults and refuses NULL in the required columns', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const id = await addItem(c, A);
      const res = await c.query('SELECT * FROM runtime.work_item WHERE id = $1', [id]);
      expect(res.rows[0]).toMatchObject({
        state: 'open',
        tainted: false,
        rev: 1,
        assigner_agent_id: null,
        waiting_on_agent_id: null,
        ref_kind: null,
        done_at: null,
      });
      for (const col of ['title', 'state', 'owner_agent_id', 'tainted', 'rev']) {
        await expectInsertRefused(
          c,
          'work_item',
          itemRow(A, { [col]: null }),
          PG_NOT_NULL_VIOLATION,
        );
      }
    });
  });

  it('checks the title: 1 to 200 characters, no line break', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      await addItem(c, A, { title: 'x' });
      await addItem(c, A, { title: 'x'.repeat(200) });
      for (const title of ['', 'x'.repeat(201), 'a\nb', 'a\rb', 'a\r\nb']) {
        await expectConstraint(c, 'work_item', itemRow(A, { title }), 'work_item_title_ck');
      }
    });
  });

  it.each(BREAKS)('refuses %s in the title', async (_name, ch) => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      for (const title of [`a${ch}b`, `${ch}a`, `a${ch}`]) {
        await expectConstraint(c, 'work_item', itemRow(A, { title }), 'work_item_title_ck');
      }
    });
  });

  it('accepts a title with a tab, spaces, a no-break space, accents and CJK', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      await addItem(c, A, { title: 'Fix\tthe  parser\u00a0é 日本語 \u2027' });
    });
  });

  it('checks the state', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      for (const state of ['open', 'in_progress', 'waiting', 'blocked']) {
        await addItem(c, A, { state });
      }
      await addItem(c, A, { state: 'done', done_at: new Date() });
      await expectConstraint(c, 'work_item', itemRow(A, { state: 'closed' }), 'work_item_state_ck');
      await expectConstraint(c, 'work_item', itemRow(A, { state: 'DONE' }), 'work_item_state_ck');
    });
  });

  it('allows waiting_on_agent_id only in waiting or blocked and never the owner', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      await addItem(c, A, { state: 'waiting', waiting_on_agent_id: OTHER });
      await addItem(c, A, { state: 'blocked', waiting_on_agent_id: OTHER });
      await addItem(c, A, { state: 'waiting' });
      for (const state of ['open', 'in_progress']) {
        const row = itemRow(A, { state, waiting_on_agent_id: OTHER });
        await expectConstraint(c, 'work_item', row, 'work_item_waiting_state_ck');
      }
      const done = itemRow(A, { ...DONE(), waiting_on_agent_id: OTHER });
      await expectConstraint(c, 'work_item', done, 'work_item_waiting_state_ck');
      const self = itemRow(A, { state: 'waiting', waiting_on_agent_id: OWNER });
      await expectConstraint(c, 'work_item', self, 'work_item_waiting_not_owner_ck');
    });
  });

  it('refuses an assigner equal to the owner and accepts none or another agent', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      await addItem(c, A, { assigner_agent_id: OTHER });
      await addItem(c, A, { assigner_agent_id: null });
      const row = itemRow(A, { assigner_agent_id: OWNER });
      await expectConstraint(c, 'work_item', row, 'work_item_assigner_not_owner_ck');
    });
  });

  it('keeps the pinned ref columns together, valid and from a known source', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const ref = { ref_kind: 'git_commit', ref_value: SHA };
      await addItem(c, A, { ...ref, ref_source: 'self' });
      await addItem(c, A, { ...ref, ref_source: 'runtime' });
      const bad: [Row, string][] = [
        // A kind with no value also fails work_ref_ok, and that name sorts first.
        [{ ref_kind: 'git_commit', ref_source: 'self' }, 'work_item_ref_ok_ck'],
        // PostgreSQL reports the first failing CHECK by name: here the source pair, not the value pair.
        [{ ref_value: SHA, ref_source: 'self' }, 'work_item_ref_source_ck'],
        [{ ref_source: 'self' }, 'work_item_ref_source_ck'],
        [{ ...ref }, 'work_item_ref_source_ck'],
        [{ ...ref, ref_source: 'relayed' }, 'work_item_ref_source_values_ck'],
        [{ ...ref, ref_source: 'agent' }, 'work_item_ref_source_values_ck'],
        [
          { ref_kind: 'git_commit', ref_value: 'A'.repeat(40), ref_source: 'self' },
          'work_item_ref_ok_ck',
        ],
        [
          { ref_kind: 'git_commit', ref_value: 'a'.repeat(39), ref_source: 'self' },
          'work_item_ref_ok_ck',
        ],
        [{ ref_kind: 'branch', ref_value: 'main', ref_source: 'self' }, 'work_item_ref_ok_ck'],
      ];
      for (const [extra, constraint] of bad) {
        await expectConstraint(c, 'work_item', itemRow(A, extra), constraint);
      }
      // The value pair is declared too, though every row it refuses also fails another CHECK.
      const declared = await c.query(
        "SELECT 1 FROM pg_constraint WHERE conname = 'work_item_ref_value_ck' AND contype = 'c'",
      );
      expect(declared.rowCount).toBe(1);
    });
  });

  it('requires rev >= 1', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      await addItem(c, A, { rev: 1 });
      await addItem(c, A, { rev: 7 });
      for (const rev of [0, -1]) {
        await expectConstraint(c, 'work_item', itemRow(A, { rev }), 'work_item_rev_ck');
      }
    });
  });

  it('ties state done to done_at in both directions', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      await addItem(c, A, { ...DONE(), done_by_agent_id: THIRD });
      await expectConstraint(c, 'work_item', itemRow(A, { state: 'done' }), 'work_item_done_at_ck');
      for (const state of ['open', 'waiting']) {
        const row = itemRow(A, { state, done_at: new Date() });
        await expectConstraint(c, 'work_item', row, 'work_item_done_at_ck');
      }
    });
  });

  describe('work_ref_ok', () => {
    it('accepts a 40-character lowercase hex git_commit only', async () => {
      await planTx(async (c) => {
        expect(await refOk(c, 'git_commit', SHA)).toBe(true);
        expect(await refOk(c, 'git_commit', '0123456789abcdef0123456789abcdef01234567')).toBe(true);
        for (const value of [
          'a'.repeat(39),
          'a'.repeat(41),
          'A'.repeat(40),
          `${'a'.repeat(39)}g`,
          `${SHA}\n`,
          `\n${SHA}`,
          '',
        ]) {
          expect(await refOk(c, 'git_commit', value)).toBe(false);
        }
      });
    });

    it('refuses other kinds, a value over 200 characters and NULL, never returning NULL', async () => {
      await planTx(async (c) => {
        expect(await refOk(c, 'branch', 'main')).toBe(false);
        expect(await refOk(c, 'GIT_COMMIT', SHA)).toBe(false);
        expect(await refOk(c, '', SHA)).toBe(false);
        expect(await refOk(c, 'git_commit', 'a'.repeat(201))).toBe(false);
        expect(await refOk(c, 'other', 'v'.repeat(201))).toBe(false);
        expect(await refOk(c, null, SHA)).toBe(false);
        expect(await refOk(c, 'git_commit', null)).toBe(false);
        expect(await refOk(c, null, null)).toBe(false);
      });
    });
  });

  it('keeps one access row per agent per item and checks via', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const item = await addItem(c, A);
      for (const via of ['handoff', 'channel', 'waiting_on']) {
        await insert(c, 'work_item_access', accessRow(A, item, { agent_id: randomUlid(), via }));
      }
      await insert(c, 'work_item_access', accessRow(A, item, { granted_by_agent_id: OWNER }));
      await expectInsertRefused(
        c,
        'work_item_access',
        accessRow(A, item, { via: 'channel' }),
        PG_UNIQUE_VIOLATION,
      );
      const row = accessRow(A, item, { agent_id: randomUlid(), via: 'owner' });
      await expectConstraint(c, 'work_item_access', row, 'work_item_access_via_ck');
      await expectInsertRefused(
        c,
        'work_item_access',
        accessRow(A, item, { agent_id: null }),
        PG_NOT_NULL_VIOLATION,
      );
      await expectInsertRefused(
        c,
        'work_item_access',
        accessRow(A, item, { via: null }),
        PG_NOT_NULL_VIOLATION,
      );
    });
  });

  it('checks the fact claim: 1 to 300 characters, no line break', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const item = await addItem(c, A);
      await insert(c, 'work_item_fact', factRow(A, item, { claim: 'x' }));
      await insert(c, 'work_item_fact', factRow(A, item, { claim: 'y'.repeat(300) }));
      for (const claim of ['', 'z'.repeat(301), 'a\nb', 'a\rb']) {
        await expectConstraint(
          c,
          'work_item_fact',
          factRow(A, item, { claim }),
          'work_item_fact_claim_ck',
        );
      }
    });
  });

  it.each(BREAKS)('refuses %s in the fact claim', async (_name, ch) => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const item = await addItem(c, A);
      for (const claim of [`a${ch}b`, `${ch}a`, `a${ch}`]) {
        const row = factRow(A, item, { claim });
        await expectConstraint(c, 'work_item_fact', row, 'work_item_fact_claim_ck');
      }
    });
  });

  it('accepts a claim with a tab, spaces, a no-break space, accents and CJK', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const item = await addItem(c, A);
      const claim = 'Passes\tin  CI\u00a0é 日本語 \u2027';
      await insert(c, 'work_item_fact', factRow(A, item, { claim }));
    });
  });

  it('checks the fact source and ties relayed_from_agent_id to relayed', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const item = await addItem(c, A);
      await insert(c, 'work_item_fact', factRow(A, item, { claim: 'self', source: 'self' }));
      await insert(c, 'work_item_fact', factRow(A, item, { claim: 'rt', source: 'runtime' }));
      const relayed = { claim: 'rel', source: 'relayed', relayed_from_agent_id: OTHER };
      await insert(c, 'work_item_fact', factRow(A, item, relayed));
      const bad: [Row, string][] = [
        [{ source: 'agent' }, 'work_item_fact_source_ck'],
        [{ source: 'relayed' }, 'work_item_fact_relayed_ck'],
        [{ source: 'self', relayed_from_agent_id: OTHER }, 'work_item_fact_relayed_ck'],
        [{ source: 'runtime', relayed_from_agent_id: OTHER }, 'work_item_fact_relayed_ck'],
      ];
      for (const [extra, constraint] of bad) {
        await expectConstraint(c, 'work_item_fact', factRow(A, item, extra), constraint);
      }
    });
  });

  it('keeps the fact ref columns together and valid', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const item = await addItem(c, A);
      await insert(
        c,
        'work_item_fact',
        factRow(A, item, { ref_kind: 'git_commit', ref_value: SHA }),
      );
      const bad: [Row, string][] = [
        // A kind with no value also fails work_ref_ok, and that name sorts first.
        [{ ref_kind: 'git_commit' }, 'work_item_fact_ref_ok_ck'],
        [{ ref_value: SHA }, 'work_item_fact_ref_pair_ck'],
        [{ ref_kind: 'git_commit', ref_value: 'nothex' }, 'work_item_fact_ref_ok_ck'],
        [{ ref_kind: 'tag', ref_value: 'v1' }, 'work_item_fact_ref_ok_ck'],
      ];
      for (const [extra, constraint] of bad) {
        await expectConstraint(
          c,
          'work_item_fact',
          factRow(A, item, { claim: 'c2', ...extra }),
          constraint,
        );
      }
    });
  });

  it('dedupes a fact by item, observer, claim and ref, and keeps different ones', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const item = await addItem(c, A);
      const other = await addItem(c, A);
      const ref = { ref_kind: 'git_commit', ref_value: SHA };
      await insert(c, 'work_item_fact', factRow(A, item));
      await expectInsertRefused(c, 'work_item_fact', factRow(A, item), PG_UNIQUE_VIOLATION);
      // The taint does not make a fact different; the source does (0263).
      const again = factRow(A, item, { tainted: true });
      await expectInsertRefused(c, 'work_item_fact', again, PG_UNIQUE_VIOLATION);
      await insert(c, 'work_item_fact', factRow(A, item, { source: 'runtime' }));
      await insert(
        c,
        'work_item_fact',
        factRow(A, item, { source: 'relayed', relayed_from_agent_id: THIRD }),
      );
      await insert(c, 'work_item_fact', factRow(A, item, ref));
      await expectInsertRefused(c, 'work_item_fact', factRow(A, item, ref), PG_UNIQUE_VIOLATION);
      await insert(c, 'work_item_fact', factRow(A, item, { observer_agent_id: OTHER }));
      await insert(c, 'work_item_fact', factRow(A, item, { claim: 'A different claim.' }));
      await insert(
        c,
        'work_item_fact',
        factRow(A, item, { ref_kind: 'git_commit', ref_value: 'b'.repeat(40) }),
      );
      await insert(c, 'work_item_fact', factRow(A, other));
      expect(await countOf(c, 'work_item_fact', item)).toBe(7);
    });
  });

  it('defaults tainted to false and refuses an explicit NULL on item and fact', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const item = await addItem(c, A);
      const fact = factRow(A, item);
      await insert(c, 'work_item_fact', fact);
      const res = await c.query('SELECT tainted FROM runtime.work_item_fact WHERE id = $1', [
        fact['id'],
      ]);
      expect(res.rows).toEqual([{ tainted: false }]);
      await expectInsertRefused(
        c,
        'work_item_fact',
        factRow(A, item, { claim: 'n', tainted: null }),
        PG_NOT_NULL_VIOLATION,
      );
    });
  });
});
