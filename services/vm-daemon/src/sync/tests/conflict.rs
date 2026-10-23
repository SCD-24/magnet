use super::*;

#[tokio::test]
async fn a_blocked_conflict_name_does_not_lose_the_remote_version() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    let h = handle_of(AGENT_A);
    let blocked = conflict_name("f.txt", &h);
    std::fs::create_dir(env.path(&blocked)).unwrap();
    let copy = conflict_name("f.txt", &format!("{h} 2"));
    env.write("f.txt", "mine");
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.settle(written("f.txt"), Some(UID_A)).await;

    assert_eq!(env.fake.content("f.txt").as_deref(), Some("v2"));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("mine"));
    assert_eq!(env.read("f.txt"), "v2");
    assert!(
        env.path(&blocked).is_dir(),
        "the agent's directory is left alone"
    );
    assert_eq!(
        env.fake.content(&blocked),
        None,
        "a name in use is passed over"
    );
}

#[tokio::test]
async fn a_too_long_conflict_name_does_not_stall_the_pull() {
    let mut env = env();
    // 250 bytes fit a name; the conflict copy's 268 do not.
    let name = format!("{}.txt", "n".repeat(246));
    env.write(&name, "mine");
    env.fake.server_write(&name, "theirs", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.server_write("later.txt", "later", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert_eq!(env.read("later.txt"), "later");
    assert_eq!(env.read(&name), "mine", "the local edit is kept in place");
    assert_eq!(env.syncer.diverged.get(&name).map(|d| d.version), Some(1));
    assert_eq!(env.fake.content(&name).as_deref(), Some("theirs"));
}

#[tokio::test]
async fn a_conflict_copy_too_large_for_the_server_does_not_stall_the_pull() {
    let mut env = env();
    env.write("big.bin", "v1");
    env.settle(written("big.bin"), Some(UID_A)).await;
    let size = 101 * 1024 * 1024;
    std::fs::write(env.path("big.bin"), vec![b'x'; size]).unwrap();
    env.fake.server_write("big.bin", "theirs", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.server_write("later.txt", "later", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert_eq!(env.read("later.txt"), "later");
    let len = std::fs::metadata(env.path("big.bin")).unwrap().len();
    assert_eq!(
        len,
        u64::try_from(size).unwrap(),
        "the local edit is kept in place"
    );
    assert_eq!(
        env.syncer.diverged.get("big.bin").map(|d| d.version),
        Some(2)
    );
    assert_eq!(env.fake.content("big.bin").as_deref(), Some("theirs"));
    assert!(
        !env.fake.calls().iter().any(|c| c.contains("(conflict")),
        "an oversized copy is never sent: {:?}",
        env.fake.calls()
    );
}

#[tokio::test]
async fn no_free_conflict_copy_name_does_not_stall_the_pull() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    let h = handle_of(AGENT_A);
    for n in 1..=COPY_NAMES {
        let tag = if n == 1 {
            h.clone()
        } else {
            format!("{h} {n}")
        };
        let copy = conflict_name("f.txt", &tag);
        std::fs::create_dir_all(env.path(&copy)).unwrap();
        env.fake.server_write(&copy, "x", AGENT_B);
    }
    env.syncer.pull().await.unwrap();
    env.write("f.txt", "mine");
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.server_write("later.txt", "later", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert_eq!(env.read("later.txt"), "later");
    assert_eq!(env.read("f.txt"), "mine");
    assert_eq!(env.syncer.diverged.get("f.txt").map(|d| d.version), Some(2));
    assert_eq!(env.fake.content("f.txt").as_deref(), Some("v2"));
}

#[tokio::test]
async fn a_conflict_copy_over_quota_does_not_stall_the_pull() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    env.write("f.txt", "a much longer local edit");
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.fake.st.lock().unwrap().quota = Some(8);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert_eq!(env.read("f.txt"), "a much longer local edit");
    assert_eq!(env.syncer.diverged.get("f.txt").map(|d| d.version), Some(2));
}

#[tokio::test]
async fn a_conflict_copy_hitting_an_outage_stops_the_pull_for_a_retry() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    let cursor = env.syncer.cursor().to_string();
    env.write("f.txt", "mine");
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.fake.st.lock().unwrap().put_error = Some(Code::Unavailable);
    assert!(env.syncer.pull().await.is_err());
    assert_eq!(env.syncer.cursor(), cursor);
    assert!(env.syncer.diverged.is_empty());
    assert_eq!(env.read("f.txt"), "mine");

    env.fake.st.lock().unwrap().put_error = None;
    env.syncer.pull().await.unwrap();
    let copy = format!("f (conflict {}).txt", handle_of(AGENT_A));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("mine"));
    assert_eq!(env.read("f.txt"), "v2");
}

#[tokio::test]
async fn a_move_onto_a_diverged_path_clears_it() {
    let mut env = env();
    env.fake.server_write("b.txt", "remote", AGENT_B);
    std::fs::create_dir(env.path("b.txt")).unwrap();
    env.syncer.pull().await.unwrap();
    assert!(env.syncer.diverged.contains_key("b.txt"));
    env.fake.st.lock().unwrap().files.remove("b.txt");
    std::fs::remove_dir(env.path("b.txt")).unwrap();
    env.write("a.txt", "A");
    env.settle(written("a.txt"), Some(UID_A)).await;
    std::fs::rename(env.path("a.txt"), env.path("b.txt")).unwrap();
    env.settle(moved("a.txt", "b.txt"), Some(UID_A)).await;
    assert!(!env.syncer.diverged.contains_key("b.txt"));
    env.write("b.txt", "edited");
    env.settle(written("b.txt"), Some(UID_A)).await;
    env.syncer.pull().await.unwrap();
    assert_eq!(env.fake.content("b.txt").as_deref(), Some("edited"));
    assert_eq!(env.read("b.txt"), "edited");
    assert_eq!(env.fake.paths(), ["b.txt"], "no conflict copy");
}

#[tokio::test]
async fn a_move_onto_a_diverged_path_whose_copy_is_refused_keeps_the_old_name() {
    let mut env = env();
    env.fake.server_write("b.txt", "remote", AGENT_B);
    std::fs::create_dir(env.path("b.txt")).unwrap();
    env.syncer.pull().await.unwrap();
    assert!(env.syncer.diverged.contains_key("b.txt"));
    std::fs::remove_dir(env.path("b.txt")).unwrap();
    env.write("a.txt", "A");
    env.settle(written("a.txt"), Some(UID_A)).await;
    // Room for what is stored (7 bytes), none for a conflict copy of a.txt.
    env.fake.st.lock().unwrap().quota = Some(7);
    std::fs::rename(env.path("a.txt"), env.path("b.txt")).unwrap();
    env.settle(moved("a.txt", "b.txt"), Some(UID_A)).await;

    assert_eq!(
        env.fake.content("a.txt").as_deref(),
        Some("A"),
        "the renamed content stays on the server under its old name"
    );
    assert_eq!(env.fake.content("b.txt").as_deref(), Some("remote"));
    assert!(
        !env.fake.calls().iter().any(|c| c.starts_with("delete ")),
        "nothing deleted: {:?}",
        env.fake.calls()
    );
    assert!(env.syncer.known("a.txt").is_some());
    assert!(env.syncer.diverged.contains_key("b.txt"));
    assert_eq!(env.read("b.txt"), "A");
}

#[tokio::test]
async fn a_losing_local_edit_is_kept_as_a_conflict_copy_and_both_versions_are_stored() {
    let mut env = env();
    env.write("doc.txt", "v1");
    env.settle(written("doc.txt"), Some(UID_A)).await;
    // Meanwhile the user (or another VM) wrote version 2.
    env.fake.server_write("doc.txt", "server v2", AGENT_B);
    // This VM edits its copy of version 1.
    env.write("doc.txt", "local edit");
    env.fake.clear_calls();
    env.settle(written("doc.txt"), Some(UID_A)).await;

    let copy = format!("doc (conflict {}).txt", handle_of(AGENT_A));
    assert_eq!(env.read("doc.txt"), "server v2", "the higher version wins");
    assert_eq!(env.read(&copy), "local edit", "the losing copy is kept");
    assert_eq!(env.fake.content("doc.txt").as_deref(), Some("server v2"));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("local edit"));
    assert_eq!(env.syncer.known("doc.txt").unwrap().version, 2);
    assert_eq!(env.syncer.known(&copy).unwrap().version, 1);
    let mode = std::fs::metadata(env.path(&copy)).unwrap().mode() & 0o777;
    assert_eq!(mode, 0o660);
}

#[tokio::test]
async fn a_pull_over_unsynced_local_edits_keeps_them_as_a_conflict_copy() {
    let mut env = env();
    env.write("plan.md", "mine");
    env.fake.server_write("plan.md", "theirs", AGENT_B);
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    let copy = format!("plan (conflict {}).md", handle_of(AGENT_A));
    assert_eq!(env.read("plan.md"), "theirs");
    assert_eq!(env.read(&copy), "mine");
    assert_eq!(env.fake.content(&copy).as_deref(), Some("mine"));
}

/// The content of every regular file directly in the local `/shared`.
fn local_contents(env: &Env) -> Vec<String> {
    let mut out: Vec<_> = std::fs::read_dir(env.path(""))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.is_file())
        .map(|p| std::fs::read_to_string(p).unwrap())
        .collect();
    out.sort();
    out
}

/// The hook writes `content` to `rel` the first time an object is downloaded.
fn edit_during_download(env: &Env, rel: &str, content: &'static str) {
    let path = env.path(rel);
    let mut done = false;
    env.fake.st.lock().unwrap().on_download = Some(Box::new(move || {
        if !done {
            done = true;
            std::fs::write(&path, content).unwrap();
        }
    }));
}

#[tokio::test]
async fn an_edit_during_the_download_is_kept() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    env.fake.server_write("f.txt", "v2", AGENT_B);
    edit_during_download(&env, "f.txt", "during");
    env.syncer.pull().await.unwrap();

    assert!(
        local_contents(&env).contains(&"during".to_string()),
        "the edit is lost: {:?}",
        local_contents(&env)
    );
    let copy = format!("f (conflict {}).txt", handle_of(AGENT_A));
    assert_eq!(env.read("f.txt"), "v2");
    assert_eq!(env.read(&copy), "during");
    assert_eq!(env.fake.content(&copy).as_deref(), Some("during"));
}

#[tokio::test]
async fn a_file_made_during_the_download_of_a_new_file_is_kept() {
    let mut env = env();
    env.fake.server_write("n.txt", "theirs", AGENT_B);
    edit_during_download(&env, "n.txt", "mine");
    env.syncer.pull().await.unwrap();

    assert!(
        local_contents(&env).contains(&"mine".to_string()),
        "the new local file is lost: {:?}",
        local_contents(&env)
    );
    assert!(env.read("n.txt") == "theirs" || env.syncer.diverged.contains_key("n.txt"));
}

#[tokio::test]
async fn a_second_conflict_keeps_the_first_conflict_copy() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    let h = handle_of(AGENT_A);
    let copy = conflict_name("f.txt", &h);
    let copy2 = conflict_name("f.txt", &format!("{h} 2"));
    env.write("f.txt", "L1");
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.fake.content(&copy).as_deref(), Some("L1"));
    env.write("f.txt", "L2");
    env.fake.server_write("f.txt", "v3", AGENT_B);
    env.syncer.pull().await.unwrap();

    assert_eq!(env.fake.content(&copy).as_deref(), Some("L1"));
    assert_eq!(env.fake.content(&copy2).as_deref(), Some("L2"));
    assert_eq!(env.read(&copy), "L1");
    assert_eq!(env.read(&copy2), "L2");
    assert_eq!(env.read("f.txt"), "v3");
}

#[tokio::test]
async fn a_conflict_copy_never_replaces_another_writers_edit_of_that_name() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    let h = handle_of(AGENT_A);
    let copy = conflict_name("f.txt", &h);
    env.write("f.txt", "L1");
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.syncer.pull().await.unwrap();
    // The user (another VM) edits the conflict copy; this VM pulls it.
    env.fake.server_write(&copy, "B merged notes", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.write("f.txt", "L2");
    env.fake.server_write("f.txt", "v3", AGENT_B);
    env.syncer.pull().await.unwrap();

    assert_eq!(env.fake.content(&copy).as_deref(), Some("B merged notes"));
    assert_eq!(env.read(&copy), "B merged notes");
    let copy2 = conflict_name("f.txt", &format!("{h} 2"));
    assert_eq!(env.fake.content(&copy2).as_deref(), Some("L2"));
    assert_eq!(env.read("f.txt"), "v3");
}

#[tokio::test]
async fn a_conflict_copy_deleted_in_the_same_page_never_takes_the_only_copy_with_it() {
    let mut env = env();
    env.write("r.txt", "X");
    env.settle(written("r.txt"), Some(UID_A)).await;
    let copy = conflict_name("r.txt", &handle_of(AGENT_A));
    env.write("r.txt", "Y");
    env.fake.server_write("r.txt", "Z", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read(&copy), "Y");
    // The agent writes Y again; the user edits r.txt and then deletes the copy holding Y.
    env.write("r.txt", "Y");
    env.fake.server_write("r.txt", "W", AGENT_B);
    env.fake.server_delete(&copy);
    env.syncer.pull().await.unwrap();

    assert_eq!(env.read("r.txt"), "W");
    assert!(
        local_contents(&env).contains(&"Y".to_string()),
        "the local version is lost: {:?}",
        local_contents(&env)
    );
    let paths = env.fake.paths();
    assert!(
        paths
            .iter()
            .any(|p| env.fake.content(p).as_deref() == Some("Y")),
        "the server holds no copy of Y: {paths:?}"
    );
}

#[tokio::test]
async fn a_rescan_of_an_unchanged_diverged_file_makes_no_second_conflict_copy() {
    let mut env = env();
    std::fs::create_dir(env.path("f.txt")).unwrap();
    env.fake.server_write("f.txt", "remote", AGENT_B);
    env.syncer.pull().await.unwrap();
    std::fs::remove_dir(env.path("f.txt")).unwrap();
    env.write("f.txt", "mine");
    env.settle(written("f.txt"), Some(UID_A)).await;
    env.syncer.rescan().await.unwrap();
    env.syncer.rescan().await.unwrap();
    let copy = conflict_name("f.txt", &handle_of(AGENT_A));
    assert_eq!(env.fake.paths(), [copy.as_str(), "f.txt"]);
}
