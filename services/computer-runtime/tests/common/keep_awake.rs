//! The behaviour every `KeepAwakeStore` shares, run against the in-memory and the Postgres store.

use computer_runtime::desktop::ProgramLogMark;
use computer_runtime::keep_awake::{KeepAwakeRow, KeepAwakeStore};
use computer_runtime::store::VmRow;

/// Check time of the rows `behaves_as_a_keep_awake_store` writes first.
pub const CHECK_AT: i64 = 5_000;
/// When it asks.
pub const ASKED_AT: i64 = 5_010;

/// A fresh row of program `name` of `agent` on `vm`, due at [`CHECK_AT`] and not asked.
pub fn row(vm: &VmRow, agent: &str, name: &str, task: &str) -> KeepAwakeRow {
    KeepAwakeRow {
        vm_id: vm.id.clone(),
        agent_id: agent.to_owned(),
        user_id: vm.user_id.clone(),
        name: name.to_owned(),
        task_id: task.to_owned(),
        check_at: CHECK_AT,
        notified_at: 0,
        minutes: None,
        log_mark: None,
        auto_renewals: 0,
    }
}

/// Names of `rows`, as `agent:name`.
fn names(rows: &[KeepAwakeRow]) -> Vec<String> {
    rows.iter()
        .map(|r| format!("{}:{}", r.agent_id, r.name))
        .collect()
}

/// Puts, replaces, asks once, renews, drops by name, by agent and by VM (stale holder first) on
/// the RUNNING `vm`, as agents `a` and `b` (`a` < `b`) with task `task`. Asks exactly three times.
pub async fn behaves_as_a_keep_awake_store(
    store: &dyn KeepAwakeStore,
    vm: &VmRow,
    (a, b): (&str, &str),
    task: &str,
) {
    for (agent, name) in [(b, "web"), (a, "web"), (a, "api")] {
        store
            .put_keep_awake(&row(vm, agent, name, task))
            .await
            .unwrap();
    }
    let rows = store.keep_awake_rows(vm).await.unwrap();
    assert_eq!(
        names(&rows),
        [format!("{a}:api"), format!("{a}:web"), format!("{b}:web")]
    );
    replaces_and_asks_once(store, vm, a, task).await;
    keeps_marks_and_renews_under_guards(store, vm, a, task).await;
    drops_by_name_agent_and_vm(store, vm, a, b).await;
}

const MARK: ProgramLogMark = ProgramLogMark {
    size: 7,
    mtime_ns: 1_795_214_849_000_000_001,
};

/// The row of `a`'s `web` as `replaces_and_asks_once` left it, asked and replaced by a fresh one,
/// then: a baseline is stored only while it is unasked and due as read; a renewal moves the check
/// once per count, stores the mark, and a put of a plain row sets the columns back.
async fn keeps_marks_and_renews_under_guards(
    store: &dyn KeepAwakeStore,
    vm: &VmRow,
    a: &str,
    task: &str,
) {
    let find = |rows: Vec<KeepAwakeRow>| {
        rows.into_iter()
            .find(|r| r.agent_id == a && r.name == "web")
            .unwrap()
    };
    let web = KeepAwakeRow {
        minutes: Some(30),
        ..row(vm, a, "web", task)
    };
    store.put_keep_awake(&web).await.unwrap();
    let stored = find(store.keep_awake_rows(vm).await.unwrap());
    assert_eq!(stored, web, "minutes round-trip; no mark yet, count 0");

    let stale = KeepAwakeRow {
        check_at: CHECK_AT + 99,
        ..web.clone()
    };
    assert!(!store.record_log_mark(&stale, MARK).await.unwrap());
    assert!(store.record_log_mark(&web, MARK).await.unwrap());
    let stored = find(store.keep_awake_rows(vm).await.unwrap());
    assert_eq!(stored.log_mark, Some(MARK));
    assert_eq!((stored.check_at, stored.auto_renewals), (CHECK_AT, 0));

    let next = ProgramLogMark {
        size: 9,
        mtime_ns: MARK.mtime_ns + 5,
    };
    assert!(!store
        .auto_renew(&stale, CHECK_AT + 1_800, next)
        .await
        .unwrap());
    let counted = KeepAwakeRow {
        auto_renewals: 1,
        ..web.clone()
    };
    assert!(!store
        .auto_renew(&counted, CHECK_AT + 1_800, next)
        .await
        .unwrap());
    assert!(store
        .auto_renew(&web, CHECK_AT + 1_800, next)
        .await
        .unwrap());
    assert!(
        !store
            .auto_renew(&web, CHECK_AT + 3_600, next)
            .await
            .unwrap(),
        "a second scan holding the same row renews nothing"
    );
    let renewed = find(store.keep_awake_rows(vm).await.unwrap());
    assert_eq!(
        renewed,
        KeepAwakeRow {
            check_at: CHECK_AT + 1_800,
            auto_renewals: 1,
            log_mark: Some(next),
            ..web.clone()
        }
    );
    assert!(store.mark_check_due(&renewed, ASKED_AT).await.unwrap());
    assert!(
        !store.record_log_mark(&renewed, MARK).await.unwrap(),
        "an asked row keeps its mark"
    );
    let asked = KeepAwakeRow {
        notified_at: ASKED_AT,
        ..renewed.clone()
    };
    assert!(!store.auto_renew(&asked, CHECK_AT + 9, MARK).await.unwrap());

    store
        .put_keep_awake(&row(vm, a, "web", task))
        .await
        .unwrap();
    assert_eq!(
        find(store.keep_awake_rows(vm).await.unwrap()),
        row(vm, a, "web", task)
    );
}

/// Replaces `a`'s `web` row, asks it once, renews it and asks it again.
async fn replaces_and_asks_once(store: &dyn KeepAwakeStore, vm: &VmRow, a: &str, task: &str) {
    let web = row(vm, a, "web", task);
    let moved = KeepAwakeRow {
        check_at: CHECK_AT + 1,
        ..web.clone()
    };
    store.put_keep_awake(&moved).await.unwrap();
    assert!(
        !store.mark_check_due(&web, ASKED_AT).await.unwrap(),
        "a stale check_at asks nothing"
    );
    assert!(store.mark_check_due(&moved, ASKED_AT).await.unwrap());
    assert!(
        !store.mark_check_due(&moved, ASKED_AT + 1).await.unwrap(),
        "asked once"
    );
    let asked = store.keep_awake_rows(vm).await.unwrap();
    let asked = asked
        .iter()
        .find(|r| r.agent_id == a && r.name == "web")
        .unwrap();
    assert_eq!(
        asked,
        &KeepAwakeRow {
            notified_at: ASKED_AT,
            ..moved.clone()
        }
    );

    store.put_keep_awake(&web).await.unwrap();
    assert!(
        store.mark_check_due(&web, ASKED_AT).await.unwrap(),
        "a renewed row is asked again"
    );
}

/// Drops `a`'s `api` row, then `a`'s rows, then the VM's, of the rows
/// [`behaves_as_a_keep_awake_store`] left.
async fn drops_by_name_agent_and_vm(store: &dyn KeepAwakeStore, vm: &VmRow, a: &str, b: &str) {
    store
        .drop_keep_awake(&vm.user_id, &vm.id, a, "api")
        .await
        .unwrap();
    let rows = store.keep_awake_rows(vm).await.unwrap();
    assert_eq!(names(&rows), [format!("{a}:web"), format!("{b}:web")]);
    store
        .drop_agent_keep_awake(&vm.user_id, &vm.id, a)
        .await
        .unwrap();
    let rows = store.keep_awake_rows(vm).await.unwrap();
    assert_eq!(names(&rows), [format!("{b}:web")]);

    let stale = VmRow {
        version: vm.version - 1,
        ..vm.clone()
    };
    store.clear_vm_keep_awake(&stale).await.unwrap();
    assert_eq!(
        store.keep_awake_rows(vm).await.unwrap().len(),
        1,
        "a stale holder clears nothing"
    );
    store.clear_vm_keep_awake(vm).await.unwrap();
    assert_eq!(store.keep_awake_rows(vm).await.unwrap(), []);
}
