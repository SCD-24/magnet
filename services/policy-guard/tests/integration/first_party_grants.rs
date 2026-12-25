use super::common;

use std::sync::atomic::Ordering;
use std::sync::Arc;

use common::{connect, set_control_lock, DbPrincipals, Harness, Seed};
use guard_proto::guard::v1::{ActionRequest, Outcome};
use policy_guard::api::propose_action;
use policy_guard::clients::ClientError;
use policy_guard::store::Store;

const FETCH_URL: &str = "https://docs.example.org/page";

fn fetch_request(seed: &Seed) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = "web_fetch@1:fetch".into();
    req.destination = FETCH_URL.into();
    req.arguments = format!(r#"{{"url":"{FETCH_URL}"}}"#).into_bytes();
    req.credential_handle = String::new();
    req
}

fn files_request(seed: &Seed, tool_ref: &str) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = tool_ref.into();
    req.destination = "internal:files".into();
    req.arguments = br#"{"path":"a.txt"}"#.to_vec();
    req.credential_handle = String::new();
    req
}

fn computer_request(seed: &Seed, tool_ref: &str) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = tool_ref.into();
    req.destination = "internal:computer".into();
    req.arguments = br#"{"command":"ls","timeout_s":30}"#.to_vec();
    req.credential_handle = String::new();
    req
}

fn harness(pool: sqlx::PgPool) -> Harness {
    let mut h = Harness::new(Store::from_pool(pool.clone()));
    h.deps.principals = Arc::new(DbPrincipals { pool });
    *h.risk.fetch_domains.lock().unwrap() = vec!["*".into()];
    h.risk.computer_internal.store(true, Ordering::SeqCst);
    h
}

async fn seed_default_agent(seed: &Seed) {
    for tool in ["web_fetch", "web_search", "files", "computer"] {
        seed.add_grant(tool).await;
    }
    seed.add_default_files_delete_rule().await;
}

fn set_risk(h: &Harness, read: bool, irreversible: bool) {
    h.risk.read.store(read, Ordering::SeqCst);
    h.risk.irreversible.store(irreversible, Ordering::SeqCst);
}

#[tokio::test]
async fn first_party_tools_with_real_grants_are_allowed_and_a_removed_grant_is_blocked() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    seed_default_agent(&seed).await;
    let h = harness(pool);
    set_risk(&h, true, false);

    let out = propose_action(&h.deps, &seed.agent, fetch_request(&seed))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(h.dispatches(), 1, "the C1 fetch ALLOW dispatches once");

    seed.remove_grant("files").await;
    let out = propose_action(&h.deps, &seed.agent, files_request(&seed, "files@1:read"))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "no_grant");
    assert_eq!(
        h.dispatches(),
        1,
        "the blocked files read dispatches nothing"
    );
    let out = propose_action(&h.deps, &seed.agent, fetch_request(&seed))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(
        h.dispatches(),
        2,
        "each ALLOW dispatches once; the blocked files read dispatches nothing"
    );

    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn files_granted_only_read_refuses_write_with_action_not_granted() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    seed_default_agent(&seed).await;
    seed.set_grant_actions("files", Some(&["read"])).await;
    let h = harness(pool);
    set_risk(&h, true, false);

    let out = propose_action(&h.deps, &seed.agent, files_request(&seed, "files@1:read"))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(h.dispatches(), 0);

    let out = propose_action(&h.deps, &seed.agent, files_request(&seed, "files@1:write"))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block, "{}", out.reason);
    assert_eq!(out.reason, "action_not_granted");
    assert_eq!(h.dispatches(), 0, "the refused write dispatches nothing");

    seed.set_grant_actions("files", None).await;
    for tool_ref in ["files@1:write", "files@1:read"] {
        let out = propose_action(&h.deps, &seed.agent, files_request(&seed, tool_ref))
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Block, "{tool_ref}");
        assert_eq!(out.reason, "action_not_granted", "{tool_ref}");
    }

    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn files_called_with_an_unknown_action_is_blocked_and_dispatches_nothing() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    seed_default_agent(&seed).await;
    seed.set_grant_actions("files", Some(&["read"])).await;
    let h = harness(pool);
    set_risk(&h, true, false);

    let out = propose_action(&h.deps, &seed.agent, files_request(&seed, "files@1:read"))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);

    for tool_ref in [
        "files@1:format",
        "files@1:READ",
        "files@1:Read",
        "files@1:*",
    ] {
        let out = propose_action(&h.deps, &seed.agent, files_request(&seed, tool_ref))
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Block, "{tool_ref}");
        assert_eq!(out.reason, "action_not_granted", "{tool_ref}");
    }
    for tool_ref in ["files@1:read ", "files@1:", "files@1"] {
        let out = propose_action(&h.deps, &seed.agent, files_request(&seed, tool_ref))
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Block, "{tool_ref}");
        assert_eq!(out.reason, "no_grant", "{tool_ref}");
    }

    *h.risk.single_failure.lock().unwrap() = Some(ClientError::NotFound);
    for tool_ref in ["files@1:format", "files@1:read"] {
        let out = propose_action(&h.deps, &seed.agent, files_request(&seed, tool_ref))
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Block, "{tool_ref}");
        assert_eq!(out.reason, "tool_unknown", "{tool_ref}");
    }
    assert_eq!(
        h.dispatches(),
        0,
        "first-party tools are never dispatched by the guard"
    );

    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn a_wildcard_or_blank_in_the_stored_action_list_covers_nothing() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    seed_default_agent(&seed).await;
    let h = harness(pool);
    set_risk(&h, true, false);

    for listed in [&["*"][..], &[""][..], &["*", ""][..], &[][..]] {
        seed.set_grant_actions("files", Some(listed)).await;
        for tool_ref in ["files@1:read", "files@1:write"] {
            let out = propose_action(&h.deps, &seed.agent, files_request(&seed, tool_ref))
                .await
                .unwrap();
            assert_eq!(out.outcome(), Outcome::Block, "{listed:?} {tool_ref}");
            assert_eq!(out.reason, "action_not_granted", "{listed:?} {tool_ref}");
        }
    }

    seed.set_grant_actions("files", Some(&["*", "read"])).await;
    let allowed = propose_action(&h.deps, &seed.agent, files_request(&seed, "files@1:read"))
        .await
        .unwrap();
    assert_eq!(allowed.outcome(), Outcome::Allow, "{}", allowed.reason);
    let out = propose_action(&h.deps, &seed.agent, files_request(&seed, "files@1:write"))
        .await
        .unwrap();
    assert_eq!(out.reason, "action_not_granted");

    *h.risk.single_failure.lock().unwrap() = Some(ClientError::NotFound);
    let out = propose_action(&h.deps, &seed.agent, files_request(&seed, "files@1:*"))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "tool_unknown");
    assert_eq!(h.dispatches(), 0);

    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn web_search_with_real_grant_allows_without_a_stored_key_and_blocks_without_grant() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    seed_default_agent(&seed).await;
    let h = harness(pool);
    set_risk(&h, true, false);
    let search = || {
        let mut req = seed.request();
        req.tool_ref = "web_search@1:search".into();
        req.destination = "https://api.search.brave.com/res/v1/web/search".into();
        req.arguments = br#"{"query":"x"}"#.to_vec();
        req.credential_handle = "web-search".into();
        req
    };

    let out = propose_action(&h.deps, &seed.agent, search())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);

    seed.remove_grant("web_search").await;
    let out = propose_action(&h.deps, &seed.agent, search())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "no_grant");

    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn files_delete_asks_every_time_and_is_denied_unattended_and_in_proactive_mode() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    seed_default_agent(&seed).await;
    let h = harness(pool);
    set_risk(&h, false, true);

    let req = files_request(&seed, "files@1:delete");
    let asked = propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(asked.outcome(), Outcome::Ask);
    assert_eq!(asked.reason, "always_ask_rule");
    assert_ne!(asked.approval_id, "");
    assert_eq!(h.dispatches(), 0);
    seed.set_approval_status(&req.request_id, "approved").await;
    let allowed = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(allowed.outcome(), Outcome::Allow, "{}", allowed.reason);
    let again = propose_action(&h.deps, &seed.agent, files_request(&seed, "files@1:delete"))
        .await
        .unwrap();
    assert_eq!(again.outcome(), Outcome::Ask);

    let mut tainted = files_request(&seed, "files@1:delete");
    tainted.taint = vec!["web".into()];
    let out = propose_action(&h.deps, &seed.agent, tainted).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);

    let mut unattended = files_request(&seed, "files@1:delete");
    unattended.unattended = true;
    let out = propose_action(&h.deps, &seed.agent, unattended)
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "unattended_high_risk");

    let sibling = seed.sibling().await;
    sibling.add_grant("files").await;
    let out = propose_action(
        &h.deps,
        &sibling.agent,
        files_request(&sibling, "files@1:delete"),
    )
    .await
    .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);

    let pro = seed.sibling().await;
    pro.add_grant("files").await;
    pro.add_default_files_delete_rule().await;
    pro.make_proactive().await;
    let req = files_request(&pro, "files@1:delete");
    let out = propose_action(&h.deps, &pro.agent, req.clone())
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Ask);
    pro.set_approval_status(&req.request_id, "approved").await;
    let out = propose_action(&h.deps, &pro.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "proactive_write_blocked");

    seed.exec(
        "DELETE FROM policy.policy_rule WHERE user_id = $1::text",
        &seed.user,
    )
    .await;
    let out = propose_action(&h.deps, &seed.agent, files_request(&seed, "files@1:delete"))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);

    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn files_read_list_and_write_by_risk_under_taint() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    seed_default_agent(&seed).await;
    let h = harness(pool);

    set_risk(&h, true, false);
    for tool in ["files@1:read", "files@1:list"] {
        let mut req = files_request(&seed, tool);
        req.taint = vec!["web".into()];
        let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
        assert_eq!(out.outcome(), Outcome::Allow, "{tool}: {}", out.reason);
    }

    set_risk(&h, false, false);
    let out = propose_action(&h.deps, &seed.agent, files_request(&seed, "files@1:write"))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    let mut tainted = files_request(&seed, "files@1:write");
    tainted.taint = vec!["web".into()];
    let out = propose_action(&h.deps, &seed.agent, tainted).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);

    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn computer_exec_ui_tree_and_screenshot_follow_grant_and_control_lock() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    seed_default_agent(&seed).await;
    let h = harness(pool);
    let actions = [
        ("computer@1:exec", false),
        ("computer@1:ui_tree", true),
        ("computer@1:screenshot", true),
    ];

    for (tool, read) in actions {
        set_risk(&h, read, false);
        let out = propose_action(&h.deps, &seed.agent, computer_request(&seed, tool))
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Allow, "{tool}: {}", out.reason);
    }
    assert_eq!(
        h.dispatches(),
        0,
        "the runtime executes computer actions itself"
    );

    set_control_lock(&seed, "user").await;
    for (tool, read) in actions {
        set_risk(&h, read, false);
        let out = propose_action(&h.deps, &seed.agent, computer_request(&seed, tool))
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Block, "{tool}");
        assert_eq!(out.reason, "control_held_by_user", "{tool}");
    }
    set_control_lock(&seed, "agent").await;

    seed.remove_grant("computer").await;
    for (tool, read) in actions {
        set_risk(&h, read, false);
        let out = propose_action(&h.deps, &seed.agent, computer_request(&seed, tool))
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Block, "{tool}");
        assert_eq!(out.reason, "no_grant", "{tool}");
    }

    seed.exec(
        "DELETE FROM computer.control_lock WHERE user_id = $1::public.ulid",
        &seed.user,
    )
    .await;
    seed.cleanup().await;
    seed.cleanup_grants().await;
}

#[tokio::test]
async fn proactive_computer_allows_reads_and_blocks_exec() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    seed_default_agent(&seed).await;
    seed.make_proactive().await;
    let h = harness(pool);

    for tool in ["computer@1:ui_tree", "computer@1:screenshot"] {
        set_risk(&h, true, false);
        let out = propose_action(&h.deps, &seed.agent, computer_request(&seed, tool))
            .await
            .unwrap();
        assert_eq!(out.outcome(), Outcome::Allow, "{tool}: {}", out.reason);
    }
    set_risk(&h, false, false);
    let out = propose_action(
        &h.deps,
        &seed.agent,
        computer_request(&seed, "computer@1:exec"),
    )
    .await
    .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "proactive_write_blocked");

    seed.cleanup().await;
    seed.cleanup_grants().await;
}
