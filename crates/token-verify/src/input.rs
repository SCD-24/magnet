//! Mapping of a pinned `computer@1:` tool call to a desktop input for the VM daemon's
//! `AgentInput`. The computer runtime and the daemon derive the input the same way, so the
//! daemon can check that an input matches the tool call its action token was minted for.

use std::collections::HashSet;

use serde_json::Value;

const TOOL_PREFIX: &str = "computer@1:";

/// Smallest `exec` timeout, in seconds.
pub const EXEC_TIMEOUT_MIN_S: i64 = 1;
/// Largest `exec` timeout, in seconds.
pub const EXEC_TIMEOUT_MAX_S: i64 = 600;
/// Fewest packages one `install_packages` call names.
pub const INSTALL_PACKAGES_MIN: usize = 1;
/// Most packages one `install_packages` call names.
pub const INSTALL_PACKAGES_MAX: usize = 10;
/// Shortest package name, in bytes: one leading character and at least one more.
const PACKAGE_NAME_MIN: usize = 2;
/// Longest package name, in bytes.
const PACKAGE_NAME_MAX: usize = 63;

/// One input action for the VM daemon's `AgentInput`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Input {
    /// `move`, `click`, `scroll`, `type`, `key`, `exec`, `install`, `ui_tree` or `screenshot`.
    pub kind: &'static str,
    /// The kind's arguments, as the daemon expects them.
    pub args: Vec<String>,
}

fn text(args: &Value, key: &str) -> Option<String> {
    match args.get(key)? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) if n.is_i64() || n.is_u64() => Some(n.to_string()),
        _ => None,
    }
}

/// `exec` needs a non-empty string command and an integer timeout within the allowed range.
fn exec_args_valid(args: &Value) -> bool {
    let command_ok = args
        .get("command")
        .and_then(Value::as_str)
        .is_some_and(|c| !c.is_empty());
    let timeout_ok = args
        .get("timeout_s")
        .and_then(Value::as_i64)
        .is_some_and(|t| (EXEC_TIMEOUT_MIN_S..=EXEC_TIMEOUT_MAX_S).contains(&t));
    command_ok && timeout_ok
}

/// A `click` carries `x` and `y` together, both integers, or neither.
fn click_keys(args: &Value) -> Option<&'static [&'static str]> {
    let is_int = |k: &str| args.get(k).and_then(Value::as_i64).is_some();
    match (args.get("x"), args.get("y")) {
        (None, None) => Some(&["button"]),
        (Some(_), Some(_)) if is_int("x") && is_int("y") => Some(&["button", "x", "y"]),
        _ => None,
    }
}

/// `packages` in `install_packages` is an array of 1 to 10 unique names, each matching
/// `^[a-z0-9][a-z0-9+.-]{1,62}$`; the names come back in order.
fn install_args(arguments: &Value) -> Option<Vec<String>> {
    if arguments.as_object()?.len() != 1 {
        return None;
    }
    let names = arguments.get("packages")?.as_array()?;
    if !(INSTALL_PACKAGES_MIN..=INSTALL_PACKAGES_MAX).contains(&names.len()) {
        return None;
    }
    let packages = names
        .iter()
        .map(|v| v.as_str().filter(|s| package_name_ok(s)).map(str::to_owned))
        .collect::<Option<Vec<_>>>()?;
    let unique: HashSet<&str> = packages.iter().map(String::as_str).collect();
    (unique.len() == packages.len()).then_some(packages)
}

/// Whether `name` matches `^[a-z0-9][a-z0-9+.-]{1,62}$`.
fn package_name_ok(name: &str) -> bool {
    let bytes = name.as_bytes();
    let alnum = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    (PACKAGE_NAME_MIN..=PACKAGE_NAME_MAX).contains(&bytes.len())
        && bytes.first().is_some_and(alnum)
        && bytes[1..]
            .iter()
            .all(|b| alnum(b) || matches!(b, b'+' | b'.' | b'-'))
}

/// Maps a pinned tool reference and its arguments to a desktop input. `None` for anything this
/// runtime cannot perform; the daemon validates the values again before touching the host.
#[must_use]
pub fn input_of(tool_ref: &str, arguments: &Value) -> Option<Input> {
    let name = tool_ref.strip_prefix(TOOL_PREFIX)?;
    let obj = arguments.as_object()?;
    let (kind, keys): (&'static str, &[&str]) = match name {
        "move" => ("move", &["x", "y"]),
        "click" => ("click", click_keys(arguments)?),
        "scroll" => ("scroll", &["direction"]),
        "type" => ("type", &["text"]),
        "key" => ("key", &["combo"]),
        "exec" => ("exec", &["command", "timeout_s"]),
        "install_packages" => {
            return install_args(arguments).map(|args| Input {
                kind: "install",
                args,
            })
        }
        "ui_tree" => ("ui_tree", &[]),
        "screenshot" => ("screenshot", &[]),
        _ => return None,
    };
    if obj.len() != keys.len() {
        return None;
    }
    if kind == "exec" && !exec_args_valid(arguments) {
        return None;
    }
    let args = keys
        .iter()
        .map(|k| text(arguments, k))
        .collect::<Option<Vec<_>>>()?;
    Some(Input { kind, args })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
}
