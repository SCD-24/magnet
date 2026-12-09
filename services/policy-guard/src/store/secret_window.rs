//! Secret windows (`runtime.secret_window`, migration 0324): the time an agent may use one secret
//! through the egress proxy on one VM, for the length of one exec (#45).
//!
//! The Guard opens a window, lists the open ones of an agent on a VM, and closes them. It cannot
//! extend, back-date or reopen one: the grants and the `secret_window_close_only` trigger forbid it,
//! and every statement here is written to stay inside them. A window is open while `closed_at` is
//! null and `expires_at` is in the future. Every statement runs under the user's row-level security.

use super::Store;

/// The longest a window may last, in seconds; the table's CHECK allows ten minutes and no more.
pub const MAX_WINDOW_SECS: u32 = 600;

/// Closes the windows of the same agent, secret and VM that ran out, so the unique index on open
/// windows (which cannot see time) does not block a new one. `closed_at = now()` is never in the
/// future and never before `opened_at` (an expired window was opened before its expiry).
const CLOSE_EXPIRED_SQL: &str = "UPDATE runtime.secret_window w SET closed_at = now() \
     FROM runtime.user_secret s \
     WHERE w.user_id = $1::text AND w.agent_id = ($2::text)::public.ulid \
       AND w.vm_id = ($3::text)::public.ulid \
       AND s.user_id = w.user_id AND s.id = w.secret_id AND s.name = $4 \
       AND w.closed_at IS NULL AND w.expires_at <= now() AND w.opened_at <= now()";

/// Opens one window for the secret `$4` of the user. The secret must exist, be `set`, and list the
/// agent or list none (all agents, until P10): the same rule `secrets@1:send` applies. The secret's
/// id comes from a subselect on `user_secret`, so the caller never names it. One row on success,
/// none when the secret does not qualify or an unexpired window is already open.
const OPEN_SQL: &str = "INSERT INTO runtime.secret_window \
         (user_id, agent_id, secret_id, vm_id, task_id, exec_id, expires_at) \
     SELECT s.user_id, ($2::text)::public.ulid, s.id, ($3::text)::public.ulid, \
            ($5::text)::public.ulid, $6, now() + make_interval(secs => $7::double precision) \
       FROM runtime.user_secret s \
      WHERE s.user_id = $1::text AND s.name = $4 AND s.status = 'set' \
        AND (cardinality(s.agent_ids) = 0 OR $2::text = ANY (s.agent_ids)) \
     ON CONFLICT DO NOTHING";

/// The names of the secrets with an open window for the agent on the VM. A window counts only
/// while its secret is still `set` and still attached to the agent, so revoking or re-attaching a
/// secret ends its windows at once.
const LIST_OPEN_SQL: &str = "SELECT DISTINCT s.name \
     FROM runtime.secret_window w \
     JOIN runtime.user_secret s ON s.user_id = w.user_id AND s.id = w.secret_id \
     WHERE w.user_id = $1::text AND w.agent_id = ($2::text)::public.ulid \
       AND w.vm_id = ($3::text)::public.ulid \
       AND w.closed_at IS NULL AND w.expires_at > now() \
       AND s.status = 'set' \
       AND (cardinality(s.agent_ids) = 0 OR $2::text = ANY (s.agent_ids)) \
     ORDER BY s.name";

/// Closes the open windows an agent's exec opened. Idempotent: a closed window is not touched. A
/// window opened after this transaction began is left alone: closing it at `now()` would be before
/// its `opened_at`, which the table refuses.
const CLOSE_SQL: &str = "UPDATE runtime.secret_window SET closed_at = now() \
     WHERE user_id = $1::text AND agent_id = ($2::text)::public.ulid \
       AND task_id = ($3::text)::public.ulid AND exec_id = $4 AND closed_at IS NULL \
       AND opened_at <= now()";

/// What to open: the ids are ULIDs (the caller checks). `ttl_secs` is clamped to `1..=MAX_WINDOW_SECS`,
/// so a window can never outlast the table's ten-minute limit.
#[derive(Debug, Clone)]
pub struct NewWindow<'a> {
    /// Owning user.
    pub user_id: &'a str,
    /// The agent that runs the exec.
    pub agent_id: &'a str,
    /// Name of the user's secret.
    pub secret: &'a str,
    /// The VM the exec runs on.
    pub vm_id: &'a str,
    /// The task the exec runs in.
    pub task_id: &'a str,
    /// The exec the window is for.
    pub exec_id: &'a str,
    /// How long the window lasts, from now.
    pub ttl_secs: u32,
}

/// Whether `open_secret_window` opened a window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Opened {
    /// A new window is open.
    Yes,
    /// The secret is unknown, not `set`, or not attached to the agent; nothing was opened.
    NoSuchSecret,
    /// An unexpired window for this agent, secret and VM is already open; nothing was opened.
    AlreadyOpen,
}

impl Store {
    /// Opens a window for `w`. Windows of the same agent, secret and VM that ran out are closed in
    /// the same transaction first. A failed read or write is an error, never "opened".
    pub async fn open_secret_window(&self, w: &NewWindow<'_>) -> Result<Opened, sqlx::Error> {
        let mut tx = self.begin(w.user_id).await?;
        sqlx::query(CLOSE_EXPIRED_SQL)
            .bind(w.user_id)
            .bind(w.agent_id)
            .bind(w.vm_id)
            .bind(w.secret)
            .execute(&mut *tx)
            .await?;
        let inserted = sqlx::query(OPEN_SQL)
            .bind(w.user_id)
            .bind(w.agent_id)
            .bind(w.vm_id)
            .bind(w.secret)
            .bind(w.task_id)
            .bind(w.exec_id)
            .bind(f64::from(w.ttl_secs.clamp(1, MAX_WINDOW_SECS)))
            .execute(&mut *tx)
            .await?
            .rows_affected();
        let known = if inserted == 0 {
            sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (SELECT 1 FROM runtime.user_secret s \
                  WHERE s.user_id = $1::text AND s.name = $3 AND s.status = 'set' \
                    AND (cardinality(s.agent_ids) = 0 OR $2::text = ANY (s.agent_ids)))",
            )
            .bind(w.user_id)
            .bind(w.agent_id)
            .bind(w.secret)
            .fetch_one(&mut *tx)
            .await?
        } else {
            true
        };
        tx.commit().await?;
        Ok(match (inserted, known) {
            (1.., _) => Opened::Yes,
            (0, true) => Opened::AlreadyOpen,
            (0, false) => Opened::NoSuchSecret,
        })
    }

    /// The names of the secrets `agent_id` of `user_id` may use on `vm_id` right now, sorted and
    /// without duplicates. A read that fails is an error, never "none".
    pub async fn open_secret_names(
        &self,
        user_id: &str,
        agent_id: &str,
        vm_id: &str,
    ) -> Result<Vec<String>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let names = sqlx::query_scalar(LIST_OPEN_SQL)
            .bind(user_id)
            .bind(agent_id)
            .bind(vm_id)
            .fetch_all(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(names)
    }

    /// Closes the open windows of `exec_id` in `task_id` that `agent_id` ran; returns how many.
    /// Zero when there is none or they are closed already.
    pub async fn close_secret_windows(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
        exec_id: &str,
    ) -> Result<u64, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let closed = sqlx::query(CLOSE_SQL)
            .bind(user_id)
            .bind(agent_id)
            .bind(task_id)
            .bind(exec_id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        tx.commit().await?;
        Ok(closed)
    }
}
