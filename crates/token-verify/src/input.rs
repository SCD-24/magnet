//! Mapping of a pinned `computer@1:` tool call to a desktop input for the VM daemon's
//! `AgentInput`. The computer runtime and the daemon derive the input the same way, so the
//! daemon can check that an input matches the tool call its action token was minted for.

use serde_json::Value;

const TOOL_PREFIX: &str = "computer@1:";

/// One input action for the VM daemon's `AgentInput`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Input {
    /// `move`, `click`, `scroll`, `type` or `key`.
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

/// Maps a pinned tool reference and its arguments to a desktop input. `None` for anything this
/// runtime cannot perform; the daemon validates the values again before touching the host.
#[must_use]
pub fn input_of(tool_ref: &str, arguments: &Value) -> Option<Input> {
    let name = tool_ref.strip_prefix(TOOL_PREFIX)?;
    let obj = arguments.as_object()?;
    let (kind, keys): (&'static str, &[&str]) = match name {
        "move" => ("move", &["x", "y"]),
        "click" => ("click", &["button"]),
        "scroll" => ("scroll", &["direction"]),
        "type" => ("type", &["text"]),
        "key" => ("key", &["combo"]),
        _ => return None,
    };
    if obj.len() != keys.len() {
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
}
