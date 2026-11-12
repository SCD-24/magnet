//! A change without an agent writer under `agents/<id>/` is credited to agent `<id>` when that
//! agent has a user on this VM; the default agent (`AGENT_A` here) only otherwise.

use super::*;
use crate::sync::attribution::folder_agent;

/// A well-formed agent id with no user on this VM.
const STRANGER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAC";
/// A uid outside the agent range: the owner of files the tests create.
const PLAIN_UID: u32 = 1000;

fn in_b(name: &str) -> String {
    format!("agents/{AGENT_B}/{name}")
}

/// The calls that change the server, without the pulls' `list`.
fn writes(env: &Env) -> Vec<String> {
    let calls = env.fake.calls().into_iter();
    calls.filter(|c| !c.starts_with("list ")).collect()
}

/// `rel` synced as `AGENT_B`'s own write, with the call log cleared.
async fn synced_by_b(env: &mut Env, rel: &str) {
    env.write(rel, "data");
    env.settle(written(rel), Some(UID_B)).await;
    env.fake.clear_calls();
}

#[test]
fn only_a_path_inside_an_agent_folder_names_an_agent() {
    assert_eq!(folder_agent(&in_b("f.txt")), Some(AGENT_B));
    assert_eq!(folder_agent(&in_b("d/f.txt")), Some(AGENT_B));
    assert_eq!(folder_agent("agents"), None);
    assert_eq!(folder_agent(&format!("agents/{AGENT_B}")), None);
    assert_eq!(folder_agent(&format!("agents/{AGENT_B}/")), None);
    assert_eq!(folder_agent("agents//f.txt"), None);
    assert_eq!(folder_agent("f.txt"), None);
    assert_eq!(folder_agent(&format!("x/agents/{AGENT_B}/f.txt")), None);
}

#[tokio::test]
async fn a_root_or_unknown_write_in_an_agent_folder_is_credited_to_that_agent() {
    for uid in [Some(0), Some(PLAIN_UID), None] {
        let mut env = env();
        let rel = in_b("n.txt");
        env.write(&rel, "x");
        env.settle(written(&rel), uid).await;
        assert_eq!(
            writes(&env)[0],
            format!("put {rel} {AGENT_B}"),
            "uid {uid:?}"
        );
    }
}

#[tokio::test]
async fn an_agent_writer_is_never_recredited_by_the_path() {
    let mut env = env();
    let rel = in_b("n.txt");
    env.write(&rel, "x");
    env.settle(written(&rel), Some(UID_A)).await;
    assert_eq!(writes(&env)[0], format!("put {rel} {AGENT_A}"));
}

#[tokio::test]
async fn outside_a_folder_of_an_agent_on_this_vm_the_default_agent_is_kept() {
    let stranger = format!("agents/{STRANGER}/n.txt");
    let bare = format!("agents/{AGENT_B}");
    for rel in [stranger.as_str(), bare.as_str(), "agents", "n.txt"] {
        let mut env = env();
        env.write(rel, "x");
        env.settle(written(rel), Some(0)).await;
        assert_eq!(writes(&env)[0], format!("put {rel} {AGENT_A}"));
    }
}

#[tokio::test]
async fn a_rescan_credits_a_file_owned_by_a_non_agent_to_its_folder_agent() {
    let mut env = env();
    let rel = in_b("r.txt");
    env.write(&rel, "x");
    env.write("top.txt", "y");
    env.syncer.rescan().await.unwrap();
    let calls = writes(&env);
    assert!(calls.contains(&format!("put {rel} {AGENT_B}")), "{calls:?}");
    assert!(
        calls.contains(&format!("put top.txt {AGENT_A}")),
        "{calls:?}"
    );
}

#[tokio::test]
async fn a_conflict_copy_of_a_non_agent_file_is_made_as_its_folder_agent() {
    let mut env = env();
    let rel = in_b("plan.md");
    env.write(&rel, "mine");
    env.fake.server_write(&rel, "theirs", AGENT_A);
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    let copy = conflict_name(&rel, &handle_of(AGENT_B));
    assert_eq!(env.read(&copy), "mine");
    assert!(writes(&env).contains(&format!("put {copy} {AGENT_B}")));
}

#[tokio::test]
async fn a_delete_without_a_writer_in_an_agent_folder_is_sent_as_that_agent() {
    let mut env = env();
    let rel = in_b("x.txt");
    synced_by_b(&mut env, &rel).await;
    std::fs::remove_file(env.path(&rel)).unwrap();
    env.settle(deleted(&rel), None).await;
    assert_eq!(writes(&env), [format!("delete {rel} {AGENT_B}")]);
}

#[tokio::test]
async fn deleting_a_folder_credits_each_file_by_its_own_path() {
    let mut env = env();
    let (mine, top) = (in_b("d/x.txt"), "d.txt".to_string());
    synced_by_b(&mut env, &mine).await;
    std::fs::remove_dir_all(env.path(&format!("agents/{AGENT_B}"))).unwrap();
    env.settle(deleted(&format!("agents/{AGENT_B}")), None)
        .await;
    assert_eq!(writes(&env), [format!("delete {mine} {AGENT_B}")]);
    synced_by_b(&mut env, &top).await;
    std::fs::remove_file(env.path(&top)).unwrap();
    env.settle(deleted(&top), None).await;
    assert_eq!(writes(&env), [format!("delete {top} {AGENT_A}")]);
}

#[tokio::test]
async fn a_root_move_is_credited_to_the_agent_folder_on_either_side() {
    let (inside, other, top) = (in_b("a.txt"), in_b("b.txt"), "a.txt".to_string());
    for (from, to) in [(&inside, &other), (&inside, &top), (&top, &inside)] {
        let mut env = env();
        synced_by_b(&mut env, from).await;
        std::fs::create_dir_all(env.path(to).parent().unwrap()).unwrap();
        std::fs::rename(env.path(from), env.path(to)).unwrap();
        env.settle(moved(from, to), Some(0)).await;
        assert_eq!(writes(&env), [format!("move {from}>{to} {AGENT_B}")]);
    }
}

#[tokio::test]
async fn an_agent_move_out_of_another_agent_folder_stays_with_the_mover() {
    let mut env = env();
    let from = in_b("a.txt");
    synced_by_b(&mut env, &from).await;
    std::fs::rename(env.path(&from), env.path("a.txt")).unwrap();
    env.settle(moved(&from, "a.txt"), Some(UID_A)).await;
    assert_eq!(writes(&env), [format!("move {from}>a.txt {AGENT_A}")]);
}
