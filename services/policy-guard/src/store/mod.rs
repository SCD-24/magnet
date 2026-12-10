//! Postgres access (sqlx). Every tenant-scoped statement runs in a transaction that
//! first sets `app.user_id`, because the tables use FORCED row-level security.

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

/// An open transaction scoped to one user.
pub type Tx = sqlx::Transaction<'static, sqlx::Postgres>;

/// Maximum pool connections.
const MAX_CONNECTIONS: u32 = 8;
/// How long a request waits for a pooled connection before the store answers "unavailable".
/// sqlx waits 30 s by default, which outlasts the callers' own timeouts (#42).
const ACQUIRE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
/// Postgres `unique_violation` SQLSTATE.
const UNIQUE_VIOLATION: &str = "23505";

/// True when `e` is a unique-constraint violation.
#[must_use]
pub fn is_unique_violation(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .and_then(sqlx::error::DatabaseError::code)
        .is_some_and(|c| c == UNIQUE_VIOLATION)
}

/// Adds `labels` to the task's inherited taint in `tx`, through the `SECURITY DEFINER` function
/// (the guard cannot update the task itself). Idempotent: labels already present are skipped.
pub async fn taint_task(tx: &mut Tx, task_id: &str, labels: &[String]) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT policy.taint_task(($1::text)::public.ulid, $2)")
        .bind(task_id)
        .bind(labels)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// The user's own request that started the run of task `$1`, read for the transaction's user only
/// (`policy.run_request`); NULL when the run has no root user request or the task no run.
const RUN_REQUEST_SQL: &str = "SELECT policy.run_request(run_id::text) \
     FROM policy.task_principal(($1::text)::public.ulid)";

/// The guard's own lookup of a task.
#[derive(Debug, Clone)]
pub struct TaskPrincipal {
    /// Owning user.
    pub user_id: String,
    /// Owning agent.
    pub owner_agent_id: Option<String>,
    /// Task mode (`normal` / `proactive`).
    pub mode: String,
    /// Pinned definition version.
    pub definition_version: Option<i32>,
    /// The task's goal text, if any.
    pub goal: Option<String>,
    /// Agent-message hops from the user's own request (0 when started by a user or routine).
    pub hop: i32,
    /// Delegations between the user's own task and this one (0 for a top-level task).
    pub delegation_depth: i32,
    /// Origin recorded by the creator (`user`, `scheduler`, `agent:<id>`).
    pub requested_by: Option<String>,
    /// Routine that created the task, if any.
    pub routine_id: Option<String>,
    /// Taint labels the task inherited from the tainted agent turn that woke it (empty when none).
    pub inherited_taint: Vec<String>,
    /// The task's stored unattended fact (`runtime.task.unattended`): no user attends it.
    pub unattended: bool,
    /// Who wrote the goal of a routine task (`runtime.task.goal_author`, copied from the routine
    /// at the fire): `user` or `agent:<id>`. `None` is "not known to be the user's": a routine
    /// task fired before the column existed, or by a trigger not yet re-synced.
    pub goal_author: Option<String>,
}

impl TaskPrincipal {
    /// True when the goal is the user's own words: the task was typed by the user, or started by
    /// a routine whose prompt the user wrote. A goal written by another agent's message (`hop > 0`,
    /// or `requested_by = agent:<id>`) is untrusted data, and so is the prompt of a routine an
    /// agent created or edited (#897) or one whose author is not recorded: for a routine task the
    /// recorded `goal_author` must be `user`.
    #[must_use]
    pub fn goal_trusted(&self) -> bool {
        self.hop == 0
            && !self
                .requested_by
                .as_deref()
                .is_some_and(|r| r.starts_with("agent:"))
            && (self.routine_id.is_none() || self.goal_author.as_deref() == Some("user"))
    }

    /// True when no user attends the task: the stored unattended fact, or a routine firing. A
    /// proposal carries that flag itself and the two only tighten each other; the egress proxy has
    /// no proposal, so it reads the same fact from the task.
    #[must_use]
    pub fn unattended(&self) -> bool {
        self.unattended || self.routine_id.is_some()
    }
}

/// Handle to the guard's database.
#[derive(Clone)]
pub struct Store {
    pool: PgPool,
}

impl Store {
    /// Connects to `url`.
    pub async fn connect(url: &str) -> Result<Self, sqlx::Error> {
        let pool = PgPoolOptions::new()
            .max_connections(MAX_CONNECTIONS)
            .acquire_timeout(ACQUIRE_TIMEOUT)
            .connect(url)
            .await?;
        Ok(Self { pool })
    }

    /// Wraps an existing pool.
    #[must_use]
    pub fn from_pool(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Begins a transaction with `app.user_id` set for row-level security.
    pub async fn begin(&self, user_id: &str) -> Result<Tx, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    /// Resolves a task through the `SECURITY DEFINER` function; `None` if unknown.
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

    /// The root user message of the run of `task_id`, read with `app.user_id` set to `user_id` so
    /// another user's run is never read; `None` when the run has none (a routine or agent run, or
    /// a task without a run).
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
        // A task with no routine has no goal author; that is not an untrusted signal.
        assert!(principal(0, Some("scheduler"), None).goal_trusted());
    }

    #[test]
    fn a_goal_of_a_user_written_routine_is_trusted() {
        let t = routine_principal(0, Some("scheduler"), Some("R"), Some("user"));
        assert!(t.goal_trusted());
    }

    /// #897: the prompt of an agent-created (or agent-edited) routine is the agent's text.
    #[test]
    fn a_goal_of_an_agent_written_routine_is_untrusted() {
        let agent = Some("agent:01ARZ3NDEKTSV4RRFFQ69G5FAV");
        // Whatever requested_by says: the recorded goal author decides.
        for by in [Some("scheduler"), Some("user"), agent, None] {
            let t = routine_principal(0, by, Some("R"), agent);
            assert!(!t.goal_trusted(), "requested_by {by:?}");
        }
    }

    /// #897: a routine task with no recorded author (fired before 0226, or by a trigger not yet
    /// re-synced) is not known to be the user's, so it is untrusted.
    #[test]
    fn a_goal_of_a_routine_with_no_recorded_author_is_untrusted() {
        assert!(!routine_principal(0, Some("scheduler"), Some("R"), None).goal_trusted());
        assert!(!routine_principal(0, None, Some("R"), None).goal_trusted());
        // Anything but the exact word `user` is not the user.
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
        // The URL shape that the Compose and Helm packages write. No socket is opened.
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
