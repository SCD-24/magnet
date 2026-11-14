//! Unit tests for the mapping of `computer@1` tools to desktop inputs.

use serde_json::{json, Value};

use crate::input::{
    input_of, is_control_free, Input, EXEC_TIMEOUT_MAX_S, EXEC_TIMEOUT_MIN_S, INSTALL_PACKAGES_MAX,
    PACKAGE_NAME_MAX, PROGRAM_COMMAND_MAX_CHARS, PROGRAM_LOG_LINES_DEFAULT, PROGRAM_LOG_LINES_MAX,
    PROGRAM_NAME_MAX_CHARS, SCROLL_AMOUNT_MAX, SET_VALUE_MAX_BYTES, WAIT_TEXT_MAX_CHARS,
    WAIT_TIMEOUT_MAX_S, WAIT_TIMEOUT_MIN_S,
};

#[test]
fn tools_map_to_desktop_inputs() {
    let v = |s: &str| serde_json::from_str::<Value>(s).unwrap();
    assert_eq!(
        input_of("computer@1:move", &v(r#"{"x":10,"y":20}"#)),
        Some(Input {
            kind: "move",
            args: vec!["10".into(), "20".into()]
        })
    );
    assert_eq!(
        input_of("computer@1:click", &v(r#"{"button":"1"}"#)).map(|i| i.kind),
        Some("click")
    );
    assert_eq!(
        input_of("computer@1:type", &v(r#"{"text":"hi"}"#)).map(|i| i.args),
        Some(vec!["hi".to_string()])
    );
    assert_eq!(
        input_of("computer@1:key", &v(r#"{"combo":"ctrl+l"}"#))
            .unwrap()
            .kind,
        "key"
    );
    assert_eq!(
        input_of("computer@1:scroll", &v(r#"{"direction":"up"}"#))
            .unwrap()
            .kind,
        "scroll"
    );
}

#[test]
fn click_takes_optional_integer_coordinates_together() {
    let click = |a: Value| input_of("computer@1:click", &a);
    assert_eq!(
        click(json!({"button": "1"})).map(|i| i.args),
        Some(vec!["1".to_string()])
    );
    assert_eq!(
        click(json!({"button": "1", "x": 10, "y": 20})),
        Some(Input {
            kind: "click",
            args: vec!["1".into(), "10".into(), "20".into()]
        })
    );
    for bad in [
        json!({"button": "1", "x": 10}),
        json!({"button": "1", "y": 20}),
        json!({"x": 10, "y": 20}),
        json!({"button": "1", "x": 1.5, "y": 2}),
        json!({"button": "1", "x": "10", "y": "20"}),
        json!({"button": "1", "x": 1, "y": 2, "z": 3}),
    ] {
        assert_eq!(click(bad), None);
    }
}

#[test]
fn exec_ui_tree_and_screenshot_map_with_strict_args() {
    let v = |s: &str| serde_json::from_str::<Value>(s).unwrap();
    assert_eq!(
        input_of(
            "computer@1:exec",
            &v(r#"{"command":"ls -l","timeout_s":30}"#)
        ),
        Some(Input {
            kind: "exec",
            args: vec!["ls -l".into(), "30".into()]
        })
    );
    for edge in [EXEC_TIMEOUT_MIN_S, EXEC_TIMEOUT_MAX_S] {
        let a = serde_json::json!({"command": "true", "timeout_s": edge});
        assert!(input_of("computer@1:exec", &a).is_some());
    }
    for (tool, kind) in [("ui_tree", "ui_tree"), ("screenshot", "screenshot")] {
        assert_eq!(
            input_of(&format!("computer@1:{tool}"), &v("{}")),
            Some(Input { kind, args: vec![] })
        );
        assert_eq!(
            input_of(&format!("computer@1:{tool}"), &v(r#"{"x":1}"#)),
            None
        );
    }
}

#[test]
fn invalid_exec_args_map_to_nothing() {
    let v = |s: &str| serde_json::from_str::<Value>(s).unwrap();
    let exec = |a: Value| input_of("computer@1:exec", &a);
    assert_eq!(exec(v(r#"{"command":"","timeout_s":30}"#)), None);
    assert_eq!(exec(v(r#"{"command":5,"timeout_s":30}"#)), None);
    assert_eq!(exec(v(r#"{"command":"ls"}"#)), None);
    assert_eq!(exec(v(r#"{"command":"ls","timeout_s":"30"}"#)), None);
    assert_eq!(exec(v(r#"{"command":"ls","timeout_s":1.5}"#)), None);
    assert_eq!(
        exec(v(r#"{"command":"ls","timeout_s":30,"cwd":"/"}"#)),
        None
    );
    let below = serde_json::json!({"command": "ls", "timeout_s": EXEC_TIMEOUT_MIN_S - 1});
    let above = serde_json::json!({"command": "ls", "timeout_s": EXEC_TIMEOUT_MAX_S + 1});
    assert_eq!(exec(below), None);
    assert_eq!(exec(above), None);
}

#[test]
fn unsupported_or_malformed_inputs_map_to_nothing() {
    let v = |s: &str| serde_json::from_str::<Value>(s).unwrap();
    assert_eq!(input_of("computer@1:format", &v("{}")), None);
    assert_eq!(input_of("computer@2:click", &v(r#"{"button":"1"}"#)), None);
    assert_eq!(input_of("shell@1:click", &v(r#"{"button":"1"}"#)), None);
    assert_eq!(input_of("computer@1:click", &v("{}")), None);
    assert_eq!(
        input_of("computer@1:click", &v(r#"{"button":"1","extra":1}"#)),
        None
    );
    assert_eq!(input_of("computer@1:click", &v(r#"{"button":1.5}"#)), None);
    assert_eq!(input_of("computer@1:click", &v("[1]")), None);
}

#[test]
fn scroll_takes_an_optional_amount_and_optional_coordinates_together() {
    let scroll = |a: Value| input_of("computer@1:scroll", &a).map(|i| i.args);
    let s = |v: &[&str]| v.iter().map(|x| (*x).to_string()).collect::<Vec<_>>();
    assert_eq!(scroll(json!({"direction": "up"})), Some(s(&["up"])));
    let max = SCROLL_AMOUNT_MAX;
    assert_eq!(
        scroll(json!({"direction": "up", "amount": max})),
        Some(s(&["up", "20"]))
    );
    let at = json!({"direction": "down", "x": 5, "y": 6});
    assert_eq!(scroll(at), Some(s(&["down", "1", "5", "6"])));
    let all = json!({"direction": "down", "amount": 3, "x": 5, "y": 6});
    assert_eq!(scroll(all), Some(s(&["down", "3", "5", "6"])));
    for bad in [
        json!({"direction": "up", "amount": 0}),
        json!({"direction": "up", "amount": max + 1}),
        json!({"direction": "up", "amount": "2"}),
        json!({"direction": "up", "x": 5}),
        json!({"direction": "up", "x": 5, "y": 1.5}),
        json!({"direction": "up", "extra": 1}),
        json!({"amount": 2}),
    ] {
        assert_eq!(scroll(bad.clone()), None, "{bad}");
    }
}

#[test]
fn wait_for_fills_in_its_defaults_and_rejects_bad_bounds() {
    let wait = |a: Value| input_of("computer@1:wait_for", &a);
    let s = |v: &[&str]| v.iter().map(|x| (*x).to_string()).collect::<Vec<_>>();
    let args = Some(s(&["Saved", "10", "false"]));
    assert_eq!(
        wait(json!({"text": "Saved"})).map(|i| (i.kind, i.args)),
        args.map(|a| ("wait_for", a))
    );
    let full = json!({"text": "é".repeat(WAIT_TEXT_MAX_CHARS), "timeout_s": 30, "gone": true});
    assert_eq!(wait(full).unwrap().args[1..], s(&["30", "true"]));
    for bad in [
        json!({}),
        json!({"text": ""}),
        json!({"text": "a".repeat(WAIT_TEXT_MAX_CHARS + 1)}),
        json!({"text": 5}),
        json!({"text": "a", "timeout_s": WAIT_TIMEOUT_MIN_S - 1}),
        json!({"text": "a", "timeout_s": WAIT_TIMEOUT_MAX_S + 1}),
        json!({"text": "a", "timeout_s": "5"}),
        json!({"text": "a", "gone": "true"}),
        json!({"text": "a", "extra": 1}),
    ] {
        assert_eq!(wait(bad.clone()), None, "{bad}");
    }
}

#[test]
fn set_value_needs_integer_coordinates_and_a_bounded_string_value() {
    let set = |a: Value| input_of("computer@1:set_value", &a);
    let ok = set(json!({"x": 1, "y": 2, "value": "7"})).unwrap();
    assert_eq!(
        (ok.kind, ok.args),
        ("set_value", vec!["1".into(), "2".into(), "7".into()])
    );
    let longest = "v".repeat(SET_VALUE_MAX_BYTES);
    assert!(set(json!({"x": 1, "y": 2, "value": longest})).is_some());
    for bad in [
        json!({"x": 1, "y": 2}),
        json!({"x": 1, "value": "v"}),
        json!({"x": 1, "y": 2, "value": 7}),
        json!({"x": 1, "y": 2, "value": "v".repeat(SET_VALUE_MAX_BYTES + 1)}),
        json!({"x": 1, "y": 2, "value": "a\0b"}),
        json!({"x": "1", "y": 2, "value": "v"}),
        json!({"x": 1, "y": 2, "value": "v", "extra": 1}),
    ] {
        assert_eq!(set(bad.clone()), None, "{bad}");
    }
}

#[test]
fn install_packages_maps_to_install_with_the_names_in_order() {
    let install = |a: Value| input_of("computer@1:install_packages", &a);
    assert_eq!(
        install(json!({"packages": ["curl"]})),
        Some(Input {
            kind: "install",
            args: vec!["curl".into()]
        })
    );
    let names: Vec<String> = (0..INSTALL_PACKAGES_MAX)
        .map(|i| format!("pkg{i}"))
        .collect();
    assert_eq!(
        install(json!({ "packages": names })).map(|i| i.args),
        Some(names)
    );
    assert_eq!(
        install(json!({"packages": ["a+b", "c.d-e", "0x"]})).map(|i| i.args),
        Some(vec!["a+b".into(), "c.d-e".into(), "0x".into()])
    );
    let longest = format!("a{}", "b".repeat(PACKAGE_NAME_MAX - 1));
    assert!(install(json!({ "packages": [longest] })).is_some());
}

#[test]
fn invalid_install_packages_map_to_nothing() {
    let install = |a: Value| input_of("computer@1:install_packages", &a);
    let eleven: Vec<String> = (0..=INSTALL_PACKAGES_MAX)
        .map(|i| format!("p{i:02}"))
        .collect();
    let too_long = format!("a{}", "b".repeat(PACKAGE_NAME_MAX));
    for bad in [
        json!({}),
        json!({"packages": []}),
        json!({"packages": "curl"}),
        json!({"packages": {"0": "curl"}}),
        json!({"packages": eleven}),
        json!({"packages": [5]}),
        json!({"packages": [null]}),
        json!({"packages": ["curl", "curl"]}),
        json!({"packages": ["x"]}),
        json!({"packages": ["Curl"]}),
        json!({"packages": ["-curl"]}),
        json!({"packages": ["+curl"]}),
        json!({"packages": ["cu_rl"]}),
        json!({"packages": ["cu rl"]}),
        json!({"packages": ["cürl"]}),
        json!({"packages": [too_long]}),
        json!({"packages": ["curl"], "extra": 1}),
    ] {
        assert_eq!(install(bad.clone()), None, "{bad}");
    }
}

// Takes the arguments by value so each case reads as one literal.
#[allow(clippy::needless_pass_by_value)]
fn program_input(action: &str, args: Value) -> Option<Input> {
    input_of(&format!("computer@1:{action}"), &args)
}

// Returns an `Option` so it compares directly with `input_of`.
#[allow(clippy::unnecessary_wraps)]
fn input(kind: &'static str, args: &[&str]) -> Option<Input> {
    Some(Input {
        kind,
        args: args.iter().map(|a| (*a).to_owned()).collect(),
    })
}

#[test]
fn program_actions_map_to_inputs_with_defaults_filled_in() {
    assert_eq!(
        program_input(
            "start_program",
            json!({"name": "web-1_a", "command": "python3 -m http.server"})
        ),
        input("start_program", &["web-1_a", "python3 -m http.server"])
    );
    assert_eq!(
        program_input(
            "start_program",
            json!({"name": "web", "command": "ls", "display": true})
        ),
        input("start_program", &["web", "ls", "true"])
    );
    assert_eq!(
        program_input(
            "start_program",
            json!({"name": "web", "command": "ls", "display": false})
        ),
        input("start_program", &["web", "ls"])
    );
    assert_eq!(
        program_input(
            "start_program",
            json!({"name": "web", "command": "ls", "desktop": true})
        ),
        input("start_program", &["web", "ls", "desktop"])
    );
    assert_eq!(
        program_input(
            "start_program",
            json!({"name": "web", "command": "ls", "desktop": false})
        ),
        input("start_program", &["web", "ls"])
    );
    assert_eq!(
        program_input(
            "start_program",
            json!({"name": "web", "command": "ls", "desktop": false, "display": true})
        ),
        input("start_program", &["web", "ls", "true"])
    );
    assert_eq!(
        program_input("list_programs", json!({})),
        input("list_programs", &[])
    );
    assert_eq!(
        program_input("program_logs", json!({"name": "web"})),
        input(
            "program_logs",
            &["web", &PROGRAM_LOG_LINES_DEFAULT.to_string()]
        )
    );
    assert_eq!(
        program_input("program_logs", json!({"name": "web", "tail_lines": 5})),
        input("program_logs", &["web", "5"])
    );
    assert_eq!(
        program_input("stop_program", json!({"name": "web"})),
        input("stop_program", &["web"])
    );
}

#[test]
fn program_names_and_commands_at_their_limits_are_accepted() {
    let longest = format!("a{}", "b".repeat(PROGRAM_NAME_MAX_CHARS - 1));
    let command = "x".repeat(PROGRAM_COMMAND_MAX_CHARS);
    assert!(program_input(
        "start_program",
        json!({"name": longest, "command": command})
    )
    .is_some());
    let lines = json!({"name": "web", "tail_lines": PROGRAM_LOG_LINES_MAX});
    assert!(program_input("program_logs", lines).is_some());
}

#[test]
fn invalid_program_arguments_map_to_nothing() {
    let too_long_name = "a".repeat(PROGRAM_NAME_MAX_CHARS + 1);
    let too_long_command = "x".repeat(PROGRAM_COMMAND_MAX_CHARS + 1);
    let bad_name = |action: &str, name: Value| {
        let mut args = json!({"name": name});
        if action == "start_program" {
            args["command"] = json!("ls");
        }
        program_input(action, args)
    };
    for action in ["start_program", "program_logs", "stop_program"] {
        for name in [
            json!(""),
            json!("Web"),
            json!("-web"),
            json!("_web"),
            json!("we b"),
            json!("web/../x"),
            json!(too_long_name),
            json!(5),
            json!(null),
        ] {
            assert_eq!(bad_name(action, name.clone()), None, "{action} {name}");
        }
    }
    for bad in [
        json!({"name": "web"}),
        json!({"command": "ls"}),
        json!({"name": "web", "command": ""}),
        json!({"name": "web", "command": "a\u{0}b"}),
        json!({"name": "web", "command": too_long_command}),
        json!({"name": "web", "command": 7}),
        json!({"name": "web", "command": "ls", "extra": 1}),
        json!({"name": "web", "command": "ls", "display": "true"}),
        json!({"name": "web", "command": "ls", "display": 1}),
        json!({"name": "web", "command": "ls", "display": null}),
        json!({"name": "web", "command": "ls", "display": true, "extra": 1}),
        json!({"name": "web", "command": "ls", "desktop": "true"}),
        json!({"name": "web", "command": "ls", "desktop": 1}),
        json!({"name": "web", "command": "ls", "desktop": null}),
        json!({"name": "web", "command": "ls", "desktop": true, "display": true}),
        json!({"name": "web", "command": "ls", "desktop": true, "extra": 1}),
    ] {
        assert_eq!(program_input("start_program", bad.clone()), None, "{bad}");
    }
}

#[test]
fn invalid_program_logs_stop_and_list_arguments_map_to_nothing() {
    for bad in [
        json!({}),
        json!({"name": "web", "tail_lines": 0}),
        json!({"name": "web", "tail_lines": PROGRAM_LOG_LINES_MAX + 1}),
        json!({"name": "web", "tail_lines": "5"}),
        json!({"name": "web", "tail_lines": 1.5}),
        json!({"name": "web", "extra": 1}),
    ] {
        assert_eq!(program_input("program_logs", bad.clone()), None, "{bad}");
    }
    assert_eq!(program_input("stop_program", json!({})), None);
    assert_eq!(
        program_input("stop_program", json!({"name": "web", "extra": 1})),
        None
    );
    assert_eq!(program_input("list_programs", json!({"name": "web"})), None);
}

#[test]
fn only_the_four_exact_program_kinds_are_control_free() {
    for kind in [
        "list_programs",
        "program_logs",
        "stop_program",
        "keep_program_awake",
    ] {
        assert!(is_control_free(kind), "{kind}");
    }
    for kind in [
        "screenshot",
        "ui_tree",
        "wait_for",
        "exec",
        "start_program",
        "click",
        "type",
        "key",
        "scroll",
        "set_value",
        "install",
        "stop_program_x",
        "xstop_program",
        "stop_programs",
        "STOP_PROGRAM",
        " stop_program",
        "",
    ] {
        assert!(!is_control_free(kind), "{kind:?}");
    }
}
