use std::fs;
use std::io;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};

use guard_proto::vmdaemon::v1::{VerifyCheckResult, VerifyState};
use serde_json::{json, Value};

use super::super::input::is_ulid;
use super::Status;

pub(super) const STATUS_FILE: &str = "status.json";
pub(super) const KEPT_STATUS_FOLDERS: usize = 200;

pub(super) fn is_done(status: &Status) -> bool {
    status.state() == VerifyState::Done
}

pub(super) fn result_json(r: &VerifyCheckResult) -> Value {
    json!({
        "id": r.id,
        "exit_code": r.exit_code,
        "duration_ms": r.duration_ms,
        "output_tail": r.output_tail,
        "timed_out": r.timed_out,
        "ran": r.ran,
        "script_text": r.script_text,
        "script_sha256": r.script_sha256,
        "script_changed": r.script_changed,
        "report_truncated": r.report_truncated,
    })
}

fn text_or_empty(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn flag_or_false(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or_default()
}

pub(super) fn result_of(v: &Value) -> Option<VerifyCheckResult> {
    Some(VerifyCheckResult {
        id: v.get("id")?.as_str()?.to_string(),
        exit_code: i32::try_from(v.get("exit_code")?.as_i64()?).ok()?,
        duration_ms: v.get("duration_ms")?.as_i64()?,
        output_tail: v.get("output_tail")?.as_str()?.to_string(),
        timed_out: v.get("timed_out")?.as_bool()?,
        ran: v.get("ran")?.as_bool()?,
        script_text: text_or_empty(v, "script_text"),
        script_sha256: text_or_empty(v, "script_sha256"),
        script_changed: flag_or_false(v, "script_changed"),
        report_truncated: flag_or_false(v, "report_truncated"),
        ..Default::default()
    })
}

pub(super) fn status_of(text: &str) -> Option<Status> {
    let v: Value = serde_json::from_str(text).ok()?;
    let state = match VerifyState::from_str_name(v.get("state")?.as_str()?)? {
        VerifyState::Done => VerifyState::Done,
        _ => VerifyState::Lost,
    };
    let setup = match v.get("setup")? {
        Value::Null => None,
        setup => Some(result_of(setup)?),
    };
    let results = v.get("results")?.as_array()?.iter().map(result_of);
    Some(Status {
        state: state.into(),
        setup,
        results: results.collect::<Option<_>>()?,
        stopped: v.get("stopped")?.as_bool()?,
        error: v.get("error")?.as_str()?.to_string(),
    })
}

pub(super) fn status_path(root: &Path, run: &str) -> PathBuf {
    root.join(run).join(STATUS_FILE)
}

pub(super) fn write_status(root: &Path, run: &str, status: &Status) -> io::Result<()> {
    let text = json!({
        "state": status.state().as_str_name(),
        "setup": status.setup.as_ref().map(result_json),
        "results": status.results.iter().map(result_json).collect::<Vec<_>>(),
        "stopped": status.stopped,
        "error": status.error,
    });
    let mut dirs = fs::DirBuilder::new();
    dirs.recursive(true).mode(0o700).create(root.join(run))?;
    let tmp = root.join(run).join(format!("{STATUS_FILE}.tmp"));
    fs::write(&tmp, text.to_string())?;
    fs::rename(tmp, status_path(root, run))
}

pub(super) fn prune(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let names = entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok());
    let mut runs: Vec<String> = names.filter(|n| is_ulid(&n.to_ascii_uppercase())).collect();
    runs.sort_unstable_by(|a, b| b.cmp(a));
    for old in runs.iter().skip(KEPT_STATUS_FOLDERS) {
        if let Err(e) = fs::remove_dir_all(root.join(old)) {
            tracing::warn!(run = %old, error = %e, "cannot remove an old verify status");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_status_file_without_the_script_keys_loads_with_them_empty() {
        let old = json!({
            "id": "lint", "exit_code": 1, "duration_ms": 5, "output_tail": "x",
            "timed_out": false, "ran": true,
        });
        let r = result_of(&old).expect("an old status file still loads");
        assert_eq!((r.script_text.as_str(), r.script_sha256.as_str()), ("", ""));
        assert!(!r.script_changed && !r.report_truncated);
        assert_eq!(r.report, Vec::<u8>::new());
    }

    #[test]
    fn the_script_keys_round_trip_and_the_report_is_not_stored() {
        let r = VerifyCheckResult {
            id: "lint".into(),
            script_text: "make lint".into(),
            script_sha256: "ab".into(),
            script_changed: true,
            report: b"report".to_vec(),
            report_truncated: true,
            ..Default::default()
        };
        let json = result_json(&r);
        assert!(json.get("report").is_none());
        let back = result_of(&json).unwrap();
        assert_eq!(back.script_text, "make lint");
        assert_eq!(back.script_sha256, "ab");
        assert!(back.script_changed && back.report_truncated);
    }
}
