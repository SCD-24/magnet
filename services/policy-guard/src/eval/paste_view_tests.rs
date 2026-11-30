use serde_json::{json, Value};

use super::*;

const PATH: &str = "uploads/01ARZ3NDEKTSV4RRFFQ69G5FAV/note.txt";
const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_SHA: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const VIEW: &str = "files@1:view";

fn user_task() -> TaskPrincipal {
    TaskPrincipal {
        user_id: "U".into(),
        owner_agent_id: Some("A".into()),
        mode: "normal".into(),
        definition_version: Some(1),
        goal: None,
        hop: 0,
        delegation_depth: 0,
        requested_by: Some("user".into()),
        routine_id: None,
        inherited_taint: Vec::new(),
        unattended: false,
        goal_author: None,
    }
}

fn args() -> Value {
    json!({"path": PATH, "version": 2, "sha256": SHA})
}

fn paste_ref() -> Value {
    json!({"path": PATH, "version": 2, "sha256": SHA, "name": "Pasted text",
           "mediaType": "text/plain", "size": 5, "source": "paste"})
}

fn file(content_type: &str) -> PastedFileRow {
    PastedFileRow {
        version: 2,
        sha256: SHA.into(),
        content_type: content_type.into(),
    }
}

/// The user's web-app message pasting [`PATH`], with its stored text row.
fn row() -> PasteViewRow {
    PasteViewRow {
        event_type: "message.received".into(),
        trust: "user".into(),
        source: "web-app".into(),
        attachments: json!([paste_ref()]),
        file: Some(file("text/plain")),
    }
}

fn web() -> Vec<String> {
    vec!["web".to_string()]
}

/// The labels left after a view of `args` by `tp` with `row` found.
fn after(tp: &TaskPrincipal, tool_ref: &str, args: &Value, row: PasteViewRow) -> Vec<String> {
    let call = ViewCall {
        tool_ref,
        args,
        tp,
        is_sub: false,
    };
    labels_after_paste_view::<()>(web(), &call, Ok(Some(row)))
}

fn after_row(row: PasteViewRow) -> Vec<String> {
    after(&user_task(), VIEW, &args(), row)
}

#[test]
fn a_view_of_the_users_own_paste_adds_no_web_label() {
    assert_eq!(after_row(row()), Vec::<String>::new());
    let mut charset = row();
    charset.file = Some(file(" Text/Plain; charset=utf-8"));
    assert_eq!(after_row(charset), Vec::<String>::new());
}

#[test]
fn only_the_web_label_is_dropped() {
    let (tp, a) = (user_task(), args());
    let call = ViewCall {
        tool_ref: VIEW,
        args: &a,
        tp: &tp,
        is_sub: false,
    };
    let labels = vec!["web".to_string(), "other".to_string()];
    let got = labels_after_paste_view::<()>(labels, &call, Ok(Some(row())));
    assert_eq!(got, ["other"]);
}

#[test]
fn another_version_or_sha_in_the_call_keeps_web() {
    let tp = user_task();
    for a in [
        json!({"path": PATH, "version": 3, "sha256": SHA}),
        json!({"path": PATH, "version": 2, "sha256": OTHER_SHA}),
        json!({"path": format!("/{PATH}"), "version": 2, "sha256": SHA}),
        json!({"path": PATH, "version": "2", "sha256": SHA}),
        json!({"path": PATH, "sha256": SHA}),
    ] {
        assert_eq!(after(&tp, VIEW, &a, row()), web(), "{a}");
    }
}

#[test]
fn a_stored_row_of_another_version_or_sha_keeps_web() {
    let mut newer = row();
    newer.file = Some(PastedFileRow {
        version: 3,
        ..file("text/plain")
    });
    assert_eq!(after_row(newer), web());
    let mut changed = row();
    changed.file = Some(PastedFileRow {
        sha256: OTHER_SHA.into(),
        ..file("text/plain")
    });
    assert_eq!(after_row(changed), web());
    let mut gone = row();
    gone.file = None;
    assert_eq!(after_row(gone), web());
}

#[test]
fn a_ref_of_another_version_or_sha_keeps_web() {
    for (key, value) in [("version", json!(3)), ("sha256", json!(OTHER_SHA))] {
        let mut r = paste_ref();
        r[key] = value;
        let mut other = row();
        other.attachments = json!([r]);
        assert_eq!(after_row(other), web(), "{key}");
    }
}

/// The starting message carries no paste of the file: its paste is on another message.
#[test]
fn a_paste_only_on_another_message_keeps_web() {
    let mut other = row();
    other.attachments = Value::Null;
    assert_eq!(after_row(other), web());
    let mut empty = row();
    empty.attachments = json!([]);
    assert_eq!(after_row(empty), web());
}

#[test]
fn a_non_paste_upload_keeps_web() {
    let mut plain = paste_ref();
    plain.as_object_mut().unwrap().remove("source");
    let mut upload = row();
    upload.attachments = json!([plain]);
    assert_eq!(after_row(upload), web());
    let mut other = paste_ref();
    other["source"] = json!("upload");
    let mut labelled = row();
    labelled.attachments = json!([other]);
    assert_eq!(after_row(labelled), web());
}

#[test]
fn a_non_text_content_type_keeps_web() {
    for ct in [
        "application/pdf",
        "image/png",
        "text/html",
        "text/plain-x",
        "application/octet-stream",
        "",
    ] {
        let mut other = row();
        other.file = Some(file(ct));
        assert_eq!(after_row(other), web(), "{ct}");
    }
}

#[test]
fn a_failed_or_empty_lookup_keeps_web() {
    let (tp, a) = (user_task(), args());
    let call = ViewCall {
        tool_ref: VIEW,
        args: &a,
        tp: &tp,
        is_sub: false,
    };
    assert_eq!(labels_after_paste_view(web(), &call, Err("db down")), web());
    assert_eq!(labels_after_paste_view::<()>(web(), &call, Ok(None)), web());
}

#[test]
fn another_event_type_trust_or_source_keeps_web() {
    let mut typed = row();
    typed.event_type = "agent.reply".into();
    let mut trusted = row();
    trusted.trust = "untrusted".into();
    let mut channel = row();
    channel.source = "channel-gateway".into();
    for other in [typed, trusted, channel] {
        assert_eq!(after_row(other), web());
    }
}

#[test]
fn a_task_the_user_did_not_start_keeps_web() {
    let a = args();
    let mut agent = user_task();
    agent.requested_by = Some("agent:01ARZ3NDEKTSV4RRFFQ69G5FAV".into());
    let mut unset = user_task();
    unset.requested_by = None;
    let mut hop = user_task();
    hop.hop = 1;
    let mut delegated = user_task();
    delegated.delegation_depth = 1;
    let mut routine = user_task();
    routine.routine_id = Some("R".into());
    for tp in [agent, unset, hop, delegated, routine] {
        assert_eq!(after(&tp, VIEW, &a, row()), web(), "{tp:?}");
    }
}

#[test]
fn a_sub_agent_child_keeps_web() {
    let (tp, a) = (user_task(), args());
    let call = ViewCall {
        tool_ref: VIEW,
        args: &a,
        tp: &tp,
        is_sub: true,
    };
    assert_eq!(paste_lookup_path(&call, &web()), None);
    assert_eq!(
        labels_after_paste_view::<()>(web(), &call, Ok(Some(row()))),
        web()
    );
}

#[test]
fn another_tool_is_unchanged_and_never_looked_up() {
    let (tp, a) = (user_task(), args());
    for tool_ref in [
        "files@1:read",
        "files@2:view",
        "files@1:view2",
        "computer@1:view",
    ] {
        assert_eq!(after(&tp, tool_ref, &a, row()), web(), "{tool_ref}");
        let call = ViewCall {
            tool_ref,
            args: &a,
            tp: &tp,
            is_sub: false,
        };
        assert_eq!(paste_lookup_path(&call, &web()), None, "{tool_ref}");
    }
}

#[test]
fn no_labels_means_no_lookup() {
    let (tp, a) = (user_task(), args());
    let call = ViewCall {
        tool_ref: VIEW,
        args: &a,
        tp: &tp,
        is_sub: false,
    };
    assert_eq!(paste_lookup_path(&call, &[]), None);
    assert_eq!(paste_lookup_path(&call, &web()), Some(PATH));
    let got = labels_after_paste_view::<()>(Vec::new(), &call, Ok(Some(row())));
    assert_eq!(got, Vec::<String>::new());
}
