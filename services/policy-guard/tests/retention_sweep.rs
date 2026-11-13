//! Retention sweep (DB-gated on `DATABASE_URL`): execution tokens and room-chain scopes expired
//! beyond retention are deleted, approvals pending past expiry become `expired`, for every user.
//!
//! The sweep reads across all users, so tests share one lock and judge only their own rows.
mod common;

use common::{connect, new_id, Seed};
use policy_guard::store::{Store, SweepCounts};
use policy_guard::sweep::sweep_once;
use tokio::sync::{Mutex, MutexGuard};

/// Expired one hour beyond the 24 h retention.
const PAST_RETENTION_SECS: i64 = 25 * 3_600;
/// Expired, but one hour only: inside retention.
const WITHIN_RETENTION_SECS: i64 = 3_600;
/// Expires in one hour.
const LIVE_SECS: i64 = -3_600;
/// Sweeps one test may run to drain rows left by other tests before judging its own.
const MAX_DRAIN_RUNS: usize = 10_000;

const TOKENS: &str = "policy.execution_token";
const SCOPES: &str = "policy.room_chain_approval";

static SWEEP_LOCK: Mutex<()> = Mutex::const_new(());

async fn setup() -> Option<(Store, Seed, MutexGuard<'static, ()>)> {
    let pool = connect().await?;
    let lock = SWEEP_LOCK.lock().await;
    let seed = Seed::new(pool.clone()).await;
    Some((Store::from_pool(pool), seed, lock))
}

/// Sweeps until a run changes nothing; returns the total changed.
async fn drain(store: &Store) -> SweepCounts {
    let mut total = SweepCounts::default();
    for _ in 0..MAX_DRAIN_RUNS {
        let run = sweep_once(store).await.unwrap();
        if run == SweepCounts::default() {
            return total;
        }
        total.add(run);
    }
    panic!("sweep did not drain in {MAX_DRAIN_RUNS} runs");
}

/// Runs `sql` for `seed`'s user with `(id, user, agent, expired_ago_secs)` bound.
async fn insert(seed: &Seed, sql: &'static str, expired_ago_secs: i64) -> String {
    let id = new_id();
    let mut tx = seed.tx().await;
    sqlx::query(sql)
        .bind(&id)
        .bind(&seed.user)
        .bind(&seed.agent)
        .bind(expired_ago_secs)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    id
}

async fn add_token(seed: &Seed, expired_ago_secs: i64) -> String {
    let sql = "INSERT INTO policy.execution_token (jti, user_id, agent_id, action_hash, \
               destination, expires_at) VALUES ($1::text, $2::text, $3::text, '\\x00', 'd', \
               now() - make_interval(secs => $4::bigint))";
    insert(seed, sql, expired_ago_secs).await
}

async fn add_scope(seed: &Seed, expired_ago_secs: i64) -> String {
    let sql = "INSERT INTO policy.room_chain_approval (approval_id, user_id, room_id, chain_id, \
               expires_at) VALUES ($1::text, $2::text, $3::text, $3::text, \
               now() - make_interval(secs => $4::bigint))";
    insert(seed, sql, expired_ago_secs).await
}

/// An approval of `seed`'s task with `status`, expired `expired_ago_secs` ago.
async fn add_approval(seed: &Seed, status: &str, expired_ago_secs: i64) -> String {
    let id = new_id();
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO policy.approval (id, task_id, agent_id, user_id, status, action_hash, \
         risk_class, expires_at) VALUES ($1::text, $2::text, $3::text, $4::text, $5, '\\x00', \
         'low', now() - make_interval(secs => $6::bigint))",
    )
    .bind(&id)
    .bind(&seed.task)
    .bind(&seed.agent)
    .bind(&seed.user)
    .bind(status)
    .bind(expired_ago_secs)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

/// Whether `table` holds a row whose `key` is `id` (tenant-scoped).
async fn exists(seed: &Seed, table: &'static str, key: &'static str, id: &str) -> bool {
    let sql = format!("SELECT EXISTS (SELECT 1 FROM {table} WHERE {key} = $1::text)");
    let mut tx = seed.tx().await;
    let (found,): (bool,) = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    found
}

async fn status_of(seed: &Seed, id: &str) -> String {
    let mut tx = seed.tx().await;
    let (status,): (String,) =
        sqlx::query_as("SELECT status FROM policy.approval WHERE id = $1::text")
            .bind(id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    status
}

/// `seed.cleanup` plus the room-chain scopes it does not remove.
async fn cleanup(seed: &Seed) {
    seed.exec(
        "DELETE FROM policy.room_chain_approval WHERE user_id = $1::text",
        &seed.user,
    )
    .await;
    seed.cleanup().await;
}

#[tokio::test]
async fn tokens_past_retention_are_deleted_and_recent_ones_kept() {
    let Some((store, seed, _lock)) = setup().await else {
        return;
    };
    let old = add_token(&seed, PAST_RETENTION_SECS).await;
    // Replay is not DB-backed (tokens are verified by signature and exp): the case that matters
    // is that a token expired within retention is still there.
    let recent = add_token(&seed, WITHIN_RETENTION_SECS).await;
    let live = add_token(&seed, LIVE_SECS).await;
    assert!(drain(&store).await.tokens >= 1);
    assert!(!exists(&seed, TOKENS, "jti", &old).await);
    assert!(exists(&seed, TOKENS, "jti", &recent).await);
    assert!(exists(&seed, TOKENS, "jti", &live).await);
    cleanup(&seed).await;
}

#[tokio::test]
async fn room_chain_scopes_past_retention_are_deleted_and_recent_ones_kept() {
    let Some((store, seed, _lock)) = setup().await else {
        return;
    };
    let old = add_scope(&seed, PAST_RETENTION_SECS).await;
    let recent = add_scope(&seed, WITHIN_RETENTION_SECS).await;
    let live = add_scope(&seed, LIVE_SECS).await;
    assert!(drain(&store).await.room_chain >= 1);
    assert!(!exists(&seed, SCOPES, "approval_id", &old).await);
    assert!(exists(&seed, SCOPES, "approval_id", &recent).await);
    assert!(exists(&seed, SCOPES, "approval_id", &live).await);
    cleanup(&seed).await;
}

#[tokio::test]
async fn pending_approvals_past_expiry_expire_and_others_are_untouched() {
    let Some((store, seed, _lock)) = setup().await else {
        return;
    };
    let stale = add_approval(&seed, "pending", WITHIN_RETENTION_SECS).await;
    let live = add_approval(&seed, "pending", LIVE_SECS).await;
    let mut decided = Vec::new();
    for status in ["approved", "denied", "consumed"] {
        decided.push((
            status,
            add_approval(&seed, status, PAST_RETENTION_SECS).await,
        ));
    }
    assert!(drain(&store).await.approvals >= 1);
    assert_eq!(status_of(&seed, &stale).await, "expired");
    assert_eq!(status_of(&seed, &live).await, "pending");
    for (status, id) in &decided {
        assert_eq!(&status_of(&seed, id).await, status);
    }
    cleanup(&seed).await;
}

#[tokio::test]
async fn rows_of_every_user_are_swept() {
    let Some((store, seed, _lock)) = setup().await else {
        return;
    };
    let other = Seed::new(seed.pool.clone()).await;
    let mut swept = Vec::new();
    for s in [&seed, &other] {
        let token = add_token(s, PAST_RETENTION_SECS).await;
        let scope = add_scope(s, PAST_RETENTION_SECS).await;
        swept.push((
            s,
            token,
            scope,
            add_approval(s, "pending", WITHIN_RETENTION_SECS).await,
        ));
    }
    drain(&store).await;
    for (s, token, scope, approval) in &swept {
        assert!(!exists(s, TOKENS, "jti", token).await);
        assert!(!exists(s, SCOPES, "approval_id", scope).await);
        assert_eq!(status_of(s, approval).await, "expired");
    }
    cleanup(&other).await;
    cleanup(&seed).await;
}

#[tokio::test]
async fn a_second_sweep_changes_nothing() {
    let Some((store, seed, _lock)) = setup().await else {
        return;
    };
    add_token(&seed, PAST_RETENTION_SECS).await;
    let kept = add_token(&seed, WITHIN_RETENTION_SECS).await;
    let expired = add_approval(&seed, "pending", WITHIN_RETENTION_SECS).await;
    drain(&store).await;
    assert_eq!(sweep_once(&store).await.unwrap(), SweepCounts::default());
    assert!(exists(&seed, TOKENS, "jti", &kept).await);
    assert_eq!(status_of(&seed, &expired).await, "expired");
    cleanup(&seed).await;
}
