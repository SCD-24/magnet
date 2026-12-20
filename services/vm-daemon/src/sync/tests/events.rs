use super::*;

#[test]
fn conflict_names_keep_the_directory_and_extension() {
    assert_eq!(
        conflict_name("doc.txt", "ab12cd"),
        "doc (conflict ab12cd).txt"
    );
    assert_eq!(
        conflict_name("d/e/a.tar.gz", "h"),
        "d/e/a.tar (conflict h).gz"
    );
    assert_eq!(conflict_name("README", "h"), "README (conflict h)");
    assert_eq!(conflict_name(".bashrc", "h"), ".bashrc (conflict h)");
    assert_eq!(handle_of(AGENT_A), "9g5faa");
}

#[test]
fn scratch_names_are_recognised() {
    for n in [
        ".~lock.a#",
        "a.swp",
        "a.swo",
        "a.crdownload",
        "d/.~x/y",
        "x.crdownload/y",
        "repo/.git/HEAD",
        "app/node_modules/pkg/index.js",
        "src/__pycache__/mod.cpython-312.pyc",
        "env/.venv/bin/python",
        ".pytest_cache/v/cache/stepwise",
        ".DS_Store",
        "draft.tmp",
        "download.part",
    ] {
        assert!(is_ignored(n), "{n}");
    }
    for n in [
        "a.txt",
        "swp",
        "d/crdownload",
        "~backup",
        "rooms/r1/tmp/note.md",
        "agents/a1/tmp/draft.md",
    ] {
        assert!(!is_ignored(n), "{n}");
    }
}

#[test]
fn renames_to_and_from_scratch_names_become_writes_and_deletes() {
    assert_eq!(
        normalize(moved("a.crdownload", "a.pdf")),
        Some(written("a.pdf"))
    );
    assert_eq!(
        normalize(moved("a.txt", "a.txt.swp")),
        Some(deleted("a.txt"))
    );
    assert_eq!(normalize(moved("a.swp", "b.swp")), None);
    assert_eq!(normalize(moved("a", "b")), Some(moved("a", "b")));
    assert_eq!(normalize(deleted("x.swp")), None);
}

#[test]
fn the_debouncer_folds_a_write_then_rename_into_one_write_of_the_new_name() {
    let t0 = Instant::now();
    let mut d = Debouncer::new(DEBOUNCE);
    d.push(
        FsEvent {
            change: written("a.txt"),
            uid: Some(1),
        },
        t0,
    );
    d.push(
        FsEvent {
            change: moved("a.txt", "b.txt"),
            uid: Some(2),
        },
        t0 + Duration::from_millis(10),
    );
    let due = d.take_due(t0 + Duration::from_secs(2));
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].event.change, written("b.txt"));
    assert_eq!(due[0].event.uid, Some(1), "the writer keeps the credit");
    assert!(d.is_empty());
}

#[test]
fn a_write_after_a_rename_keeps_both() {
    let t0 = Instant::now();
    let mut d = Debouncer::new(DEBOUNCE);
    d.push(
        FsEvent {
            change: moved("a", "b"),
            uid: None,
        },
        t0,
    );
    d.push(
        FsEvent {
            change: written("b"),
            uid: None,
        },
        t0 + Duration::from_millis(5),
    );
    let due = d.take_due(t0 + Duration::from_secs(1));
    assert_eq!(due.len(), 1);
    assert!(due[0].also_write);
    assert_eq!(due[0].event.change, moved("a", "b"));
}

#[test]
fn a_delete_supersedes_a_pending_write() {
    let t0 = Instant::now();
    let mut d = Debouncer::new(DEBOUNCE);
    d.push(
        FsEvent {
            change: written("a"),
            uid: None,
        },
        t0,
    );
    d.push(
        FsEvent {
            change: deleted("a"),
            uid: None,
        },
        t0,
    );
    let due = d.take_due(t0 + DEBOUNCE);
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].event.change, deleted("a"));
}

#[test]
fn requeue_delays_double_up_to_the_cap_and_the_last_attempt_is_a_drop() {
    let t0 = Instant::now();
    let mut d = Debouncer::new(DEBOUNCE);
    d.push(
        FsEvent {
            change: written("a"),
            uid: None,
        },
        t0,
    );
    let mut due = d.take_due(t0 + DEBOUNCE).remove(0);
    let secs = [5, 10, 20, 40, 80, 160, 300, 300, 300];
    let mut now = t0 + DEBOUNCE;
    for want in secs {
        assert!(!d.requeue(due, now), "still within its tries");
        assert_eq!(d.next_due(), Some(now + Duration::from_secs(want)));
        now = d.next_due().unwrap();
        due = d.take_due(now).remove(0);
    }
    assert!(d.requeue(due, now), "the tenth failure is a drop");
    assert!(d.is_empty());
}

#[test]
fn a_requeued_event_replaced_by_a_newer_one_is_not_a_drop() {
    let t0 = Instant::now();
    let mut d = Debouncer::new(DEBOUNCE);
    let event = FsEvent {
        change: written("a"),
        uid: None,
    };
    d.push(event.clone(), t0);
    let due = d.take_due(t0 + DEBOUNCE).remove(0);
    d.push(event, t0 + DEBOUNCE);
    assert!(!d.requeue(due, t0 + DEBOUNCE));
    assert_eq!(d.take_due(t0 + Duration::from_secs(600)).len(), 1);
}

#[test]
fn wake_is_a_wall_clock_jump() {
    let now = SystemTime::now();
    assert!(!woke_up(now, now + Duration::from_secs(1), WAKE_GAP));
    assert!(woke_up(now, now + Duration::from_secs(600), WAKE_GAP));
    assert!(
        !woke_up(now + Duration::from_secs(5), now, WAKE_GAP),
        "clock went back"
    );
}

#[test]
fn the_passwd_resolver_maps_agent_users_in_the_agent_uid_range() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("passwd");
    std::fs::write(
        &file,
        "root:x:0:0:root:/root:/bin/bash\n\
         agent-01arz3ndektsv4rrffq69g5faa:x:20001:20001::/home/a:/bin/bash\n\
         agent-01arz3ndektsv4rrffq69g5fab:x:20002:20002::/home/b:/bin/bash\n\
         agent-01arz3ndektsv4rrffq69g5fac:x:5:5::/home/c:/bin/bash\n\
         agent-nonsense:x:20003:20003::/home/d:/bin/bash\n",
    )
    .unwrap();
    let r = PasswdResolver::new(&file);
    assert_eq!(r.agent_for_uid(20_001).as_deref(), Some(AGENT_A));
    assert_eq!(r.agent_for_uid(20_002).as_deref(), Some(AGENT_B));
    assert_eq!(r.agent_for_uid(0), None);
    assert_eq!(r.agent_for_uid(5), None);
    assert_eq!(r.agent_for_uid(20_003), None);
    assert_eq!(r.any_agent().as_deref(), Some(AGENT_A));
    assert!(r.has_agent(AGENT_B));
    assert!(
        !r.has_agent("01ARZ3NDEKTSV4RRFFQ69G5FAC"),
        "uid outside the agent range"
    );
    assert!(
        !r.has_agent("01arz3ndektsv4rrffq69g5fab"),
        "ids are upper case"
    );
}
