use std::collections::btree_map::Entry;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use tokio::fs;
use tokio::io::AsyncWriteExt;

use super::push::nfc;
use super::{SyncError, Syncer};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Known {
    pub version: i32,
    pub sha256: String,
}

pub(super) const STATE_FORMAT: &str = "shared-sync-state 2";

fn marker(cursor: &str) -> String {
    format!("{STATE_FORMAT}\n{cursor}")
}

fn parse_versions(text: &str) -> Option<BTreeMap<String, Known>> {
    serde_json::from_str::<serde_json::Value>(text)
        .ok()?
        .as_object()?
        .iter()
        .map(|(path, e)| {
            let version = i32::try_from(e.get(0)?.as_i64()?).ok()?;
            let sha256 = e.get(1)?.as_str()?.to_string();
            Some((path.clone(), Known { version, sha256 }))
        })
        .collect()
}

fn encode_versions(map: &BTreeMap<String, Known>) -> String {
    let obj: serde_json::Map<String, serde_json::Value> = map
        .iter()
        .map(|(p, k)| (p.clone(), serde_json::json!([k.version, k.sha256])))
        .collect();
    serde_json::Value::Object(obj).to_string()
}

pub(super) async fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), SyncError> {
    let dir = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    if crate::shared_disk::may_create_state_dir(dir) {
        fs::create_dir_all(dir).await?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    let replaced = async {
        let mut file = fs::File::create(&tmp).await?;
        file.write_all(bytes).await?;
        file.sync_all().await?;
        drop(file);
        fs::rename(&tmp, path).await
    }
    .await;
    if let Err(e) = replaced {
        let _ = fs::remove_file(&tmp).await;
        return Err(e.into());
    }
    fs::File::open(dir).await?.sync_all().await?;
    Ok(())
}

fn normalize_keys(map: BTreeMap<String, Known>) -> BTreeMap<String, Known> {
    let mut out: BTreeMap<String, Known> = BTreeMap::new();
    for (path, known) in map {
        match out.entry(nfc(&path)) {
            Entry::Occupied(mut held) => {
                if known.version > held.get().version {
                    held.insert(known);
                }
            }
            Entry::Vacant(slot) => {
                slot.insert(known);
            }
        }
    }
    out
}

async fn load_versions(path: &Path, what: &str) -> Option<BTreeMap<String, Known>> {
    let text = fs::read_to_string(path).await.ok()?;
    let parsed = parse_versions(&text);
    if parsed.is_none() {
        tracing::warn!("shared {what} is corrupt: starting from an empty one");
    }
    parsed.map(normalize_keys)
}

impl Syncer {
    pub async fn load(&mut self) {
        if let Ok(text) = fs::read_to_string(&self.cfg.cursor_path).await {
            let cursor = text.trim();
            let format = fs::read_to_string(&self.cfg.format_path()).await;
            if format.is_ok_and(|f| f == marker(cursor)) {
                self.cursor = cursor.to_string();
            } else {
                tracing::warn!("shared state of an older format: re-listing from the beginning");
            }
        }
        let index = load_versions(&self.cfg.index_path(), "index").await;
        let diverged = load_versions(&self.cfg.diverged_path(), "diverged list").await;
        if !self.cursor.is_empty() && (index.is_none() || diverged.is_none()) {
            tracing::warn!("shared state is incomplete: re-listing from the beginning");
            self.cursor.clear();
        }
        self.known = index.unwrap_or_default();
        self.diverged = diverged.unwrap_or_default();
    }

    pub(super) async fn persist(&self) -> Result<(), SyncError> {
        write_atomic(
            &self.cfg.diverged_path(),
            encode_versions(&self.diverged).as_bytes(),
        )
        .await?;
        write_atomic(
            &self.cfg.index_path(),
            encode_versions(&self.known).as_bytes(),
        )
        .await?;
        write_atomic(&self.cfg.cursor_path, self.cursor.as_bytes()).await?;
        write_atomic(&self.cfg.format_path(), marker(&self.cursor).as_bytes()).await
    }
}
