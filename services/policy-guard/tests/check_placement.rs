//! `CheckAgentPlacement` (#900): whether an agent's computer is the VM a connection came from.
//! An isolated VM is placed for its own agent only; the user's shared VM for each agent of the user
//! that is not isolated. DB-gated on `DATABASE_URL`, except the input and caller checks.
#![allow(clippy::result_large_err)]
mod common;

use common::{connect, lazy_store, new_id, Harness, Seed};
use guard_proto::guard::v1::CheckAgentPlacementRequest;
use policy_guard::api::{check_agent_placement, check_egress_proxy};
use policy_guard::store::Store;
use service_kit::mtls::SpiffeId;
use tonic::{Code, Status};

fn request(user: &str, agent: &str, vm: &str) -> CheckAgentPlacementRequest {
    CheckAgentPlacementRequest {
        user_id: user.into(),
        agent_id: agent.into(),
        vm_id: vm.into(),
    }
}

fn code(e: &Status) -> (Code, &str) {
    (e.code(), e.message())
}

/// A harness on the database and a user with one agent.
async fn setup() -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    let h = Harness::new(Store::from_pool(pool.clone()));
    Some((h, Seed::new(pool).await))
}

async fn registry_rows(seed: &Seed, agents: &[&str]) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO registry.\"user\" (id, username) VALUES ($1::public.ulid, $1) \
         ON CONFLICT DO NOTHING",
    )
    .bind(&seed.user)
    .execute(&mut *tx)
    .await
    .unwrap();
    for agent in agents {
        sqlx::query(
            "INSERT INTO registry.agent (id, owner_id) VALUES ($2::public.ulid, $1::public.ulid) \
             ON CONFLICT DO NOTHING",
        )
        .bind(&seed.user)
        .bind(agent)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

/// Inserts a VM row of the user: `isolated_for` makes it that agent's isolated VM, else the shared one.
async fn vm(seed: &Seed, isolated_for: Option<&str>) -> String {
    let id = new_id();
    let kind = if isolated_for.is_some() {
        "isolated"
    } else {
        "shared"
    };
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO computer.vm (id, user_id, kind, agent_id, state, image_version) \
         VALUES ($1::public.ulid, $2::public.ulid, $3, $4::public.ulid, 'running', 'test')",
    )
    .bind(&id)
    .bind(&seed.user)
    .bind(kind)
    .bind(isolated_for)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

async fn set_isolated(seed: &Seed, agent: &str, isolated: bool) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO computer.agent_settings (user_id, agent_id, isolated) \
         VALUES ($1::public.ulid, $2::public.ulid, $3) \
         ON CONFLICT (user_id, agent_id) DO UPDATE SET isolated = $3",
    )
    .bind(&seed.user)
    .bind(agent)
    .bind(isolated)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

async fn placed(h: &Harness, user: &str, agent: &str, vm: &str) -> Result<bool, Status> {
    check_agent_placement(&h.deps, request(user, agent, vm))
        .await
        .map(|r| r.placed)
}

/// The `attached_secrets` answer for an agent placed on `vm`.
async fn attached(h: &Harness, user: &str, agent: &str, vm: &str) -> bool {
    let r = check_agent_placement(&h.deps, request(user, agent, vm))
        .await
        .unwrap();
    assert!(
        r.placed,
        "the agent must be placed for this answer to count"
    );
    r.attached_secrets
}

/// The `shared_root` answer (the warning fact) for an agent placed on `vm`.
async fn shared_root(h: &Harness, user: &str, agent: &str, vm: &str) -> bool {
    let r = check_agent_placement(&h.deps, request(user, agent, vm))
        .await
        .unwrap();
    assert!(
        r.placed,
        "the agent must be placed for this answer to count"
    );
    r.shared_root
}

async fn set_root(seed: &Seed, agent: &str, isolated: bool, root: bool) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO computer.agent_settings (user_id, agent_id, isolated, root_enabled) \
         VALUES ($1::public.ulid, $2::public.ulid, $3, $4) \
         ON CONFLICT (user_id, agent_id) DO UPDATE SET isolated = $3, root_enabled = $4",
    )
    .bind(&seed.user)
    .bind(agent)
    .bind(isolated)
    .bind(root)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn the_shared_vm_never_carries_attached_secrets_and_root_only_sets_the_warning_fact() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let sibling = new_id();
    registry_rows(&seed, &[&seed.agent, &sibling]).await;
    let shared = vm(&seed, None).await;
    assert!(
        !attached(&h, &seed.user, &seed.agent, &shared).await,
        "calm shared computer: a ticked secret still needs a window (#45)"
    );
    assert!(!shared_root(&h, &seed.user, &seed.agent, &shared).await);
    set_root(&seed, &sibling, false, true).await;
    assert!(!attached(&h, &seed.user, &seed.agent, &shared).await);
    assert!(!attached(&h, &seed.user, &sibling, &shared).await);
    assert!(
        shared_root(&h, &seed.user, &seed.agent, &shared).await,
        "a root sibling can run as this agent"
    );
    assert!(
        shared_root(&h, &seed.user, &sibling, &shared).await,
        "and the root agent's own line proves nothing either"
    );
    set_root(&seed, &sibling, false, false).await;
    assert!(!attached(&h, &seed.user, &seed.agent, &shared).await);
    assert!(
        !shared_root(&h, &seed.user, &seed.agent, &shared).await,
        "root turned off again"
    );
}

#[tokio::test]
async fn root_of_an_isolated_agent_is_not_on_the_shared_vm_and_isolated_vms_keep_their_secrets() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let isolated_root = new_id();
    registry_rows(&seed, &[&seed.agent, &isolated_root]).await;
    let shared = vm(&seed, None).await;
    set_root(&seed, &isolated_root, true, true).await;
    assert!(
        !shared_root(&h, &seed.user, &seed.agent, &shared).await,
        "an isolated agent's root is in its own VM, not the shared one"
    );
    let own = vm(&seed, Some(&isolated_root)).await;
    assert!(
        attached(&h, &seed.user, &isolated_root, &own).await,
        "an isolated VM has no sibling"
    );
    assert!(!shared_root(&h, &seed.user, &isolated_root, &own).await);
}

async fn set_tainted(seed: &Seed, vm: &str, tainted: bool) {
    let mut tx = seed.tx().await;
    sqlx::query("UPDATE computer.vm SET root_tainted = $2 WHERE id = ($1::text)::public.ulid")
        .bind(vm)
        .bind(tainted)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn a_tainted_shared_vm_sets_the_warning_fact_until_the_taint_is_cleared() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let sibling = new_id();
    registry_rows(&seed, &[&seed.agent, &sibling]).await;
    let shared = vm(&seed, None).await;
    assert!(!attached(&h, &seed.user, &seed.agent, &shared).await);
    assert!(!shared_root(&h, &seed.user, &seed.agent, &shared).await);
    set_tainted(&seed, &shared, true).await;
    assert!(
        placed(&h, &seed.user, &seed.agent, &shared).await.unwrap(),
        "a taint does not unplace anyone"
    );
    assert!(
        !attached(&h, &seed.user, &seed.agent, &shared).await,
        "never attached on the shared VM, tainted or not"
    );
    assert!(
        shared_root(&h, &seed.user, &seed.agent, &shared).await,
        "root ran here, and no agent has root now"
    );
    assert!(shared_root(&h, &seed.user, &sibling, &shared).await);
    set_tainted(&seed, &shared, false).await;
    assert!(
        !shared_root(&h, &seed.user, &seed.agent, &shared).await,
        "cleared on a fresh disk"
    );
}

#[tokio::test]
async fn the_taint_is_ignored_on_an_isolated_vm() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    registry_rows(&seed, &[&seed.agent]).await;
    let own = vm(&seed, Some(&seed.agent)).await;
    set_tainted(&seed, &own, true).await;
    assert!(
        attached(&h, &seed.user, &seed.agent, &own).await,
        "an isolated VM has no sibling"
    );
    assert!(
        !shared_root(&h, &seed.user, &seed.agent, &own).await,
        "a taint of the isolated VM is not the shared VM's root"
    );
}

#[tokio::test]
async fn another_users_root_agent_does_not_matter() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    registry_rows(&seed, &[&seed.agent]).await;
    let shared = vm(&seed, None).await;
    let stranger = Seed::new(seed.pool.clone()).await;
    registry_rows(&stranger, &[&stranger.agent]).await;
    set_root(&stranger, &stranger.agent, false, true).await;
    assert!(!attached(&h, &seed.user, &seed.agent, &shared).await);
    assert!(
        !shared_root(&h, &seed.user, &seed.agent, &shared).await,
        "another user's root is not on this user's shared VM"
    );
}

#[tokio::test]
async fn not_placed_never_says_attached_secrets() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    registry_rows(&seed, &[&seed.agent]).await;
    let r = check_agent_placement(&h.deps, request(&seed.user, &seed.agent, &new_id()))
        .await
        .unwrap();
    assert!(!r.placed && !r.attached_secrets && !r.shared_root);
}

#[tokio::test]
async fn the_shared_vm_is_placed_for_a_non_isolated_agent_and_not_for_an_isolated_one() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let sibling = new_id();
    registry_rows(&seed, &[&seed.agent, &sibling]).await;
    let shared = vm(&seed, None).await;
    assert!(
        placed(&h, &seed.user, &seed.agent, &shared).await.unwrap(),
        "no settings row"
    );
    set_isolated(&seed, &seed.agent, false).await;
    assert!(placed(&h, &seed.user, &seed.agent, &shared).await.unwrap());
    set_isolated(&seed, &sibling, true).await;
    assert!(
        !placed(&h, &seed.user, &sibling, &shared).await.unwrap(),
        "an isolated agent named on the shared VM is the #900 claim"
    );
}

#[tokio::test]
async fn an_isolated_vm_is_placed_for_its_own_agent_only() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let other = new_id();
    registry_rows(&seed, &[&seed.agent, &other]).await;
    set_isolated(&seed, &seed.agent, true).await;
    let own = vm(&seed, Some(&seed.agent)).await;
    assert!(placed(&h, &seed.user, &seed.agent, &own).await.unwrap());
    assert!(
        !placed(&h, &seed.user, &other, &own).await.unwrap(),
        "a sibling naming another agent's isolated VM"
    );
}

#[tokio::test]
async fn an_unknown_vm_and_another_users_vm_are_not_placed() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    registry_rows(&seed, &[&seed.agent]).await;
    assert!(!placed(&h, &seed.user, &seed.agent, &new_id())
        .await
        .unwrap());
    let stranger = Seed::new(seed.pool.clone()).await;
    registry_rows(&stranger, &[&stranger.agent]).await;
    let theirs = vm(&stranger, None).await;
    assert!(
        !placed(&h, &seed.user, &seed.agent, &theirs).await.unwrap(),
        "tenant isolation hides the other user's VM"
    );
}

#[tokio::test]
async fn an_agent_the_user_does_not_own_is_not_found_and_a_down_registry_is_unavailable() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    registry_rows(&seed, &[&seed.agent]).await;
    let shared = vm(&seed, None).await;
    let foreign = new_id();
    h.principals
        .not_owned
        .lock()
        .unwrap()
        .insert(foreign.clone());
    let err = placed(&h, &seed.user, &foreign, &shared).await.unwrap_err();
    assert_eq!(code(&err), (Code::NotFound, "agent_not_found"));
    *h.principals.outage.lock().unwrap() = true;
    let err = placed(&h, &seed.user, &seed.agent, &shared)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
}

#[tokio::test]
async fn malformed_ids_are_invalid_before_any_read() {
    let h = Harness::new(lazy_store());
    let id = new_id();
    for (u, a, v, msg) in [
        ("x", id.as_str(), id.as_str(), "user_id_must_be_ulid"),
        (id.as_str(), "x", id.as_str(), "agent_id_must_be_ulid"),
        (id.as_str(), id.as_str(), "x", "vm_id_must_be_ulid"),
        (id.as_str(), id.as_str(), "", "vm_id_must_be_ulid"),
    ] {
        let err = placed(&h, u, a, v).await.unwrap_err();
        assert_eq!(code(&err), (Code::InvalidArgument, msg));
    }
}

#[test]
fn only_the_egress_proxy_workload_may_ask() {
    let proxy = SpiffeId::parse("spiffe://magnet.local/egress-proxy").unwrap();
    assert!(check_egress_proxy(&proxy).is_ok());
    let other = SpiffeId::parse("spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV").unwrap();
    let err = check_egress_proxy(&other).unwrap_err();
    assert_eq!(code(&err), (Code::PermissionDenied, "caller_not_allowed"));
}

/// Cases shared with the SQL function `computer.agent_secrets_attachable` (migration 0335, test
/// `agent-secrets-attachable.db.test.ts`), which `secrets list` uses: both must answer every case
/// like the Guard does here.
const ATTACHED_VECTORS: &str = include_str!("../testdata/attached-secrets-vectors.json");

fn flag(v: &serde_json::Value, key: &str) -> bool {
    v[key].as_bool().expect("vector flag is a boolean")
}

#[tokio::test]
async fn attached_secrets_answers_every_shared_vector() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let vectors: serde_json::Value = serde_json::from_str(ATTACHED_VECTORS).expect("vectors");
    let cases = vectors["cases"].as_array().expect("cases");
    assert!(cases.len() >= 10, "the vector file lost cases");
    for case in cases {
        let (h, seed) = (&h, Seed::new(seed.pool.clone()).await);
        let name = case["name"].as_str().unwrap();
        let others: Vec<String> = case["others"]
            .as_array()
            .unwrap()
            .iter()
            .map(|_| new_id())
            .collect();
        let mut agents = vec![seed.agent.as_str()];
        agents.extend(others.iter().map(String::as_str));
        registry_rows(&seed, &agents).await;
        let shared = vm(&seed, None).await;
        let agent = &case["agent"];
        set_root(
            &seed,
            &seed.agent,
            flag(agent, "isolated"),
            flag(agent, "root"),
        )
        .await;
        for (id, other) in others.iter().zip(case["others"].as_array().unwrap()) {
            set_root(&seed, id, flag(other, "isolated"), flag(other, "root")).await;
        }
        set_tainted(&seed, &shared, flag(case, "shared_tainted")).await;
        let on = if flag(agent, "isolated") {
            vm(&seed, Some(&seed.agent)).await
        } else {
            shared
        };
        assert_eq!(
            attached(h, &seed.user, &seed.agent, &on).await,
            flag(case, "attachable"),
            "{name}"
        );
        assert_eq!(
            shared_root(h, &seed.user, &seed.agent, &on).await,
            flag(case, "shared_root"),
            "{name}: shared_root"
        );
    }
}
