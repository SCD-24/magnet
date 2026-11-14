//! The in-memory wake store against the behaviour every `WakeStore` shares.

use computer_runtime::memory::MemWakes;

use crate::common::actions::TASK;
use crate::common::wake::behaves_as_a_wake_store;
use crate::common::{shared, Fixture, AGENT, USER};

/// A second agent of `USER`.
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

#[tokio::test]
async fn the_memory_store_behaves_as_a_wake_store() {
    let f = Fixture::new();
    let vm = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let store = MemWakes::new(f.store.clone());
    behaves_as_a_wake_store(&store, &vm, (AGENT, OTHER_AGENT), TASK).await;
    assert_eq!(store.events().len(), 2);
}
