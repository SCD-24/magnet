use super::*;
use crate::files::parse::scope_prefix;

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
