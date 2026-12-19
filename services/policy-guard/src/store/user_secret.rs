//! The user's secrets (`runtime.user_secret`), read so `secrets@1:send` can be decided from the
//! database. Only the columns migration 0321 grants: no value is stored in this table, and none is
//! ever read.

use sqlx::Row;

use super::Store;

/// One live secret of the user by name, by the runtime's columns. A revoked secret is returned as
/// such, so the caller can say so; `runtime.user_secret` keeps at most one row per `(user, name)`.
const USER_SECRET_SQL: &str =
    "SELECT host, status, path_prefixes, agent_ids, ask_each_time, allow_unattended \
     FROM runtime.user_secret WHERE user_id = $1::text AND name = $2";

/// What the Guard knows about a user secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserSecret {
    /// The one host the secret is pinned to, as stored.
    pub host: String,
    /// `pending`, `set` or `revoked`.
    pub status: String,
    /// Canonical path prefixes; empty means the whole host.
    pub path_prefixes: Vec<String>,
    /// Agents the secret is attached to; empty means no agent may use it (#45 W8).
    pub agent_ids: Vec<String>,
    /// The user wants to be asked each time: the secret may be used only inside an open secret
    /// window (`secret_needs_window` otherwise).
    pub ask_each_time: bool,
    /// The owner let routines and other unattended runs use this secret with `exec` `with_secret`
    /// (#198). Only a routine's task reads it; never both this and `ask_each_time` (a table check).
    pub allow_unattended: bool,
}

impl Store {
    /// The secret `name` of `user_id`; `None` when the user has none. A read that fails is an error,
    /// never "none". Runs under the user's row-level security, so another user's secret of the same
    /// name is invisible.
    pub async fn user_secret(
        &self,
        user_id: &str,
        name: &str,
    ) -> Result<Option<UserSecret>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row = sqlx::query(USER_SECRET_SQL)
            .bind(user_id)
            .bind(name)
            .fetch_optional(&mut *tx)
            .await?;
        tx.rollback().await?;
        row.map(|r| {
            Ok(UserSecret {
                host: r.try_get("host")?,
                status: r.try_get("status")?,
                path_prefixes: r.try_get("path_prefixes")?,
                agent_ids: r.try_get("agent_ids")?,
                ask_each_time: r.try_get("ask_each_time")?,
                allow_unattended: r.try_get("allow_unattended")?,
            })
        })
        .transpose()
    }
}
