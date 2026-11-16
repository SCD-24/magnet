//! Unit tests for the `exec` options `cwd`, `safe` and `net`.

use serde_json::{json, Value};

use crate::input::{input_of, Input, EXEC_NET_REGISTRIES};

const EXEC: &str = "computer@1:exec";

// Takes the arguments by value so each case reads as one literal.
#[allow(clippy::needless_pass_by_value)]
fn exec(arguments: Value) -> Option<Vec<String>> {
    input_of(EXEC, &arguments).map(|i| {
        assert_eq!(i.kind, "exec");
        i.args
    })
}

fn strs(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| (*a).to_owned()).collect()
}

#[test]
fn plain_exec_keeps_two_args() {
    assert_eq!(
        exec(json!({"command": "ls", "timeout_s": 30})),
        Some(strs(&["ls", "30"]))
    );
    assert_eq!(
        exec(json!({"command": "ls", "timeout_s": 30, "safe": false})),
        Some(strs(&["ls", "30"]))
    );
}

#[test]
fn options_give_five_args() {
    let base = |extra: Value| {
        let mut a = json!({"command": "make", "timeout_s": 60});
        a.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        exec(a)
    };
    assert_eq!(
        base(json!({"cwd": "~/proj"})),
        Some(strs(&["make", "60", "proj", "", ""]))
    );
    assert_eq!(
        base(json!({"cwd": "~/proj", "safe": false})),
        Some(strs(&["make", "60", "proj", "", ""]))
    );
    assert_eq!(
        base(json!({"cwd": "~/proj/sub", "safe": true})),
        Some(strs(&["make", "60", "proj/sub", "true", ""]))
    );
    assert_eq!(
        base(json!({"cwd": "~/proj", "net": EXEC_NET_REGISTRIES})),
        Some(strs(&["make", "60", "proj", "", "registries"]))
    );
    assert_eq!(
        base(json!({"cwd": "~/proj", "safe": false, "net": "registries"})),
        Some(strs(&["make", "60", "proj", "", "registries"]))
    );
}

#[test]
fn invalid_options_map_to_nothing() {
    for extra in [
        json!({"safe": true}),
        json!({"net": "registries"}),
        json!({"safe": false, "net": "registries"}),
        json!({"cwd": "~/p", "safe": true, "net": "registries"}),
        json!({"cwd": "/"}),
        json!({"cwd": "~/"}),
        json!({"cwd": "~/a/../b"}),
        json!({"cwd": "~/a\\b"}),
        json!({"cwd": "proj"}),
        json!({"cwd": 5}),
        json!({"cwd": "~/p", "net": "other"}),
        json!({"cwd": "~/p", "net": true}),
        json!({"cwd": "~/p", "safe": "true"}),
        json!({"cwd": "~/p", "env": "x"}),
    ] {
        let mut a = json!({"command": "ls", "timeout_s": 30});
        a.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        assert_eq!(exec(a), None, "{extra}");
    }
}

#[test]
fn options_still_check_command_and_timeout() {
    assert_eq!(
        exec(json!({"command": "", "timeout_s": 30, "cwd": "~/p"})),
        None
    );
    assert_eq!(
        exec(json!({"command": "ls", "timeout_s": 0, "cwd": "~/p"})),
        None
    );
    assert_eq!(exec(json!({"command": "ls", "cwd": "~/p"})), None);
}

#[test]
fn exec_root_takes_no_option() {
    let root = "computer@1:exec_root";
    assert_eq!(
        input_of(
            root,
            &json!({"command": "id", "timeout_s": 30, "cwd": "~/p"})
        ),
        None
    );
    assert_eq!(
        input_of(
            root,
            &json!({"command": "id", "timeout_s": 30, "safe": false})
        ),
        None
    );
    assert_eq!(
        input_of(root, &json!({"command": "id", "timeout_s": 30})),
        Some(Input {
            kind: "exec_root",
            args: vec!["id".into(), "30".into()]
        })
    );
}
