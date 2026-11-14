use super::safety::{setgid_refused, skip, SETGID_WHY};
use super::*;

/// Syncs `rel` as `content`, then deletes it here: the delete reaches the server.
async fn synced_then_deleted_here(env: &mut Env, rel: &str, content: &str) {
    env.write(rel, content);
    env.settle(written(rel), Some(UID_A)).await;
    std::fs::remove_file(env.path(rel)).unwrap();
    env.settle(deleted(rel), Some(UID_A)).await;
    assert_eq!(env.fake.content(rel), None);
    assert!(env.syncer.known(rel).is_none());
}

#[tokio::test]
async fn a_file_deleted_and_recreated_here_survives_the_pull_of_its_tombstone() {
    let mut env = env();
    synced_then_deleted_here(&mut env, "out/a.json", "{}").await;
    // The agent writes the same bytes again; a pull runs before that write is handled.
    env.write("out/a.json", "{}");
    env.event(written("out/a.json"), Some(UID_A), 1_000);
    env.syncer.pull().await.unwrap();
    assert!(
        env.path("out/a.json").exists(),
        "the recreated file is kept"
    );
    env.flush(60_000).await;
    assert_eq!(env.read("out/a.json"), "{}");
    assert_eq!(env.fake.content("out/a.json").as_deref(), Some("{}"));
    assert_eq!(
        env.syncer.known("out/a.json").map(|k| k.version),
        Some(2),
        "the re-created path continues past the deleted version"
    );
}

#[tokio::test]
async fn a_relist_replaying_an_old_tombstone_leaves_a_recreated_file_alone() {
    let mut env = env();
    synced_then_deleted_here(&mut env, "a.txt", "same").await;
    env.syncer.pull().await.unwrap();
    // Recreated with no event seen (the watcher lost it), then the whole feed is listed again.
    env.write("a.txt", "same");
    env.syncer.cursor.clear();
    env.syncer.pull().await.unwrap();
    assert!(env.path("a.txt").exists(), "the recreated file is kept");
    env.flush(60_000).await;
    assert_eq!(env.read("a.txt"), "same");
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("same"));
}

#[tokio::test]
async fn a_waiting_local_write_keeps_a_synced_file_the_server_deleted() {
    let mut env = env();
    env.fake.server_write("a.txt", "x", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.server_delete("a.txt");
    // The agent rewrites the same bytes; the pull runs before that write is handled.
    env.write("a.txt", "x");
    env.event(written("a.txt"), Some(UID_A), 1_000);
    assert_eq!(env.syncer.pull().await.unwrap(), 0);
    assert!(env.path("a.txt").exists(), "the rewritten file is kept");
    env.flush(60_000).await;
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("x"));
}

#[tokio::test]
async fn a_file_moved_over_a_synced_name_survives_a_tombstone_pulled_while_the_move_is_sent() {
    let mut env = env();
    env.write("a.txt", "same");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.write("r.txt", "same");
    env.settle(written("r.txt"), Some(UID_A)).await;
    // The user edits a.txt and deletes r.txt while the agent moves a.txt over r.txt: the move
    // is refused as stale, and the pull it runs lists the tombstone of r.txt.
    env.fake.server_write("a.txt", "edited", AGENT_B);
    env.fake.server_delete("r.txt");
    std::fs::rename(env.path("a.txt"), env.path("r.txt")).unwrap();
    env.settle(moved("a.txt", "r.txt"), Some(UID_A)).await;
    assert!(env.path("r.txt").exists(), "the moved file is kept");
    assert_eq!(env.read("r.txt"), "same");
    assert_eq!(env.fake.content("r.txt").as_deref(), Some("same"));
    assert_eq!(env.read("a.txt"), "edited");
}

#[tokio::test]
async fn a_failed_unlink_keeps_the_synced_version_for_the_retry() {
    if setgid_refused() {
        skip(
            "a_failed_unlink_keeps_the_synced_version_for_the_retry",
            SETGID_WHY,
        );
        return;
    }
    let mut env = env();
    env.fake.server_write("d/a.txt", "x", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.server_delete("d/a.txt");
    let dir = env.path("d");
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    let failed = env.syncer.pull().await;
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o770)).unwrap();
    assert!(failed.is_err(), "{failed:?}");
    assert_eq!(env.syncer.known("d/a.txt").map(|k| k.version), Some(1));
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    assert!(!env.path("d/a.txt").exists());
    assert!(env.syncer.known("d/a.txt").is_none());
}

#[tokio::test]
async fn a_write_due_in_the_same_flush_keeps_its_file_from_a_tombstone_pulled_meanwhile() {
    let mut env = env();
    env.write("a.txt", "a");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.write("b.txt", "b");
    env.settle(written("b.txt"), Some(UID_A)).await;
    // The user deletes a.txt and edits b.txt; the agent edits b.txt and rewrites a.txt with the
    // same bytes. Both writes fall due in one flush: b's push conflicts and pulls the tombstone.
    env.fake.server_delete("a.txt");
    env.fake.server_write("b.txt", "b theirs", AGENT_B);
    env.write("b.txt", "b mine");
    env.write("a.txt", "a");
    env.event(written("b.txt"), Some(UID_A), 1_000);
    env.event(written("a.txt"), Some(UID_A), 1_001);
    env.flush(2_000).await;
    assert!(env.path("a.txt").exists(), "the rewritten file is kept");
    env.flush(60_000).await;
    assert_eq!(env.read("a.txt"), "a");
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("a"));
}

#[tokio::test]
async fn a_tombstone_older_than_the_synced_version_leaves_the_file_alone() {
    let mut env = env();
    env.write("a.txt", "v1");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.write("a.txt", "v2");
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert_eq!(env.syncer.known("a.txt").map(|k| k.version), Some(2));
    // A deletion of version 1 is listed after this VM synced version 2.
    {
        let mut st = env.fake.st.lock().unwrap();
        st.seq += 1;
        let tombstone = fake::Tombstone {
            version: 1,
            sha256: sha_hex(b"v2"),
            seq: st.seq,
        };
        st.tombstones.insert("a.txt".into(), tombstone);
    }
    assert_eq!(env.syncer.pull().await.unwrap(), 0);
    assert_eq!(env.read("a.txt"), "v2");
    assert_eq!(env.syncer.known("a.txt").map(|k| k.version), Some(2));
}

#[test]
fn the_fake_never_repeats_a_version_at_a_path() {
    let fake = Fake::default();
    let version = |p: &str| fake.st.lock().unwrap().files[p].version;
    fake.server_write("a.txt", "1", AGENT_B);
    fake.server_write("a.txt", "2", AGENT_B);
    fake.server_delete("a.txt");
    fake.server_write("a.txt", "3", AGENT_B);
    assert_eq!(version("a.txt"), 3);
    fake.server_write("b.txt", "b", AGENT_B);
    fake.server_delete("a.txt");
    fake.server_move("b.txt", "a.txt", AGENT_B);
    assert_eq!(version("a.txt"), 4);
}
