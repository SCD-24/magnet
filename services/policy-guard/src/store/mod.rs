mod approval_list;
mod approvals;
mod control;
mod decisions;
mod destinations;
mod dev;
mod dev_settings;
mod gate_switches;
mod paste_view;
mod placement;
mod programs;
mod room_chain;
mod room_delegation;
mod routine_grant;
mod rules;
mod secret_window;
mod sub_agent;
mod sweep;
mod user_secret;

use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};

pub use approval_list::AgentApprovalRow;
pub use approvals::{
    consume_approval, decide_approval, insert_approval, insert_token, mark_expired, mark_signalled,
    pending_channel_codes_in, unsignalled_approvals, ApprovalDetail, ApprovalRow, ChannelCodeRow,
    NewApproval, NewToken, UnsignalledApproval,
};
pub use decisions::{
    insert_decision, insert_event, insert_user_event, latest_decision_in, lock_request,
    task_has_host_event, DecisionRow, NewDecision, DECISION_LOCK_SQL,
};
pub use destinations::{
    bundle_in, bundle_source, delete_allow_in, delete_bundle_in, delete_source_in,
    delete_source_other_hosts_in, find_allow_in, insert_allow_in, insert_bundle_in,
    update_bundle_in, AllowRow, BundleDetail, BundleRow, NewRunGrant, RunGrantRow,
};
pub use dev::{AgentGate, ApprovalPr, PrApproval, PrBlockNotice};
pub use gate_switches::{
    agent_override_in, agent_skip_all_in, clear_agent_run_grants, clear_user_run_grants,
    set_agent_override_in, set_agent_skip_all_in, set_skip_all_in, skip_all_in,
};
pub use paste_view::{PasteViewRow, PastedFileRow};
pub use placement::Placed;
pub use programs::RecordedProgram;
pub use room_chain::{record_room_chain_scope, ChainScopeRow, RoomChainRow, TaskRoomRow};
pub use room_delegation::RoomDelegationRow;
pub use routine_grant::{RoutineGrantFacts, RoutineOrigin, StoredGrant};
pub use rules::{insert_rule_from_approval, NewRule};
pub use secret_window::{NewWindow, Opened, MAX_WINDOW_SECS};
pub use sub_agent::SubAgentRow;
pub use sweep::SweepCounts;
pub use user_secret::UserSecret;

pub type Tx = sqlx::Transaction<'static, sqlx::Postgres>;

const MAX_CONNECTIONS: u32 = 8;
const ACQUIRE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
const UNIQUE_VIOLATION: &str = "23505";

#[must_use]
pub fn is_unique_violation(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .and_then(sqlx::error::DatabaseError::code)
        .is_some_and(|c| c == UNIQUE_VIOLATION)
}

pub async fn taint_task(tx: &mut Tx, task_id: &str, labels: &[String]) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT policy.taint_task(($1::text)::public.ulid, $2)")
        .bind(task_id)
        .bind(labels)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

const RUN_REQUEST_SQL: &str = "SELECT policy.run_request(run_id::text) \
     FROM policy.task_principal(($1::text)::public.ulid)";

#[derive(Debug, Clone)]
pub struct TaskPrincipal {
    pub user_id: String,
    pub owner_agent_id: Option<String>,
    pub mode: String,
    pub definition_version: Option<i32>,
    pub goal: Option<String>,
    pub hop: i32,
    pub delegation_depth: i32,
    pub requested_by: Option<String>,
    pub routine_id: Option<String>,
    pub inherited_taint: Vec<String>,
    pub unattended: bool,
    pub goal_author: Option<String>,
}

impl TaskPrincipal {
    #[must_use]
    pub fn goal_trusted(&self) -> bool {
        self.hop == 0
            && !self
                .requested_by
                .as_deref()
                .is_some_and(|r| r.starts_with("agent:"))
            && (self.routine_id.is_none() || self.goal_author.as_deref() == Some("user"))
    }

    #[must_use]
    pub fn unattended(&self) -> bool {
        self.unattended || self.routine_id.is_some()
    }
}

#[derive(Clone)]
pub struct Store {
    pool: PgPool,
}

impl Store {
    pub async fn connect(url: &str) -> Result<Self, sqlx::Error> {
        let pool = PgPoolOptions::new()
            .max_connections(MAX_CONNECTIONS)
            .acquire_timeout(ACQUIRE_TIMEOUT)
            .connect(url)
            .await?;
        Ok(Self { pool })
    }

    #[must_use]
    pub fn from_pool(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn begin(&self, user_id: &str) -> Result<Tx, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    pub async fn task_principal(
        &self,
        task_id: &str,
    ) -> Result<Option<TaskPrincipal>, sqlx::Error> {
        let row = sqlx::query(
            "SELECT user_id::text AS user_id, owner_agent_id::text AS owner, mode, \
             definition_version, goal, hop, delegation_depth, requested_by, routine_id::text AS routine_id, \
             inherited_taint, unattended, goal_author FROM policy.task_principal(($1::text)::public.ulid)",
        )
        .bind(task_id)
        .fetch_optional(&self.pool)
        .await?;
        row.map(|r| {
            Ok(TaskPrincipal {
                user_id: r.try_get("user_id")?,
                owner_agent_id: r.try_get("owner")?,
                mode: r.try_get::<Option<String>, _>("mode")?.unwrap_or_default(),
                definition_version: r.try_get("definition_version")?,
                goal: r.try_get("goal")?,
                hop: r.try_get::<Option<i32>, _>("hop")?.unwrap_or(0),
                delegation_depth: r
                    .try_get::<Option<i32>, _>("delegation_depth")?
                    .unwrap_or(0),
                requested_by: r.try_get("requested_by")?,
                routine_id: r.try_get("routine_id")?,
                inherited_taint: r
                    .try_get::<Option<Vec<String>>, _>("inherited_taint")?
                    .unwrap_or_default(),
                unattended: r.try_get("unattended")?,
                goal_author: r.try_get("goal_author")?,
            })
        })
        .transpose()
    }

    pub async fn run_request(
        &self,
        user_id: &str,
        task_id: &str,
    ) -> Result<Option<String>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let row: Option<(Option<String>,)> = sqlx::query_as(RUN_REQUEST_SQL)
            .bind(task_id)
            .fetch_optional(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(row.and_then(|(request,)| request))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn principal(hop: i32, requested_by: Option<&str>, routine: Option<&str>) -> TaskPrincipal {
        routine_principal(hop, requested_by, routine, None)
    }

    fn routine_principal(
        hop: i32,
        requested_by: Option<&str>,
        routine: Option<&str>,
        goal_author: Option<&str>,
    ) -> TaskPrincipal {
        TaskPrincipal {
            user_id: "U".into(),
            owner_agent_id: None,
            mode: "normal".into(),
            definition_version: None,
            goal: Some("g".into()),
            hop,
            delegation_depth: 0,
            requested_by: requested_by.map(str::to_string),
            routine_id: routine.map(str::to_string),
            inherited_taint: Vec::new(),
            unattended: false,
            goal_author: goal_author.map(str::to_string),
        }
    }

    #[test]
    fn user_goals_are_trusted() {
        assert!(principal(0, Some("user"), None).goal_trusted());
        assert!(principal(0, None, None).goal_trusted());
        assert!(principal(0, Some("scheduler"), None).goal_trusted());
    }

    #[test]
    fn a_goal_of_a_user_written_routine_is_trusted() {
        let t = routine_principal(0, Some("scheduler"), Some("R"), Some("user"));
        assert!(t.goal_trusted());
    }

    #[test]
    fn a_goal_of_an_agent_written_routine_is_untrusted() {
        let agent = Some("agent:01ARZ3NDEKTSV4RRFFQ69G5FAV");
        for by in [Some("scheduler"), Some("user"), agent, None] {
            let t = routine_principal(0, by, Some("R"), agent);
            assert!(!t.goal_trusted(), "requested_by {by:?}");
        }
    }

    #[test]
    fn a_goal_of_a_routine_with_no_recorded_author_is_untrusted() {
        assert!(!routine_principal(0, Some("scheduler"), Some("R"), None).goal_trusted());
        assert!(!routine_principal(0, None, Some("R"), None).goal_trusted());
        for other in ["", "User", "scheduler", "agent:"] {
            let t = routine_principal(0, Some("scheduler"), Some("R"), Some(other));
            assert!(!t.goal_trusted(), "goal_author {other:?}");
        }
    }

    #[test]
    fn a_hop_never_becomes_trusted_by_its_goal_author() {
        let t = routine_principal(1, Some("scheduler"), Some("R"), Some("user"));
        assert!(!t.goal_trusted());
    }

    #[test]
    fn agent_message_goals_are_untrusted() {
        assert!(!principal(1, Some("agent:A"), None).goal_trusted());
        assert!(!principal(0, Some("agent:A"), None).goal_trusted());
        assert!(!principal(3, None, None).goal_trusted());
        assert!(!principal(1, Some("user"), None).goal_trusted());
    }

    #[test]
    fn a_verify_full_url_with_a_root_certificate_parses() {
        use sqlx::postgres::{PgConnectOptions, PgSslMode};
        use std::str::FromStr;
        let options = PgConnectOptions::from_str(
            "postgres://u@postgres:5432/magnet?sslmode=verify-full&sslrootcert=/var/run/magnet/tls/ca.crt",
        )
        .unwrap();
        assert!(matches!(options.get_ssl_mode(), PgSslMode::VerifyFull));
        assert_eq!(options.get_host(), "postgres");
        assert_eq!(options.get_database(), Some("magnet"));
    }
}
