use std::collections::btree_map::Entry;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use tokio::fs;
use tokio::io::AsyncWriteExt;

use super::push::nfc;
use super::{SyncError, Syncer};

/// What the server holds for a path, as last seen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Known {
    /// Server version.
    pub version: i32,
    /// SHA-256 (hex) of that version.
    pub sha256: String,
}

/// First line of the format marker, naming the format of the persisted state; its second line
/// is the cursor it was written with. State without a marker for its cursor was written by an
/// older daemon (which recorded server deletes as known versions), also after a rollback to one.
/// The cursor file itself holds only the cursor, which is all an older daemon reads.
pub(super) const STATE_FORMAT: &str = "shared-sync-state 2";

fn marker(cursor: &str) -> String {
    format!("{STATE_FORMAT}\n{cursor}")
}

/// Parses a persisted version map: `{path: [version, sha256]}`.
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

/// Replaces `path` with `bytes` durably: written to `<path>.tmp`, flushed, renamed over `path`,
/// then the directory is flushed so the rename survives a crash.
pub(super) async fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), SyncError> {
    let dir = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    // The state directory on the shared disk is made only when the disk is mounted, never here.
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
        // Best effort: the write already failed, and a leftover temp file is only clutter.
        let _ = fs::remove_file(&tmp).await;
        return Err(e.into());
    }
    fs::File::open(dir).await?.sync_all().await?;
    Ok(())
}

/// Re-keys a map by the NFC form of its paths; two keys that meet keep the higher version.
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

/// Reads a persisted version map; `None` when the file is missing or corrupt.
async fn load_versions(path: &Path, what: &str) -> Option<BTreeMap<String, Known>> {
    let text = fs::read_to_string(path).await.ok()?;
    let parsed = parse_versions(&text);
    if parsed.is_none() {
        tracing::warn!("shared {what} is corrupt: starting from an empty one");
    }
    parsed.map(normalize_keys)
}

impl Syncer {
    /// Restores the cursor, the version index and the diverged versions; a missing or corrupt
    /// file starts empty. A cursor kept without its index or diverged list would skip the
    /// changes the lost records described, so it resets to a full re-list. So does state of an
    /// older format (no format marker for the cursor): once, as the next save writes the marker.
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

    /// Saves the state; the cursor goes after the records, so a crash never leaves it past a
    /// change whose record was not saved, and the format marker last, so a crash before it only
    /// costs one re-list.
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
