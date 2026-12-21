use sqlx::Row;

use super::Store;

const USER_SECRET_SQL: &str =
    "SELECT id::text AS id, host, status, path_prefixes, agent_ids, ask_each_time, allow_unattended \
     FROM runtime.user_secret WHERE user_id = $1::text AND name = $2";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserSecret {
    pub id: String,
    pub host: String,
    pub status: String,
    pub path_prefixes: Vec<String>,
    pub agent_ids: Vec<String>,
    pub ask_each_time: bool,
    pub allow_unattended: bool,
}

impl Store {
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
                id: r.try_get("id")?,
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
