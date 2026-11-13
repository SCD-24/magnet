//! Writes behind the settings page: the user's allowlist entries and bundles. Forced row-level
//! security scopes every statement to the transaction's user, so another user's id matches nothing.

use crate::store::{Store, Tx};

/// The user's allowlist, one row per scope and host: the hand-added entry if there is one, else the
/// first bundle's by id. Several sources may hold a host; removing the entry takes them all.
const LIST_ALLOW_SQL: &str = "SELECT DISTINCT ON (host, coalesce(agent_id::text, '')) \
     id::text, agent_id::text, host, source FROM policy.destination_allow \
     ORDER BY host, coalesce(agent_id::text, ''), (source = 'user') DESC, id";

/// The entry of source `$3` for agent `$1` (`NULL` for all agents) and host `$2`.
const FIND_ALLOW_SQL: &str = "SELECT id::text, agent_id::text, host, source \
     FROM policy.destination_allow \
     WHERE coalesce(agent_id::text, '') = coalesce($1::text, '') AND host = $2 AND source = $3";

/// Adds an entry unless this source already holds the host in this scope.
const INSERT_ALLOW_SQL: &str = "INSERT INTO policy.destination_allow \
     (user_id, agent_id, host, source) VALUES ($1::text, $2::text, $3, $4) \
     ON CONFLICT (user_id, (coalesce(agent_id::text, '')), host, source) DO NOTHING";

/// Removes entry `$1` and every other source's row for its host in its scope, and says what they
/// were.
const DELETE_ALLOW_SQL: &str = "DELETE FROM policy.destination_allow a \
     USING policy.destination_allow t WHERE t.id::text = $1 AND a.host = t.host \
     AND a.agent_id IS NOT DISTINCT FROM t.agent_id \
     RETURNING a.id::text, a.agent_id::text, a.host, a.source";

/// Removes the rows source `$1` wrote.
const DELETE_SOURCE_SQL: &str = "DELETE FROM policy.destination_allow WHERE source = $1";

/// Removes the rows source `$1` wrote for hosts outside `$2`.
const DELETE_SOURCE_OTHER_HOSTS_SQL: &str =
    "DELETE FROM policy.destination_allow WHERE source = $1 AND NOT (host = ANY($2))";

/// A bundle with whether it wrote any allowlist rows.
const BUNDLE_COLUMNS: &str = "SELECT b.id::text, b.name, b.hosts, EXISTS (\
     SELECT 1 FROM policy.destination_allow a WHERE a.source = 'bundle:' || b.id::text) \
     FROM policy.destination_bundle b";

const INSERT_BUNDLE_SQL: &str = "INSERT INTO policy.destination_bundle (user_id, name, hosts) \
     VALUES ($1::text, $2, $3) RETURNING id::text";

const UPDATE_BUNDLE_SQL: &str =
    "UPDATE policy.destination_bundle SET name = $2, hosts = $3 WHERE id::text = $1";

const DELETE_BUNDLE_SQL: &str = "DELETE FROM policy.destination_bundle WHERE id::text = $1";

/// One allowlist entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllowRow {
    /// UUID of the entry.
    pub id: String,
    /// The one agent it covers; `None` for all of the user's agents.
    pub agent_id: Option<String>,
    /// Exact host.
    pub host: String,
    /// `user`, or `bundle:<id>`.
    pub source: String,
}

/// One bundle as the settings page shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundleDetail {
    /// UUID of the bundle.
    pub id: String,
    /// Name, unique per user.
    pub name: String,
    /// Exact hosts.
    pub hosts: Vec<String>,
    /// True while allowlist rows written for this bundle exist.
    pub allowed: bool,
}

type AllowTuple = (String, Option<String>, String, String);
type BundleTuple = (String, String, Vec<String>, bool);

fn allow_row((id, agent_id, host, source): AllowTuple) -> AllowRow {
    AllowRow {
        id,
        agent_id,
        host,
        source,
    }
}

fn bundle_row((id, name, hosts, allowed): BundleTuple) -> BundleDetail {
    BundleDetail {
        id,
        name,
        hosts,
        allowed,
    }
}

/// The `source` of the allowlist rows bundle `id` writes.
#[must_use]
pub fn bundle_source(id: &str) -> String {
    format!("bundle:{id}")
}

impl Store {
    /// The allowlist of `user_id`, one entry per scope and host.
    pub async fn list_destination_allow(
        &self,
        user_id: &str,
    ) -> Result<Vec<AllowRow>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let rows: Vec<AllowTuple> = sqlx::query_as(LIST_ALLOW_SQL).fetch_all(&mut *tx).await?;
        tx.rollback().await?;
        Ok(rows.into_iter().map(allow_row).collect())
    }

    /// Every bundle of `user_id`, sorted by name.
    pub async fn list_destination_bundles(
        &self,
        user_id: &str,
    ) -> Result<Vec<BundleDetail>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let sql = format!("{BUNDLE_COLUMNS} ORDER BY b.name");
        let rows: Vec<BundleTuple> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
            .fetch_all(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(rows.into_iter().map(bundle_row).collect())
    }
}

/// Inside `tx`: adds the entry; returns whether a row was written.
pub async fn insert_allow_in(
    tx: &mut Tx,
    user_id: &str,
    agent_id: Option<&str>,
    host: &str,
    source: &str,
) -> Result<bool, sqlx::Error> {
    let done = sqlx::query(INSERT_ALLOW_SQL)
        .bind(user_id)
        .bind(agent_id)
        .bind(host)
        .bind(source)
        .execute(&mut **tx)
        .await?;
    Ok(done.rows_affected() > 0)
}

/// Inside `tx`: the entry `source` holds for that scope and host.
pub async fn find_allow_in(
    tx: &mut Tx,
    agent_id: Option<&str>,
    host: &str,
    source: &str,
) -> Result<AllowRow, sqlx::Error> {
    let row: AllowTuple = sqlx::query_as(FIND_ALLOW_SQL)
        .bind(agent_id)
        .bind(host)
        .bind(source)
        .fetch_one(&mut **tx)
        .await?;
    Ok(allow_row(row))
}

/// Inside `tx`: removes entry `id` and the rows of every source for its host in its scope. Empty
/// when the user has no such entry.
pub async fn delete_allow_in(tx: &mut Tx, id: &str) -> Result<Vec<AllowRow>, sqlx::Error> {
    let rows: Vec<AllowTuple> = sqlx::query_as(DELETE_ALLOW_SQL)
        .bind(id)
        .fetch_all(&mut **tx)
        .await?;
    Ok(rows.into_iter().map(allow_row).collect())
}

/// Inside `tx`: removes the rows `source` wrote; returns how many.
pub async fn delete_source_in(tx: &mut Tx, source: &str) -> Result<u64, sqlx::Error> {
    let done = sqlx::query(DELETE_SOURCE_SQL)
        .bind(source)
        .execute(&mut **tx)
        .await?;
    Ok(done.rows_affected())
}

/// Inside `tx`: removes the rows `source` wrote for hosts outside `hosts`.
pub async fn delete_source_other_hosts_in(
    tx: &mut Tx,
    source: &str,
    hosts: &[String],
) -> Result<(), sqlx::Error> {
    sqlx::query(DELETE_SOURCE_OTHER_HOSTS_SQL)
        .bind(source)
        .bind(hosts)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Inside `tx`: bundle `id`; `None` when the user has none.
pub async fn bundle_in(tx: &mut Tx, id: &str) -> Result<Option<BundleDetail>, sqlx::Error> {
    let sql = format!("{BUNDLE_COLUMNS} WHERE b.id::text = $1");
    let row: Option<BundleTuple> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?;
    Ok(row.map(bundle_row))
}

/// Inside `tx`: stores a new bundle; returns its id.
pub async fn insert_bundle_in(
    tx: &mut Tx,
    user_id: &str,
    name: &str,
    hosts: &[String],
) -> Result<String, sqlx::Error> {
    let (id,): (String,) = sqlx::query_as(INSERT_BUNDLE_SQL)
        .bind(user_id)
        .bind(name)
        .bind(hosts)
        .fetch_one(&mut **tx)
        .await?;
    Ok(id)
}

/// Inside `tx`: replaces a bundle's name and hosts.
pub async fn update_bundle_in(
    tx: &mut Tx,
    id: &str,
    name: &str,
    hosts: &[String],
) -> Result<(), sqlx::Error> {
    sqlx::query(UPDATE_BUNDLE_SQL)
        .bind(id)
        .bind(name)
        .bind(hosts)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Inside `tx`: removes a bundle.
pub async fn delete_bundle_in(tx: &mut Tx, id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(DELETE_BUNDLE_SQL)
        .bind(id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}
