//! Owner epochs against Postgres: a value never comes back, so a stop that read an old row cannot
//! forget a row inserted after that one went.

use computer_runtime::programs::{ProgramStore, PROGRAM_START_TRACK_S};
use sqlx::postgres::PgPool;

use crate::common::pg::{env, seed, vms_undisturbed};
use crate::common::shared;

const SERVICE: &str = "computer_service";
const EPOCH_SEQ: &str = "computer.vm_program_owner_epoch_seq";
/// When the test's clock reads for its recorded starts.
const NOW: i64 = 1_000;

/// Whether `role` holds `privilege` on the epoch sequence.
async fn on_sequence(pool: &PgPool, role: &str, privilege: &str) -> bool {
    sqlx::query_scalar("SELECT has_sequence_privilege($1, $2, $3)")
        .bind(role)
        .bind(EPOCH_SEQ)
        .bind(privilege)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The sweep reads the row, an action stops and forgets it, a new start inserts it again, and only
/// then does the sweep's stop return and forget what it read.
#[tokio::test]
async fn a_stop_of_a_forgotten_row_spares_the_row_inserted_after_it() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    let store = &e.store;
    store.record_owner(&vm, &agent, 0, 0).await.unwrap();
    store.end_start(&vm, &agent).await.unwrap();
    let first = store.owners(&vm).await.unwrap().remove(0);
    store.mark_stop(&first).await.unwrap();
    let swept = store.owners(&vm).await.unwrap().remove(0);
    assert!(swept.stop_pending);

    let acted = store.owners(&vm).await.unwrap().remove(0);
    store.forget_owner(&acted).await.unwrap();
    assert_eq!(store.owners(&vm).await.unwrap(), []);
    let until = NOW + PROGRAM_START_TRACK_S;
    store.record_owner(&vm, &agent, NOW, until).await.unwrap();
    store.forget_owner(&swept).await.unwrap();

    let owners = store.owners(&vm).await.unwrap();
    assert_eq!(owners.len(), 1, "the start in flight keeps its row");
    assert!(owners[0].start_in_flight(NOW));
    assert!(!owners[0].stop_pending);
    assert_ne!(owners[0].epoch, swept.epoch);
}

#[tokio::test]
async fn no_record_repeats_an_epoch_and_the_service_cannot_rewind_the_sequence() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    let store = &e.store;
    let mut seen = Vec::new();
    for _ in 0..2 {
        store.record_owner(&vm, &agent, 0, 0).await.unwrap();
        seen.push(store.owners(&vm).await.unwrap().remove(0));
        store.record_owner(&vm, &agent, 0, 0).await.unwrap();
        let bumped = store.owners(&vm).await.unwrap().remove(0);
        store.forget_owner(&bumped).await.unwrap();
        seen.push(bumped);
    }
    let mut epochs: Vec<i64> = seen.iter().map(|o| o.epoch).collect();
    epochs.sort_unstable();
    epochs.dedup();
    assert_eq!(epochs.len(), seen.len(), "{seen:?}");

    assert!(on_sequence(&e.admin, SERVICE, "USAGE").await);
    assert!(!on_sequence(&e.admin, SERVICE, "UPDATE").await);
    let owner: String = sqlx::query_scalar(
        "SELECT pg_get_userbyid(relowner)::text FROM pg_class WHERE oid = $1::text::regclass",
    )
    .bind(EPOCH_SEQ)
    .fetch_one(&e.admin)
    .await
    .unwrap();
    assert_eq!(owner, "computer_owner");
}
