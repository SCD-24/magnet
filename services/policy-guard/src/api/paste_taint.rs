//! The taint labels of an ALLOW that is not dispatched, less the `web` label of a `files@1:view`
//! of the user's own pasted text (`eval/paste_view.rs`). The facts are read from the database
//! before the decision's transaction begins, so a failed read only keeps the label.

use super::propose::Call;
use crate::eval::{labels_after_paste_view, paste_lookup_path, ViewCall};

impl Call<'_> {
    /// `labels` this ALLOW writes, less the `web` label of a view of the user's own paste; any
    /// lookup error keeps them all (logged without paths, contents or the error's values).
    pub(super) async fn paste_view_labels(&self, labels: Vec<String>) -> Vec<String> {
        let call = ViewCall {
            tool_ref: &self.req.tool_ref,
            args: &self.args,
            tp: self.tp,
            is_sub: self.sub.is_some(),
        };
        let Some(path) = paste_lookup_path(&call, &labels) else {
            return labels;
        };
        let (user, task) = (&self.tp.user_id, &self.req.task_id);
        let found = self.d.store.paste_view_facts(user, task, path).await;
        let found = found.map_err(|e| {
            let kind = e.as_database_error().and_then(sqlx::error::DatabaseError::code);
            tracing::warn!(task_id = %task, code = ?kind, "paste view lookup failed; web label kept");
        });
        labels_after_paste_view(labels, &call, found)
    }
}
