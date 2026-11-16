use super::*;
use crate::files::parse::{
    scope, scope_list, scope_prefix, scope_read, scope_write, HOME_CALL_INVALID,
};

#[test]
fn calls_parse_strictly() {
    let a = |tool: &str, args: Value| action_of(&format!("files@1:{tool}"), &args);
    assert_eq!(
        a("read", json!({"path": "a"})),
        Some(Action::Read {
            path: "a".into(),
            offset: 0,
            max_chars: MAX_READ_CHARS
        })
    );
    assert_eq!(
        a("list", json!({})),
        Some(Action::List {
            prefix: String::new(),
            cursor: None
        })
    );
    assert!(a("read", json!({})).is_none());
    assert!(a("read", json!({"path": 1})).is_none());
    assert!(a("read", json!({"path": "a", "extra": 1})).is_none());
    assert!(a("read", json!({"path": "a", "offset": -1})).is_none());
    assert!(a("write", json!({"path": "a"})).is_none());
    assert!(a(
        "write",
        json!({"path": "a", "content": "x", "expected_version": 1.5})
    )
    .is_none());
    assert!(a("rename", json!({"path": "a"})).is_none());
    assert!(action_of("computer@1:read", &json!({"path": "a"})).is_none());
    assert!(action_of("files@2:read", &json!({"path": "a"})).is_none());
    assert!(a("read", json!([1])).is_none());
}

#[test]
fn scope_write_mirrors_scope_read() {
    assert_eq!(
        scope_write(AGENT, "a.md").unwrap(),
        (format!("agents/{AGENT}/a.md"), false)
    );
    assert_eq!(
        scope_write(AGENT, "/a/b.md").unwrap(),
        ("a/b.md".to_string(), true)
    );
    assert_eq!(scope_write(AGENT, "/../x"), Err(PATH_OUTSIDE));
    assert_eq!(scope_write(AGENT, "/foo"), Ok(("foo".to_string(), true)));
    assert_eq!(scope_write(AGENT, "/"), Err("invalid_path"));
}

#[test]
fn scope_accepts_ordinary_relative_paths_and_nothing_else() {
    assert_eq!(
        scope(AGENT, "a/b.md").unwrap(),
        format!("agents/{AGENT}/a/b.md")
    );
    assert_eq!(
        scope(AGENT, "..a/%zz").unwrap(),
        format!("agents/{AGENT}/..a/%zz")
    );
    assert_eq!(scope(AGENT, ""), Err("invalid_path"));
    assert_eq!(scope(AGENT, "a/"), Err("invalid_path"));
    assert_eq!(scope(AGENT, "a//b"), Err("invalid_path"));
    assert_eq!(scope("", "a"), Err(PATH_OUTSIDE));
    assert_eq!(scope("x/y", "a"), Err(PATH_OUTSIDE));
    assert_eq!(scope_prefix(AGENT, "").unwrap(), format!("agents/{AGENT}/"));
    assert_eq!(
        scope_prefix(AGENT, "d/").unwrap(),
        format!("agents/{AGENT}/d/")
    );
    assert_eq!(
        scope_prefix(AGENT, "d/na").unwrap(),
        format!("agents/{AGENT}/d/na")
    );
}

#[test]
fn scope_write_keeps_the_shared_root_away_from_other_agents_and_uploads() {
    for bad in [
        "/agents/other/x.md",
        "/agents/other",
        "/agents",
        "/agents/x.md",
        "/uploads/a/b.png",
        "/uploads",
        "/agents/%2e%2e/other/x",
    ] {
        assert_eq!(scope_write(AGENT, bad), Err(PATH_OUTSIDE), "{bad}");
    }
    let own = format!("/agents/{AGENT}/notes.md");
    assert_eq!(
        scope_write(AGENT, &own).unwrap(),
        (format!("agents/{AGENT}/notes.md"), false),
        "B9: the own folder through the shared root is the relative path"
    );
    // B10: no climbing out of the own folder into another agent's.
    for bad in [
        format!("/agents/{AGENT}/../other/x"),
        format!("/agents/{AGENT}/%2e%2e/other/x"),
    ] {
        assert_eq!(scope_write(AGENT, &bad), Err(PATH_OUTSIDE), "{bad}");
    }
}

#[test]
fn a_home_path_never_becomes_a_stored_path() {
    for home in ["~", "~/", "~/a.md", "~/repos/app/src/a.ts", "~/d/"] {
        assert_eq!(scope(AGENT, home), Err(HOME_CALL_INVALID), "{home}");
        assert_eq!(scope_read(AGENT, home), Err(HOME_CALL_INVALID), "{home}");
        assert_eq!(scope_write(AGENT, home), Err(HOME_CALL_INVALID), "{home}");
        assert_eq!(scope_prefix(AGENT, home), Err(HOME_CALL_INVALID), "{home}");
        assert_eq!(scope_list(AGENT, home), Err(HOME_CALL_INVALID), "{home}");
    }
    // Only `~` itself or a `~/` start names the home folder.
    assert_eq!(
        scope(AGENT, "~notes.md").unwrap(),
        format!("agents/{AGENT}/~notes.md")
    );
    assert_eq!(
        scope(AGENT, "a/~/b.md").unwrap(),
        format!("agents/{AGENT}/a/~/b.md")
    );
}
