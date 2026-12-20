use super::Store;

impl Store {
    pub async fn dev_registry_hosts(&self, user_id: &str) -> Result<Vec<String>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let hosts: Vec<(String,)> = sqlx::query_as("SELECT h FROM policy.dev_registry_hosts() h")
            .fetch_all(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(hosts.into_iter().map(|(h,)| h).collect())
    }

    pub async fn dev_agent_attended(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let (attended,): (Option<bool>,) =
            sqlx::query_as("SELECT policy.dev_agent_attended($1::text)")
                .bind(agent_id)
                .fetch_one(&mut *tx)
                .await?;
        tx.rollback().await?;
        Ok(attended.unwrap_or(false))
    }

    pub async fn dev_job_minutes_max(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<i32, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let (cap,): (Option<i32>,) = sqlx::query_as("SELECT policy.dev_job_minutes_max($1::text)")
            .bind(agent_id)
            .fetch_one(&mut *tx)
            .await?;
        tx.rollback().await?;
        cap.ok_or_else(|| sqlx::Error::Decode("dev_job_minutes_max_null".into()))
    }
}
