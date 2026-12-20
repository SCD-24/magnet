use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::super::target::invalid;
use super::super::Ws;
use super::parse::{BranchOutcome, BranchResult, MergedWorkspaces, TargetOutcome};

pub(super) const MAX_STORED: usize = 64;

pub(super) struct Asked<'a> {
    pub(super) repo: &'a str,
    pub(super) target: &'a str,
    pub(super) branches: &'a [(String, String)],
}

impl Asked<'_> {
    fn json(&self) -> Value {
        let branches: Vec<Value> = self
            .branches
            .iter()
            .map(|(id, sha)| json!([id, sha]))
            .collect();
        json!({ "repo": self.repo, "target": self.target, "branches": branches })
    }
}

fn answer_json(answer: &MergedWorkspaces) -> Value {
    let result = |r: &BranchResult| {
        json!({
            "sub_agent_id": r.sub_agent_id,
            "outcome": r.outcome.name(),
            "conflict_files": r.conflict_files,
            "conflict_files_truncated": r.conflict_files_truncated,
        })
    };
    let results: Vec<Value> = answer.results.iter().map(result).collect();
    json!({ "target": answer.target.name(), "head_sha": answer.head_sha, "results": results })
}

fn result_of(json: &Value) -> Option<BranchResult> {
    let files = json.get("conflict_files")?.as_array()?.iter();
    let files: Option<Vec<String>> = files.map(|f| f.as_str().map(str::to_string)).collect();
    Some(BranchResult {
        sub_agent_id: json.get("sub_agent_id")?.as_str()?.to_string(),
        outcome: BranchOutcome::named(json.get("outcome")?.as_str()?)?,
        conflict_files: files?,
        conflict_files_truncated: json.get("conflict_files_truncated")?.as_bool()?,
    })
}

fn answer_of(json: &Value) -> Option<MergedWorkspaces> {
    let results = json.get("results")?.as_array()?.iter().map(result_of);
    Some(MergedWorkspaces {
        target: TargetOutcome::named(json.get("target")?.as_str()?)?,
        head_sha: json.get("head_sha")?.as_str()?.to_string(),
        results: results.collect::<Option<_>>()?,
    })
}

pub(super) fn read(dir: &Path, request_id: &str, asked: &Asked) -> Ws<Option<MergedWorkspaces>> {
    let Ok(bytes) = fs::read(dir.join(request_id)) else {
        return Ok(None);
    };
    let Ok(stored) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(None);
    };
    let Some(answer) = stored.get("answer").and_then(answer_of) else {
        return Ok(None);
    };
    if stored.get("asked") == Some(&asked.json()) {
        Ok(Some(answer))
    } else {
        Err(invalid("request_id was used for another merge"))
    }
}

pub(super) fn write(
    dir: &Path,
    request_id: &str,
    asked: &Asked,
    answer: &MergedWorkspaces,
) -> io::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let stored = json!({ "asked": asked.json(), "answer": answer_json(answer) });
    let temporary = dir.join(format!("{request_id}.tmp"));
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true).mode(0o600);
    options
        .open(&temporary)?
        .write_all(stored.to_string().as_bytes())?;
    fs::rename(&temporary, dir.join(request_id))?;
    prune(dir)
}

fn prune(dir: &Path) -> io::Result<()> {
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        files.push((entry.metadata()?.modified()?, entry.path()));
    }
    files.sort();
    let old = files.len().saturating_sub(MAX_STORED);
    files[..old]
        .iter()
        .try_for_each(|(_, path)| fs::remove_file(path))
}
