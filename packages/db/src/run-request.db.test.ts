import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

describe.skipIf(!dbUrl)('policy.run_request (integration)', () => {
  it("policy.run_request returns only the calling tenant's user-started root goal, to policy_owner only (0230)", async () => {
    const task = `INSERT INTO runtime.task
      (id, owner_agent_id, user_id, mode, delegation_depth, requested_by, goal, status, routine_id, run_id,
       source_event_id, hop)
      VALUES ($1, $3, $2, 'normal', 0, $4, $5, 'running', $6, $7, $8, $9)`;
    const [rootRun, wokenRun, routineRun, otherRun, noGoalRun] = [
      fixture('RR1'),
      fixture('RR2'),
      fixture('RR3'),
      fixture('RR4'),
      fixture('RR5'),
    ];
    // Row: id, requested_by, goal, routine_id, run_id, source_event_id, hop (default 0), owner agent (default
    // the tenant). source_event_id is unique per owner, so a second task sourced by the run needs its own owner.
    const seed = async (c: pg.Client, user: string, rows: (string | number | null)[][]) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_owner');
      for (const row of rows) {
        const [id, requestedBy, goal, routine, run, source, hop, owner] = row;
        await c.query(task, [
          id,
          user,
          owner ?? user,
          requestedBy,
          goal,
          routine,
          run,
          source ?? null,
          hop ?? 0,
        ]);
      }
      await c.query('RESET ROLE');
    };
    const requestOf = async (c: pg.Client, user: string, run: string | null) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE policy_owner');
      const res = await c.query<{ r: string | null }>('SELECT policy.run_request($1) AS r', [run]);
      await c.query('RESET ROLE');
      return res.rows[0]?.r;
    };
    await inTx(async (c) => {
      await seed(c, A, [
        // Lower ids than the root: a later user task of the same run (another source event) and a
        // hop-1 task are never the original request, so the lowest id alone does not make a root.
        [fixture('RS1'), 'user', 'later user request', null, rootRun, fixture('RSE')],
        [fixture('RS2'), 'user', 'hop 1 request', null, rootRun, rootRun, 1, fixture('RSV')],
        [fixture('RT1'), 'user', 'original request', null, rootRun, rootRun],
        // A task the root woke in the same run carries its own goal, which is not the request.
        [fixture('RT2'), 'agent:' + fixture('AG'), 'woken goal', null, rootRun],
        [fixture('RT3'), 'agent:' + fixture('AG'), 'agent-woken goal', null, wokenRun, wokenRun],
        [fixture('RT4'), 'scheduler', 'routine goal', fixture('RX'), routineRun, routineRun],
        [fixture('RT5'), 'user', null, null, noGoalRun, noGoalRun],
      ]);
      await seed(c, B, [[fixture('RT6'), 'user', 'tenant B request', null, otherRun, otherRun]]);

      expect(await requestOf(c, A, rootRun)).toBe('original request');
      expect(await requestOf(c, A, otherRun)).toBeNull();
      expect(await requestOf(c, A, wokenRun)).toBeNull();
      expect(await requestOf(c, A, routineRun)).toBeNull();
      expect(await requestOf(c, A, noGoalRun)).toBeNull();
      expect(await requestOf(c, A, null)).toBeNull();
      expect(await requestOf(c, NO_TENANT, rootRun)).toBeNull();
      // Tenant B reads its own run, so the NULL above is isolation, not a missing row.
      expect(await requestOf(c, B, otherRun)).toBe('tenant B request');
      expect(await requestOf(c, B, rootRun)).toBeNull();

      const meta = await c.query(
        `SELECT p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner,
                has_function_privilege('policy_owner', p.oid, 'EXECUTE') AS policy_owner_exec,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
         FROM pg_proc p WHERE p.oid = 'policy.run_request(text)'::regprocedure`,
      );
      expect(meta.rows).toEqual([
        { definer: true, owner: 'runtime_owner', policy_owner_exec: true, public_exec: false },
      ]);
      for (const role of ['scheduler_service', 'platform_api_reader', 'registry_service']) {
        await asTenant(c, A);
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(
          c,
          'SELECT policy.run_request($1)',
          [rootRun],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      }
    });
  });
});
