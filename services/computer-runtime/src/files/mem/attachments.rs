//! The attachment side of [`MemFiles`]: what the chain lookup would find in Postgres, set directly.

use async_trait::async_trait;

use super::MemFiles;
use crate::files::{AttachmentSource, PinnedRef};
use crate::shared::SharedError;

impl MemFiles {
    /// Makes `pin` one of the references on the message that started `task_id`.
    pub fn attach(&self, user_id: &str, agent_id: &str, task_id: &str, pin: PinnedRef) {
        let key = (
            user_id.to_string(),
            agent_id.to_string(),
            task_id.to_string(),
        );
        self.0
            .lock()
            .unwrap()
            .sources
            .entry(key)
            .or_default()
            .push(pin);
    }

    /// Sets the hash of an inserted file.
    pub fn set_sha256(&self, user_id: &str, path: &str, sha256: &str) {
        let mut g = self.0.lock().unwrap();
        for (u, f) in &mut g.files {
            if u == user_id && f.path == path {
                f.sha256 = sha256.to_string();
            }
        }
    }
}

#[async_trait]
impl AttachmentSource for MemFiles {
    async fn source_attachments(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
    ) -> Result<Vec<PinnedRef>, SharedError> {
        let key = (
            user_id.to_string(),
            agent_id.to_string(),
            task_id.to_string(),
        );
        let g = self.0.lock().unwrap();
        Ok(g.sources.get(&key).cloned().unwrap_or_default())
    }
}
