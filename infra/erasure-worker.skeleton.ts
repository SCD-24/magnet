import { describe, it } from 'vitest';

/**
 * #1430 (E2 slice 3): failing-test skeleton for the account-erasure worker. Design:
 * docs/architecture/account-erasure-worker.md §11. This file is NOT a test file yet: its name does
 * not match `*.test.ts`, so no suite runs it and CI is unaffected. The slice-3 PR renames it to
 * `erasure-worker.db.test.ts` (integration suite) and fills every body; until then each case fails
 * on purpose, so a half-built worker cannot be mistaken for a tested one.
 */
const notImplemented = (id: string, what: string): never => {
  throw new Error(`not implemented: ${id}: ${what}`);
};

describe('erasure worker gate (I2 a)', () => {
  it('W-1 returns the user only for a running request with grace passed, a live lease, the matching claim_id and stage', () => {
    notImplemented(
      'W-1',
      'refuse pending, cancelled, done, held, expired lease, wrong claim_id, wrong stage, no row detail',
    );
  });
  it('W-1b refuses the gate and every delete batch with the previous claim_id after a re-claim', () => {
    notImplemented('W-1b', 'the old holder deletes nothing (F2, W4)');
  });
  it('W-2 refuses the gate and the stage functions to platform_api_erasure, registry_service and computer_service', () => {
    notImplemented('W-2', 'permission denied for each role');
  });
  it('W-3 issues no Vault delete before a successful gate and stops the next batch on a refusal', () => {
    notImplemented('W-3', 'Vault fake records calls; gate refusal between batches');
  });
});

describe('erasure worker Vault token (I2 b)', () => {
  it('W-4 logs in with ttl 5m, max ttl 15m, num_uses 600, non-renewable, and revokes the token on every exit', () => {
    notImplemented(
      'W-4',
      'success, error and gate-refusal paths; token never in a log line or event',
    );
  });
  it('W-5 refuses a non-ULID uid and listed names such as .., ., a/../b, %2e%2e and empty', () => {
    notImplemented('W-5', 'no delete is issued for them');
  });
});

describe('erasure worker delete volume (I2 c)', () => {
  it('W-6 stops at more than 200 deletes, alerts once and holds the request so the next claim skips it', () => {
    notImplemented('W-6', 'account_erasure.vault_delete_volume, no uid or key in the line');
  });
  it('W-7 starts at most 20 requests per hour', () => {
    notImplemented('W-7', 'account_erasure.rate_capped');
  });
});

describe('erasure worker stage behaviour', () => {
  it("W-8 leaves another user's Vault keys untouched", () => {
    notImplemented('W-8', 'two users, erase one, compare the other');
  });
  it('W-9 replays after a crash between batches without extra stage events', () => {
    notImplemented('W-9', 'one account.erasure_stage per completed batch');
  });
  it('W-10 keeps the request running when a key cannot be deleted and never writes done on error', () => {
    notImplemented('W-10', 'verify step');
  });
  it('W-11 leaves the #1467 policy file as list and delete on secret/metadata/users/+/ paths only', () => {
    notImplemented('W-11', 'extend vault-erasure-policy.test.ts');
  });
});

describe('erasure worker done rule and inventory (M3, B1, B2)', () => {
  it('W-12 lets only erasure_finish set done, erasure_verify db_verified and the identity function identity_done', () => {
    notImplemented(
      'W-12',
      'job role, platform_api_erasure and an owner UPDATE outside the function',
    );
  });
  it('W-13 cannot reach done while a user row remains in any data class of the inventory', () => {
    notImplemented('W-13', 'erasure_finish recounts, rewinds the stage and sets nothing');
  });
  it('W-14 fails CI when a new table with user_id or owner_id is not in db/erasure-inventory.yaml', () => {
    notImplemented('W-14', 'inventory check');
  });
  it('W-15 deletes registry."user" and writes erased_identity in one transaction and refuses the pair in ensure_user', () => {
    notImplemented('W-15', 'the Keycloak id stays readable by identity-admin');
  });
});

describe('erasure worker roles and RLS (B3, L1)', () => {
  it('W-16 gives both job roles no table privilege and works with app.user_id unset', () => {
    notImplemented('W-16', 'has_table_privilege false; policy erasure_job_write');
  });
  it('W-17 claims with no argument, skipping live leases, held rows and identity_pending, lease > token + batch and > deadline', () => {
    notImplemented('W-17', 'claim_erasure_request');
  });
});

describe('identity-admin and Keycloak isolation (F1)', () => {
  it('W-18 mounts no Keycloak client secret in the worker, agent-runtime or platform-api and admits only identity-admin', () => {
    notImplemented('W-18', 'pod specs and networkpolicy-keycloak.yaml');
  });
  it('W-19 returns a subject only for a pending, running (revoke) or identity_pending (delete) request', () => {
    notImplemented('W-19', 'erasure_identity_subject; never done, cancelled or another request');
  });
});

describe('oauth-broker per-RPC allow-list (F5)', () => {
  it('W-20 lets the worker call Revoke only and answers caller_not_allowed on every other RPC', () => {
    notImplemented('W-20', 'Rust test in services/oauth-broker; platform-api unchanged');
  });
});

describe('Vault audit alerts (F4, M2)', () => {
  it('W-21 runs alerts A1, A2 and A4 against fixture audit lines and requires the audit device', () => {
    notImplemented('W-21', 'fixture test; chart and init.sh enable the device');
  });
});
