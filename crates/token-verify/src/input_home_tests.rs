//! Unit tests for the mapping of `files@1` calls on `~/` paths to home inputs.

use serde_json::{json, Value};

use crate::input::{
    input_of, is_control_free, is_home_file, is_home_read, Input, CONTROL_FREE_KINDS,
    HOME_FILE_KINDS,
};
use crate::input_home::{
    HOME_GLOB_RESULTS_MAX, HOME_GREP_RESULTS_MAX, HOME_PATH_MAX_BYTES, HOME_READ_MAX_CHARS_MAX,
    HOME_WRITE_MAX_BYTES,
};

const SHA: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

// Takes the arguments by value so each case reads as one literal.
#[allow(clippy::needless_pass_by_value)]
fn files(action: &str, args: Value) -> Option<Input> {
    input_of(&format!("files@1:{action}"), &args)
}

// Returns an `Option` so each case compares against the mapping's result directly.
#[allow(clippy::unnecessary_wraps)]
fn home(kind: &'static str, args: &[&str]) -> Option<Input> {
    Some(Input {
        kind,
        args: args.iter().map(|&a| a.to_owned()).collect(),
    })
}

#[test]
fn read_maps_path_offset_and_max_chars() {
    assert_eq!(
        files("read", json!({"path": "~/repos/app/src/a.ts"})),
        home("home_read", &["repos/app/src/a.ts", "", ""])
    );
    let args = json!({"path": "~/a", "offset": 0, "max_chars": HOME_READ_MAX_CHARS_MAX});
    assert_eq!(files("read", args), home("home_read", &["a", "0", "24000"]));
}

#[test]
fn invalid_read_arguments_map_to_nothing() {
    for bad in [
        json!({"path": "~/a", "offset": -1}),
        json!({"path": "~/a", "max_chars": 0}),
        json!({"path": "~/a", "max_chars": HOME_READ_MAX_CHARS_MAX + 1}),
        json!({"path": "~/a", "max_chars": "5"}),
        json!({"path": "~/a", "extra": 1}),
    ] {
        assert_eq!(files("read", bad.clone()), None, "{bad}");
    }
}

#[test]
fn list_maps_prefix_and_cursor() {
    assert_eq!(
        files("list", json!({"prefix": "~/repos"})),
        home("home_list", &["repos", ""])
    );
    assert_eq!(
        files("list", json!({"prefix": "~/repos/", "cursor": "repos/b"})),
        home("home_list", &["repos/", "repos/b"])
    );
}

#[test]
fn invalid_list_arguments_map_to_nothing() {
    for bad in [
        json!({}),
        json!({"path": "~/repos"}),
        json!({"prefix": "~/repos", "cursor": 5}),
    ] {
        assert_eq!(files("list", bad.clone()), None, "{bad}");
    }
}

#[test]
fn grep_maps_path_pattern_ignore_case_and_max_results() {
    assert_eq!(
        files("grep", json!({"path": "~/src", "pattern": "fn main"})),
        home("home_grep", &["src", "fn main", "", ""])
    );
    let args = json!({"path": "~/src", "pattern": "x", "ignore_case": true, "max_results": 100});
    assert_eq!(
        files("grep", args),
        home("home_grep", &["src", "x", "true", "100"])
    );
}

#[test]
fn invalid_grep_arguments_map_to_nothing() {
    for bad in [
        json!({"path": "~/src"}),
        json!({"path": "~/src", "pattern": 5}),
        json!({"path": "~/src", "pattern": "x", "ignore_case": "yes"}),
        json!({"path": "~/src", "pattern": "x", "max_results": 0}),
        json!({"path": "~/src", "pattern": "x", "max_results": HOME_GREP_RESULTS_MAX + 1}),
    ] {
        assert_eq!(files("grep", bad.clone()), None, "{bad}");
    }
}

#[test]
fn glob_maps_path_pattern_and_max_results() {
    assert_eq!(
        files("glob", json!({"path": "~/src", "pattern": "**/*.rs"})),
        home("home_glob", &["src", "**/*.rs", ""])
    );
    let args = json!({"path": "~/src", "pattern": "*", "max_results": HOME_GLOB_RESULTS_MAX});
    assert_eq!(files("glob", args), home("home_glob", &["src", "*", "200"]));
}

#[test]
fn invalid_glob_arguments_map_to_nothing() {
    for bad in [
        json!({"path": "~/src"}),
        json!({"path": "~/src", "pattern": "*", "max_results": HOME_GLOB_RESULTS_MAX + 1}),
        json!({"path": "~/src", "pattern": "*", "ignore_case": true}),
    ] {
        assert_eq!(files("glob", bad.clone()), None, "{bad}");
    }
}

#[test]
fn write_maps_path_content_sha_and_must_not_exist() {
    assert_eq!(
        files("write", json!({"path": "~/a.txt", "content": "hi"})),
        home("home_write", &["a.txt", "hi", "", ""])
    );
    let longest = "a".repeat(HOME_WRITE_MAX_BYTES);
    let args = json!({"path": "~/a", "content": longest, "expected_sha256": SHA});
    assert_eq!(
        files("write", args),
        home("home_write", &["a", &longest, SHA, ""])
    );
    let args = json!({"path": "~/a", "content": "", "expected_version": 0});
    assert_eq!(
        files("write", args),
        home("home_write", &["a", "", "", "1"])
    );
}

#[test]
fn invalid_write_arguments_map_to_nothing() {
    let too_long = "a".repeat(HOME_WRITE_MAX_BYTES + 1);
    for bad in [
        json!({"path": "~/a"}),
        json!({"path": "~/a", "content": too_long}),
        json!({"path": "~/a", "content": "x", "expected_version": 1}),
        json!({"path": "~/a", "content": "x", "expected_version": "0"}),
        json!({"path": "~/a", "content": "x", "expected_sha256": SHA.to_uppercase()}),
        json!({"path": "~/a", "content": "x", "expected_sha256": &SHA[1..]}),
        json!({"path": "~/a", "content": "x", "expected_sha256": ""}),
    ] {
        assert_eq!(files("write", bad.clone()), None, "{bad}");
    }
}

#[test]
fn edit_normalises_a_single_edit_into_edits_json() {
    let edits_json = |s: &str| serde_json::from_str::<Value>(s).unwrap();
    let single = files(
        "edit",
        json!({"path": "~/a", "old_string": "x", "new_string": "y"}),
    )
    .unwrap();
    assert_eq!(single.kind, "home_edit");
    assert_eq!(single.args[0], "a");
    assert_eq!(
        edits_json(&single.args[1]),
        json!([{"old_string": "x", "new_string": "y"}])
    );
    assert_eq!(single.args[2], "");
    let edits =
        json!([{"old_string": "a", "new_string": "b"}, {"old_string": "c", "new_string": ""}]);
    let many = files(
        "edit",
        json!({"path": "~/a", "edits": edits.clone(), "expected_sha256": SHA}),
    )
    .unwrap();
    assert_eq!(edits_json(&many.args[1]), edits);
    assert_eq!(many.args[2], SHA);
}

#[test]
fn invalid_edit_arguments_map_to_nothing() {
    let one = json!([{"old_string": "a", "new_string": "b"}]);
    for bad in [
        json!({"path": "~/a"}),
        json!({"path": "~/a", "old_string": "x"}),
        json!({"path": "~/a", "new_string": "y"}),
        json!({"path": "~/a", "edits": one, "old_string": "x", "new_string": "y"}),
        json!({"path": "~/a", "edits": []}),
        json!({"path": "~/a", "edits": [{"old_string": "a"}]}),
        json!({"path": "~/a", "edits": [{"old_string": "a", "new_string": 1}]}),
        json!({"path": "~/a", "edits": [{"old_string": "a", "new_string": "b", "x": 1}]}),
        json!({"path": "~/a", "edits": one, "expected_version": 1}),
        json!({"path": "~/a", "edits": one, "expected_version": 0}),
    ] {
        assert_eq!(files("edit", bad.clone()), None, "{bad}");
    }
}

#[test]
fn delete_maps_path_and_sha() {
    assert_eq!(
        files("delete", json!({"path": "~/a"})),
        home("home_delete", &["a", ""])
    );
    assert_eq!(
        files("delete", json!({"path": "~/a", "expected_sha256": SHA})),
        home("home_delete", &["a", SHA])
    );
}

#[test]
fn invalid_delete_arguments_map_to_nothing() {
    for bad in [
        json!({"path": "~/a", "expected_version": 0}),
        json!({"path": "~/a", "expected_version": 3}),
        json!({"path": "~/a", "expected_sha256": "xyz"}),
    ] {
        assert_eq!(files("delete", bad.clone()), None, "{bad}");
    }
}

#[test]
fn bad_home_paths_map_to_nothing() {
    let too_long = format!("~/{}", "a".repeat(HOME_PATH_MAX_BYTES + 1));
    let longest = "a".repeat(HOME_PATH_MAX_BYTES);
    assert_eq!(
        files("read", json!({"path": format!("~/{longest}")})),
        home("home_read", &[&longest, "", ""])
    );
    for bad in [
        "~/",
        "~/../etc/passwd",
        "~/a/../b",
        "~/a/..",
        "~/a\0b",
        "~/a\\b",
    ] {
        assert_eq!(files("read", json!({"path": bad})), None, "{bad:?}");
    }
    assert_eq!(files("read", json!({"path": too_long})), None);
    assert_eq!(
        files("read", json!({"path": "~/a..b/..c"})).map(|i| i.args[0].clone()),
        Some("a..b/..c".to_owned())
    );
}

#[test]
fn files_calls_off_the_home_map_to_nothing() {
    for path in ["/report.pdf", "notes.md", "~", "~x/a", " ~/a", "uploads/a"] {
        assert_eq!(files("read", json!({"path": path})), None, "{path}");
        assert_eq!(files("delete", json!({"path": path})), None, "{path}");
    }
    assert_eq!(files("list", json!({"prefix": "/"})), None);
    assert_eq!(files("grep", json!({"pattern": "x"})), None);
    let view = json!({"path": "~/a", "version": 1, "sha256": SHA});
    assert_eq!(files("view", view), None);
    assert_eq!(files("move", json!({"path": "~/a"})), None);
    assert_eq!(files("read", json!([])), None);
    assert_eq!(input_of("files@2:read", &json!({"path": "~/a"})), None);
}

#[test]
fn computer_calls_are_unchanged() {
    assert_eq!(
        input_of("computer@1:move", &json!({"x": 1, "y": 2})),
        home("move", &["1", "2"])
    );
    assert_eq!(input_of("computer@1:read", &json!({"path": "~/a"})), None);
}

#[test]
fn home_kinds_are_their_own_list() {
    for kind in HOME_FILE_KINDS {
        assert!(is_home_file(kind), "{kind}");
        assert!(!is_control_free(kind), "{kind}");
        assert!(!CONTROL_FREE_KINDS.contains(&kind), "{kind}");
    }
    for kind in ["home_read", "home_list", "home_grep", "home_glob"] {
        assert!(is_home_read(kind), "{kind}");
    }
    for kind in [
        "home_write",
        "home_edit",
        "home_delete",
        "home_reads",
        "home",
        "read",
    ] {
        assert!(!is_home_read(kind), "{kind}");
    }
    for kind in ["home", "HOME_READ", "home_read_x", "read", "list_programs"] {
        assert!(!is_home_file(kind), "{kind}");
    }
}
