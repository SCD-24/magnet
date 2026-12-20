use service_kit::host::normalize_host;

use super::{Store, Tx};

mod gate;
mod settings;

pub use settings::{
    bundle_in, bundle_source, delete_allow_in, delete_bundle_in, delete_source_in,
    delete_source_other_hosts_in, find_allow_in, insert_allow_in, insert_bundle_in,
    update_bundle_in, AllowRow, BundleDetail,
};

const ALLOWLIST_SQL: &str = "SELECT DISTINCT host FROM policy.destination_allow \
     WHERE agent_id IS NULL OR agent_id = $1::text ORDER BY host";

const BUNDLES_SQL: &str = "SELECT name, hosts FROM policy.destination_bundle ORDER BY name";

const RUN_GRANTS_SQL: &str = "SELECT host, tool_class, (expires_at <= now()) AS expired \
     FROM policy.run_grant WHERE agent_id = $1::text AND run_id = $2 \
     ORDER BY host NULLS LAST, tool_class";

const INSERT_RUN_GRANT_SQL: &str = "INSERT INTO policy.run_grant \
     (user_id, agent_id, run_id, host, tool_class, expires_at) \
     VALUES ($1::text, $2::text, $3, $4, $5, now() + $6::bigint * interval '1 second') \
     ON CONFLICT (user_id, agent_id, run_id, (coalesce(host, '')), (coalesce(tool_class, ''))) \
     DO UPDATE SET expires_at = EXCLUDED.expires_at";

const IS_EXACT_HOST_SQL: &str = "SELECT policy.is_exact_host($1)";

const IS_EGRESS_KEY_SQL: &str = "SELECT policy.is_egress_key($1)";

const EGRESS_ALLOWED_SQL: &str = "SELECT EXISTS (SELECT 1 FROM policy.destination_allow \
     WHERE host = $2 AND (agent_id IS NULL OR agent_id = $1::text)) \
     OR EXISTS (SELECT 1 FROM policy.run_grant \
     WHERE agent_id = $1::text AND host = $2 AND expires_at > now() \
     AND policy.run_is_live(run_id))";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundleRow {
    pub name: String,
    pub hosts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunGrantRow {
    pub host: Option<String>,
    pub tool_class: Option<String>,
    pub expired: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewRunGrant {
    pub user_id: String,
    pub agent_id: String,
    pub run_id: String,
    pub host: Option<String>,
    pub tool_class: Option<String>,
    pub ttl_secs: i64,
}

impl Store {
    pub async fn destination_allowlist(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Vec<String>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let rows: Vec<(String,)> = sqlx::query_as(ALLOWLIST_SQL)
            .bind(agent_id)
            .fetch_all(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(rows.into_iter().map(|(host,)| host).collect())
    }

    pub async fn destination_bundles(&self, user_id: &str) -> Result<Vec<BundleRow>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let rows: Vec<(String, Vec<String>)> =
            sqlx::query_as(BUNDLES_SQL).fetch_all(&mut *tx).await?;
        tx.rollback().await?;
        Ok(rows
            .into_iter()
            .map(|(name, hosts)| BundleRow { name, hosts })
            .collect())
    }

    pub async fn run_grants(
        &self,
        user_id: &str,
        agent_id: &str,
        run_id: &str,
    ) -> Result<Vec<RunGrantRow>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let rows: Vec<(Option<String>, Option<String>, bool)> = sqlx::query_as(RUN_GRANTS_SQL)
            .bind(agent_id)
            .bind(run_id)
            .fetch_all(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(rows
            .into_iter()
            .map(|(host, tool_class, expired)| RunGrantRow {
                host,
                tool_class,
                expired,
            })
            .collect())
    }

    pub async fn is_exact_host(&self, host: &str) -> Result<bool, sqlx::Error> {
        let (exact,): (bool,) = sqlx::query_as(IS_EXACT_HOST_SQL)
            .bind(host)
            .fetch_one(&self.pool)
            .await?;
        Ok(exact)
    }

    pub async fn is_egress_key(&self, key: &str) -> Result<bool, sqlx::Error> {
        let (valid,): (bool,) = sqlx::query_as(IS_EGRESS_KEY_SQL)
            .bind(key)
            .fetch_one(&self.pool)
            .await?;
        Ok(valid)
    }

    pub async fn egress_allowed(
        &self,
        user_id: &str,
        agent_id: &str,
        host: &str,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let (allowed,): (bool,) = sqlx::query_as(EGRESS_ALLOWED_SQL)
            .bind(agent_id)
            .bind(host)
            .fetch_one(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(allowed)
    }

    pub async fn insert_run_grant(&self, grant: &NewRunGrant) -> Result<(), sqlx::Error> {
        let mut tx = self.begin(&grant.user_id).await?;
        Self::insert_run_grant_in(&mut tx, grant).await?;
        tx.commit().await
    }

    pub async fn insert_run_grant_in(tx: &mut Tx, grant: &NewRunGrant) -> Result<(), sqlx::Error> {
        let host = grant.host.as_deref().map(normalize_host);
        sqlx::query(INSERT_RUN_GRANT_SQL)
            .bind(&grant.user_id)
            .bind(&grant.agent_id)
            .bind(&grant.run_id)
            .bind(&host)
            .bind(&grant.tool_class)
            .bind(grant.ttl_secs)
            .execute(&mut **tx)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::postgres::PgPoolOptions;
    use sqlx::PgPool;

    const ROLE_VAR: &str = "GUARD_TEST_DB_ROLE";
    const DEFAULT_ROLE: &str = "magnet";
    const TTL_SECS: i64 = 3600;
    const EXPIRED_TTL_SECS: i64 = -1;
    const POOL_SIZE: u32 = 2;

    async fn pool() -> Option<PgPool> {
        let url = service_kit::test_db::database_url()?;
        let role = std::env::var(ROLE_VAR).unwrap_or_else(|_| DEFAULT_ROLE.into());
        let pool = PgPoolOptions::new()
            .max_connections(POOL_SIZE)
            .after_connect(move |conn, _meta| {
                let role = role.clone();
                Box::pin(async move {
                    sqlx::query(sqlx::AssertSqlSafe(format!("SET ROLE \"{role}\"")))
                        .execute(&mut *conn)
                        .await?;
                    Ok(())
                })
            })
            .connect(&url)
            .await
            .expect("connect to the test database");
        Some(pool)
    }

    fn id() -> String {
        ulid::Ulid::generate().to_string()
    }

    fn grant(user: &str, agent: &str, run: &str, host: Option<&str>, ttl: i64) -> NewRunGrant {
        NewRunGrant {
            user_id: user.into(),
            agent_id: agent.into(),
            run_id: run.into(),
            host: host.map(str::to_string),
            tool_class: host.is_none().then(|| "browser".to_string()),
            ttl_secs: ttl,
        }
    }

    #[tokio::test]
    async fn bundles_are_listed_only_for_the_user_who_owns_them() {
        let Some(pool) = pool().await else { return };
        let store = Store::from_pool(pool);
        let (user, other) = (id(), id());
        let mut tx = store.begin(&user).await.unwrap();
        sqlx::query(
            "INSERT INTO policy.destination_bundle (user_id, name, hosts) \
             VALUES ($1::text, 'Mine', ARRAY['a.example.com', 'b.example.com'])",
        )
        .bind(&user)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        let bundles = store.destination_bundles(&user).await.unwrap();
        let want = BundleRow {
            name: "Mine".into(),
            hosts: vec!["a.example.com".into(), "b.example.com".into()],
        };
        assert_eq!(bundles, [want]);
        assert_eq!(store.destination_bundles(&other).await.unwrap().len(), 0);
    }

    #[tokio::test]
    async fn allowlist_returns_all_agent_and_own_agent_entries_only() {
        let Some(pool) = pool().await else { return };
        let store = Store::from_pool(pool);
        let (user, other, agent, sibling) = (id(), id(), id(), id());
        let mut tx = store.begin(&user).await.unwrap();
        for (agent_id, host) in [
            (None, "all.example.com"),
            (Some(&agent), "own.example.com"),
            (Some(&sibling), "sibling.example.com"),
        ] {
            sqlx::query(
                "INSERT INTO policy.destination_allow (user_id, agent_id, host, source) \
                 VALUES ($1::text, $2::text, $3, 'user')",
            )
            .bind(&user)
            .bind(agent_id)
            .bind(host)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        tx.commit().await.unwrap();
        let hosts = store.destination_allowlist(&user, &agent).await.unwrap();
        assert_eq!(hosts, ["all.example.com", "own.example.com"]);
        let none = store.destination_allowlist(&other, &agent).await.unwrap();
        assert_eq!(none.len(), 0);
    }

    #[tokio::test]
    async fn run_grants_round_trip_per_user_agent_and_run() {
        let Some(pool) = pool().await else { return };
        let store = Store::from_pool(pool);
        let (user, other, agent, run) = (id(), id(), id(), id());
        store
            .insert_run_grant(&grant(
                &user,
                &agent,
                &run,
                Some("api.example.com"),
                TTL_SECS,
            ))
            .await
            .unwrap();
        store
            .insert_run_grant(&grant(&user, &agent, &run, None, EXPIRED_TTL_SECS))
            .await
            .unwrap();
        let rows = store.run_grants(&user, &agent, &run).await.unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].host.as_deref(), Some("api.example.com"));
        assert!(!rows[0].expired);
        assert_eq!(rows[1].tool_class.as_deref(), Some("browser"));
        assert!(rows[1].expired);
        let none = store.run_grants(&other, &agent, &run).await.unwrap();
        assert_eq!(none.len(), 0);
        let none = store.run_grants(&user, &agent, &id()).await.unwrap();
        assert_eq!(none.len(), 0);
    }

    #[tokio::test]
    async fn repeating_a_grant_extends_it_and_a_wildcard_is_refused() {
        let Some(pool) = pool().await else { return };
        let store = Store::from_pool(pool);
        let (user, agent, run) = (id(), id(), id());
        let first = grant(&user, &agent, &run, Some("a.example.com"), EXPIRED_TTL_SECS);
        store.insert_run_grant(&first).await.unwrap();
        let again = NewRunGrant {
            ttl_secs: TTL_SECS,
            ..first
        };
        store.insert_run_grant(&again).await.unwrap();
        let rows = store.run_grants(&user, &agent, &run).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].expired);
        let wild = grant(&user, &agent, &run, Some("*.amazonaws.com"), TTL_SECS);
        assert!(store.insert_run_grant(&wild).await.is_err());
    }
}
