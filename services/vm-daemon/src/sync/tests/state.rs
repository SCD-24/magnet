use super::*;
use crate::sync::state::{write_atomic, STATE_FORMAT};

#[tokio::test]
async fn a_failed_state_write_leaves_no_temp_file() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("state");
    std::fs::create_dir_all(target.join("in-the-way")).unwrap();
    assert!(write_atomic(&target, b"x").await.is_err());
    assert!(!dir.path().join("state.tmp").exists());
}

#[tokio::test]
async fn state_files_are_replaced_without_leftover_temp_files() {
    let mut env = env();
    env.fake.server_write("a.txt", "v1", AGENT_B);
    env.syncer.pull().await.unwrap();
    let mut names: Vec<_> = std::fs::read_dir(env.dir.path().join("state"))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert_eq!(
        names,
        [
            "shared.cursor",
            "shared.diverged",
            "shared.format",
            "shared.index"
        ]
    );
}

/// Pulls `a.txt` (server version 1), then restarts the syncer after `damage` has hit the state.
async fn restarted_after(damage: impl FnOnce(&Path)) -> Env {
    let mut env = env();
    env.fake.server_write("a.txt", "v1", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_ne!(env.syncer.cursor(), "");
    damage(&env.dir.path().join("state"));
    env.syncer = syncer(config(env.dir.path()), &env.fake, Some(AGENT_A));
    env.syncer.load().await;
    env.fake.clear_calls();
    env
}

async fn assert_relisted(env: &mut Env) {
    assert_eq!(env.syncer.cursor(), "");
    env.syncer.pull().await.unwrap();
    assert_eq!(env.fake.calls().first().map(String::as_str), Some("list "));
    assert_eq!(env.syncer.known("a.txt").map(|k| k.version), Some(1));
}

#[tokio::test]
async fn a_corrupt_index_resets_the_kept_cursor() {
    let mut env =
        restarted_after(|d| std::fs::write(d.join("shared.index"), "{not json").unwrap()).await;
    assert_relisted(&mut env).await;
}

#[tokio::test]
async fn a_missing_index_resets_the_kept_cursor() {
    let mut env = restarted_after(|d| std::fs::remove_file(d.join("shared.index")).unwrap()).await;
    assert_relisted(&mut env).await;
}

#[tokio::test]
async fn a_missing_diverged_list_resets_the_kept_cursor() {
    let mut env =
        restarted_after(|d| std::fs::remove_file(d.join("shared.diverged")).unwrap()).await;
    assert_relisted(&mut env).await;
}

#[tokio::test]
async fn a_state_without_its_format_marker_is_listed_again() {
    // The marker goes last: a crash before it, or state of an older daemon, has none.
    let mut env = restarted_after(|d| std::fs::remove_file(d.join("shared.format")).unwrap()).await;
    assert_relisted(&mut env).await;
}

#[tokio::test]
async fn an_intact_state_keeps_the_cursor() {
    let env = restarted_after(|_| {}).await;
    assert_ne!(env.syncer.cursor(), "");
}

#[tokio::test]
async fn state_from_an_older_daemon_is_listed_again_once() {
    let mut env = env();
    env.fake.server_write("a.txt", "v1", AGENT_B);
    env.syncer.pull().await.unwrap();
    // An older daemon (rolled back to) read the delete as a change, kept the deleted version as
    // known (the local file matched it) and moved its cursor past it; it leaves the marker.
    env.fake.server_delete("a.txt");
    let state = env.dir.path().join("state");
    std::fs::write(state.join("shared.cursor"), "2").unwrap();
    env.syncer = syncer(config(env.dir.path()), &env.fake, Some(AGENT_A));
    env.syncer.load().await;
    assert_eq!(env.syncer.cursor(), "");
    env.fake.clear_calls();
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    assert_eq!(env.fake.calls().first().map(String::as_str), Some("list "));
    assert!(!env.path("a.txt").exists());

    env.syncer = syncer(config(env.dir.path()), &env.fake, Some(AGENT_A));
    env.syncer.load().await;
    assert_eq!(env.syncer.cursor(), "2", "listed again only once");
}

#[tokio::test]
async fn an_edit_after_a_cursor_reset_is_pushed_against_the_server_version() {
    let mut env = restarted_after(|d| std::fs::write(d.join("shared.index"), "[]").unwrap()).await;
    env.syncer.pull().await.unwrap();
    env.write("a.txt", "v2 local");
    env.settle(written("a.txt"), Some(UID_A)).await;
    // An expected_version of 0 would be refused by the fake (a.txt exists at version 1).
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("v2 local"));
    assert_eq!(env.syncer.known("a.txt").map(|k| k.version), Some(2));
    let puts: Vec<_> = env
        .fake
        .calls()
        .into_iter()
        .filter(|c| c.starts_with("put "))
        .collect();
    assert_eq!(puts.len(), 1);
}

const NFD: &str = "cafe\u{301}.txt";
const NFC: &str = "caf\u{e9}.txt";

fn dir_names(env: &Env) -> Vec<String> {
    let mut names: Vec<_> = std::fs::read_dir(env.path(""))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

#[tokio::test]
async fn an_nfd_write_is_sent_and_renamed_locally_as_nfc() {
    let mut env = env();
    env.write(NFD, "one");
    env.settle(written(NFD), Some(UID_A)).await;
    assert_eq!(env.fake.paths(), [NFC]);
    assert_eq!(dir_names(&env), [NFC]);
    assert_eq!(env.syncer.known(NFC).unwrap().version, 1);
    env.fake.server_write(NFC, "two", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(dir_names(&env), [NFC], "no second local file");
    assert_eq!(env.read(NFC), "two");
}

#[tokio::test]
async fn an_nfd_directory_is_renamed_and_its_files_are_sent_as_nfc() {
    let mut env = env();
    env.write("cafe\u{301}/in.txt", "x");
    env.write("cafe\u{301}/nai\u{308}ve/deep.txt", "y");
    env.syncer.upload("cafe\u{301}", Some(UID_A)).await.unwrap();
    let mut paths = env.fake.paths();
    paths.sort();
    assert_eq!(paths, ["caf\u{e9}/in.txt", "caf\u{e9}/na\u{ef}ve/deep.txt"]);
    assert_eq!(env.read("caf\u{e9}/na\u{ef}ve/deep.txt"), "y");
}

#[tokio::test]
async fn a_taken_nfc_name_is_refused_and_nothing_is_overwritten() {
    let mut env = env();
    env.write(NFC, "existing");
    env.write(NFD, "agent");
    env.settle(written(NFD), Some(UID_A)).await;
    assert!(env.fake.calls().is_empty());
    assert_eq!(dir_names(&env), [NFD, NFC]);
    assert_eq!(env.read(NFC), "existing");
    assert_eq!(env.read(NFD), "agent");
    assert_eq!(env.syncer.next_due(), None, "a refusal is not retried");
    let err = env.syncer.upload(NFD, Some(UID_A)).await.unwrap_err();
    assert!(err.is_refused(), "{err}");
}

#[tokio::test]
async fn an_nfd_rename_source_finds_its_known_nfc_entry() {
    let mut env = env();
    env.write(NFC, "one");
    env.settle(written(NFC), Some(UID_A)).await;
    std::fs::rename(env.path(NFC), env.path("moved.txt")).unwrap();
    env.fake.clear_calls();
    env.settle(moved(NFD, "moved.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.paths(), ["moved.txt"]);
    assert_eq!(
        env.fake.calls(),
        [format!("move {NFC}>moved.txt {AGENT_A}")]
    );
}

#[tokio::test]
async fn an_nfd_delete_removes_its_known_nfc_entry() {
    let mut env = env();
    env.write(NFC, "one");
    env.settle(written(NFC), Some(UID_A)).await;
    std::fs::remove_file(env.path(NFC)).unwrap();
    env.settle(deleted(NFD), Some(UID_A)).await;
    assert_eq!(env.fake.paths(), Vec::<String>::new());
    assert!(env.syncer.known(NFC).is_none());
}

#[tokio::test]
async fn nfd_keys_of_a_persisted_index_are_normalized_on_load_keeping_the_higher_version() {
    let env = env();
    let state = env.dir.path().join("state");
    std::fs::create_dir_all(&state).unwrap();
    let index = format!(
        r#"{{"{NFD}":[5,"nfd"],"{NFC}":[3,"nfc"],"d/e{c}.txt":[1,"x"]}}"#,
        c = '\u{301}'
    );
    std::fs::write(state.join("shared.index"), index).unwrap();
    let diverged = format!(r#"{{"cafe{c}.md":[2,"d"]}}"#, c = '\u{301}');
    std::fs::write(state.join("shared.diverged"), diverged).unwrap();
    std::fs::write(state.join("shared.cursor"), "c1").unwrap();
    std::fs::write(state.join("shared.format"), format!("{STATE_FORMAT}\nc1")).unwrap();
    let mut s = syncer(config(env.dir.path()), &env.fake, Some(AGENT_A));
    s.load().await;
    assert_eq!(s.known("caf\u{e9}.txt").map(|k| k.version), Some(5));
    assert_eq!(
        s.known("caf\u{e9}.txt").map(|k| k.sha256.as_str()),
        Some("nfd")
    );
    assert_eq!(s.known("d/\u{e9}.txt").map(|k| k.version), Some(1));
    assert!(s.known("cafe\u{301}.txt").is_none());
    assert!(s.diverged.contains_key("caf\u{e9}.md"));
    assert_eq!(s.cursor(), "c1");
}

#[tokio::test]
async fn a_rescan_renames_an_unchanged_nfd_file_to_nfc_without_uploading_it() {
    let mut env = env();
    env.write(NFC, "one");
    env.settle(written(NFC), Some(UID_A)).await;
    std::fs::rename(env.path(NFC), env.path(NFD)).unwrap();
    env.fake.clear_calls();
    env.syncer.rescan().await.unwrap();
    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
    assert_eq!(dir_names(&env), [NFC]);
    env.fake.server_write(NFC, "two", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(dir_names(&env), [NFC], "no second local file");
    assert_eq!(env.read(NFC), "two");
}
