//! Reading a probe: its arguments from the catalogue's template and the call's own JSON values,
//! and the commit and branches from the connector runner's answer. Pure: no I/O.

use std::collections::HashMap;

use serde_json::Value;

use crate::eval::pr::ProbeSpec;

/// Longest answer text read.
const MAX_ANSWER_TEXT: usize = 262_144;
/// Longest branch name read from an answer.
const MAX_REF_CHARS: usize = 200;

/// A probe that failed or whose answer could not be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ProbeError;

/// What a probe read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Probe {
    /// The commit.
    pub sha: String,
    /// The head branch, when the catalogue reads it.
    pub head_ref: Option<String>,
    /// The base branch, when the catalogue reads it.
    pub base_ref: Option<String>,
}

/// The probe's arguments: `args_json` (an object) with every string value starting with `$`
/// replaced by that placeholder's JSON value; an unknown or missing placeholder fails.
pub(super) fn probe_args(
    args_json: &str,
    values: &HashMap<&str, Value>,
) -> Result<Value, ProbeError> {
    let mut args: Value = serde_json::from_str(args_json).map_err(|_| ProbeError)?;
    if !args.is_object() {
        return Err(ProbeError);
    }
    fill(&mut args, values)?;
    Ok(args)
}

fn fill(v: &mut Value, values: &HashMap<&str, Value>) -> Result<(), ProbeError> {
    if let Some(name) = v.as_str().filter(|s| s.starts_with('$')) {
        *v = values.get(name).cloned().ok_or(ProbeError)?;
        return Ok(());
    }
    match v {
        Value::Array(items) => items.iter_mut().try_for_each(|x| fill(x, values)),
        Value::Object(map) => map.values_mut().try_for_each(|x| fill(x, values)),
        _ => Ok(()),
    }
}

fn is_sha(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The branch named at `pointer`; `None` when the pointer is empty.
fn read_ref(body: &Value, pointer: &str) -> Result<Option<String>, ProbeError> {
    if pointer.is_empty() {
        return Ok(None);
    }
    let name = body
        .pointer(pointer)
        .and_then(Value::as_str)
        .ok_or(ProbeError)?;
    let ok = !name.is_empty() && name.chars().count() <= MAX_REF_CHARS;
    ok.then(|| Some(name.to_string())).ok_or(ProbeError)
}

/// Reads the runner's answer `{isError, text, ...}`: an `error`, an error result, or a text that
/// is not JSON with a commit at the catalogue's pointer fails.
pub(super) fn read_answer(answer: &[u8], spec: &ProbeSpec) -> Result<Probe, ProbeError> {
    let top: Value = serde_json::from_slice(answer).map_err(|_| ProbeError)?;
    if top.get("error").is_some() || top.get("isError") != Some(&Value::Bool(false)) {
        return Err(ProbeError);
    }
    let text = top.get("text").and_then(Value::as_str).ok_or(ProbeError)?;
    if text.len() > MAX_ANSWER_TEXT {
        return Err(ProbeError);
    }
    let body: Value = serde_json::from_str(text).map_err(|_| ProbeError)?;
    let sha = body.pointer(&spec.sha_pointer).and_then(Value::as_str);
    let sha = sha.filter(|s| !spec.sha_pointer.is_empty() && is_sha(s));
    Ok(Probe {
        sha: sha.ok_or(ProbeError)?.to_string(),
        head_ref: read_ref(&body, &spec.ref_pointer)?,
        base_ref: read_ref(&body, &spec.base_ref_pointer)?,
    })
}

/// The pull request number of a call's argument: a JSON integer from 1 to 2^31 - 1. A string, a
/// float, zero, a negative or a larger number is not one (the Guard never guesses what the code
/// host would make of it).
pub(super) fn pr_number(value: Option<&Value>) -> Option<i32> {
    let n = value?.as_i64()?;
    i32::try_from(n).ok().filter(|n| *n >= 1)
}

/// The branch a ref names: a leading `refs/heads/` or `origin/` dropped.
pub(super) fn branch_of(r: &str) -> &str {
    r.strip_prefix("refs/heads/")
        .or_else(|| r.strip_prefix("origin/"))
        .unwrap_or(r)
}

/// Whether two known refs name different branches.
pub(super) fn refs_differ(a: Option<&str>, b: Option<&str>) -> bool {
    matches!((a, b), (Some(a), Some(b)) if branch_of(a) != branch_of(b))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    fn spec(sha: &str, head: &str, base: &str) -> ProbeSpec {
        ProbeSpec {
            mcp_tool: "read".into(),
            args_json: "{}".into(),
            sha_pointer: sha.into(),
            ref_pointer: head.into(),
            base_ref_pointer: base.into(),
        }
    }

    fn answer(body: &Value) -> Vec<u8> {
        json!({"isError": false, "text": body.to_string(), "droppedParts": 0})
            .to_string()
            .into_bytes()
    }

    #[test]
    fn a_pull_request_number_is_a_json_integer_in_the_database_range() {
        let ok = |v: Value| pr_number(Some(&v));
        assert_eq!(ok(json!(7)), Some(7));
        assert_eq!(ok(json!(2_147_483_647)), Some(i32::MAX));
        for v in [
            json!(0),
            json!(-1),
            json!(2_147_483_648_i64),
            json!(7.0),
            json!(7.5),
            json!("7"),
            json!(null),
            json!([7]),
            json!(18_446_744_073_709_551_615_u64),
        ] {
            assert_eq!(ok(v.clone()), None, "{v}");
        }
        assert_eq!(pr_number(None), None);
    }

    #[test]
    fn placeholders_take_the_arguments_json_values_and_a_quote_stays_in_its_string() {
        let values: HashMap<&str, Value> =
            [("$owner", json!("o\"} ,\"x\":\"y")), ("$number", json!(7))]
                .into_iter()
                .collect();
        let args = r#"{"owner":"$owner","n":"$number","list":["$number","lit"],"keep":1}"#;
        let got = probe_args(args, &values).unwrap();
        let want = json!({"owner":"o\"} ,\"x\":\"y","n":7,"list":[7,"lit"],"keep":1});
        assert_eq!(got, want);
        assert_eq!(got.as_object().unwrap().len(), 4);
    }

    #[test]
    fn a_missing_or_unknown_placeholder_or_a_non_object_fails() {
        let values: HashMap<&str, Value> = [("$owner", json!("o"))].into_iter().collect();
        assert_eq!(probe_args(r#"{"r":"$repo"}"#, &values), Err(ProbeError));
        assert_eq!(probe_args(r#"{"r":"$what"}"#, &values), Err(ProbeError));
        assert_eq!(probe_args(r#"["$owner"]"#, &values), Err(ProbeError));
        assert_eq!(probe_args("not json", &values), Err(ProbeError));
    }

    #[test]
    fn the_answer_is_read_at_the_catalogue_pointers() {
        let body = json!({"head": {"sha": SHA, "ref": "feature"}, "base": {"ref": "main"}});
        let got = read_answer(&answer(&body), &spec("/head/sha", "/head/ref", "/base/ref"));
        let want = Probe {
            sha: SHA.into(),
            head_ref: Some("feature".into()),
            base_ref: Some("main".into()),
        };
        assert_eq!(got, Ok(want));
        let only_sha = read_answer(&answer(&body), &spec("/head/sha", "", ""));
        assert_eq!(only_sha.unwrap().head_ref, None);
    }

    #[test]
    fn errors_bad_commits_bad_refs_and_non_json_answers_fail() {
        let good = json!({"sha": SHA, "ref": "f"});
        let s = spec("/sha", "/ref", "");
        let fails: Vec<Vec<u8>> = vec![
            br#"{"error":"mcp_response_invalid"}"#.to_vec(),
            json!({"isError": true, "text": good.to_string()})
                .to_string()
                .into_bytes(),
            json!({"isError": false, "text": "not json"})
                .to_string()
                .into_bytes(),
            json!({"isError": false}).to_string().into_bytes(),
            b"not json".to_vec(),
            answer(&json!({"sha": SHA.to_uppercase(), "ref": "f"})),
            answer(&json!({"sha": "abc", "ref": "f"})),
            answer(&json!({"sha": SHA, "ref": "a".repeat(201)})),
            answer(&json!({"sha": SHA})),
            json!({"isError": false, "text": format!("\"{}\"", "a".repeat(262_145))})
                .to_string()
                .into_bytes(),
        ];
        for bytes in fails {
            assert_eq!(read_answer(&bytes, &s), Err(ProbeError));
        }
        assert_eq!(
            read_answer(&answer(&good), &spec("", "", "")),
            Err(ProbeError)
        );
        let long = format!("{SHA}{}", &SHA[..24]);
        assert_eq!(
            read_answer(&answer(&json!({"sha": long})), &spec("/sha", "", ""))
                .unwrap()
                .sha,
            long
        );
    }

    #[test]
    fn refs_are_compared_without_refs_heads_or_origin() {
        assert!(!refs_differ(Some("refs/heads/main"), Some("origin/main")));
        assert!(!refs_differ(Some("main"), None));
        assert!(refs_differ(Some("main"), Some("develop")));
    }
}
