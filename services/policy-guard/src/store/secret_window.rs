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
/// agent (a secret that lists no agent is nobody's, #45 W8): the same rule `secrets@1:send` applies.
/// `$8` is true for a command of a routine's run: the secret must then also have `allow_unattended`
/// on at this very write (#198), so an owner who turned it off a moment ago is not raced. The secret's
/// id comes from a subselect on `user_secret`, so the caller never names it. One row on success,
/// none when the secret does not qualify or an unexpired window is already open.
const OPEN_SQL: &str = "INSERT INTO runtime.secret_window \
         (user_id, agent_id, secret_id, vm_id, task_id, exec_id, expires_at, unattended) \
     SELECT s.user_id, ($2::text)::public.ulid, s.id, ($3::text)::public.ulid, \
            ($5::text)::public.ulid, $6, now() + make_interval(secs => $7::double precision), \
            $8::boolean \
       FROM runtime.user_secret s \
      WHERE s.user_id = $1::text AND s.name = $4 AND s.status = 'set' \
        AND $2::text = ANY (s.agent_ids) \
        AND (NOT $8::boolean OR (s.allow_unattended AND NOT s.ask_each_time)) \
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
       AND $2::text = ANY (s.agent_ids) \
       AND (NOT w.unattended OR (s.allow_unattended AND NOT s.ask_each_time)) \
     ORDER BY s.name";

/// Closes the open windows an agent's exec opened. Idempotent: a closed window is not touched. A
/// window opened after this transaction began is left alone: closing it at `now()` would be before
/// its `opened_at`, which the table refuses.
const CLOSE_SQL: &str = "UPDATE runtime.secret_window SET closed_at = now() \
     WHERE user_id = $1::text AND agent_id = ($2::text)::public.ulid \
       AND task_id = ($3::text)::public.ulid AND exec_id = $4 AND closed_at IS NULL \
       AND opened_at <= now()";

/// Closes, for good, the open windows of an agent whose secret is no longer usable by it: revoked,
/// not `set`, detached from the agent, or (a window opened for a routine's run, #198) no longer
/// allowed unattended by its owner. The table's close is final (no reopening), so attaching
/// the secret again never brings such a window back. Run before every read of windows and before
/// every open, in the reader's own transaction; the list and the send gate also ignore such a
/// window by their own join, so a window is never usable in the meantime (L1).
const CLOSE_DETACHED_SQL: &str = "UPDATE runtime.secret_window w SET closed_at = now() \
     FROM runtime.user_secret s \
     WHERE w.user_id = $1::text AND w.agent_id = ($2::text)::public.ulid \
       AND s.user_id = w.user_id AND s.id = w.secret_id \
       AND w.closed_at IS NULL AND w.opened_at <= now() \
       AND (s.status <> 'set' \
            OR NOT ($2::text = ANY (s.agent_ids)) \
            OR (w.unattended AND NOT (s.allow_unattended AND NOT s.ask_each_time)))";

/// Whether the exec has ended: its end was recorded (`MARK_ENDED_SQL`, G2), or it already has a
/// closed window (it ended, or its window ran out or was detached). An exec that ended opens nothing
/// more (I1).
const EXEC_ENDED_SQL: &str = "SELECT EXISTS (SELECT 1 FROM runtime.secret_exec_end e \
       WHERE e.user_id = $1::text AND e.task_id = ($3::text)::public.ulid AND e.exec_id = $4) \
     OR EXISTS (SELECT 1 FROM runtime.secret_window w \
       WHERE w.user_id = $1::text AND w.agent_id = ($2::text)::public.ulid \
         AND w.task_id = ($3::text)::public.ulid AND w.exec_id = $4 AND w.closed_at IS NOT NULL)";

/// Records that the exec ended, whether or not it had a window, so an open that arrives after its
/// close is refused (G2). Idempotent: a second close of the exec changes nothing.
const MARK_ENDED_SQL: &str = "INSERT INTO runtime.secret_exec_end (user_id, task_id, exec_id) \
     VALUES (($1::text)::public.ulid, ($2::text)::public.ulid, $3) ON CONFLICT DO NOTHING";

/// Whether the agent has an open window of `task` for the secret `$4`, on any VM: not closed, not
/// expired, and its secret still `set` and still attached to the agent.
const TASK_WINDOW_SQL: &str = "SELECT EXISTS (SELECT 1 \
     FROM runtime.secret_window w \
     JOIN runtime.user_secret s ON s.user_id = w.user_id AND s.id = w.secret_id \
     WHERE w.user_id = $1::text AND w.agent_id = ($2::text)::public.ulid \
       AND w.task_id = ($3::text)::public.ulid AND s.name = $4 \
       AND w.closed_at IS NULL AND w.expires_at > now() \
       AND s.status = 'set' \
       AND $2::text = ANY (s.agent_ids) \
       AND (NOT w.unattended OR (s.allow_unattended AND NOT s.ask_each_time)))";

/// Whether the exec `$4` of the agent in task `$3` has an open window for the secret `$5`.
const EXEC_WINDOW_SQL: &str = "SELECT EXISTS (SELECT 1 \
     FROM runtime.secret_window w \
     JOIN runtime.user_secret s ON s.user_id = w.user_id AND s.id = w.secret_id \
     WHERE w.user_id = $1::text AND w.agent_id = ($2::text)::public.ulid \
       AND w.task_id = ($3::text)::public.ulid AND w.exec_id = $4 AND s.name = $5 \
       AND w.closed_at IS NULL AND w.expires_at > now() \
       AND (NOT w.unattended OR (s.allow_unattended AND NOT s.ask_each_time)))";

/// Serializes the open and the close of one exec, so a close cannot run between an open's check
/// and its insert (I1). Released at the end of the transaction.
const LOCK_EXEC_SQL: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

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
    /// The command belongs to a routine's run (#198): open only if the secret has
    /// `allow_unattended` on (and does not ask each time) at this write.
    pub unattended: bool,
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
    /// The exec ended (its end was recorded, or it has a closed window): nothing was opened (I1, G2).
    ExecEnded,
}

/// The key one exec's open and close lock on.
fn exec_lock_key(task_id: &str, exec_id: &str) -> String {
    format!("secret_window:{task_id}:{exec_id}")
}

impl Store {
    /// Opens a window for `w`. Windows of the same agent, secret and VM that ran out are closed in
    /// the same transaction first. A failed read or write is an error, never "opened".
    pub async fn open_secret_window(&self, w: &NewWindow<'_>) -> Result<Opened, sqlx::Error> {
        let mut tx = self.begin(w.user_id).await?;
        sqlx::query(LOCK_EXEC_SQL)
            .bind(exec_lock_key(w.task_id, w.exec_id))
            .execute(&mut *tx)
            .await?;
        let ended = sqlx::query_scalar::<_, bool>(EXEC_ENDED_SQL)
            .bind(w.user_id)
            .bind(w.agent_id)
            .bind(w.task_id)
            .bind(w.exec_id)
            .fetch_one(&mut *tx)
            .await?;
        if ended {
            tx.rollback().await?;
            return Ok(Opened::ExecEnded);
        }
        sqlx::query(CLOSE_DETACHED_SQL)
            .bind(w.user_id)
            .bind(w.agent_id)
            .execute(&mut *tx)
            .await?;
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
            .bind(w.unattended)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        let known = if inserted == 0 {
            sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (SELECT 1 FROM runtime.user_secret s \
                  WHERE s.user_id = $1::text AND s.name = $3 AND s.status = 'set' \
                    AND $2::text = ANY (s.agent_ids) \
                    AND (NOT $4::boolean OR (s.allow_unattended AND NOT s.ask_each_time)))",
            )
            .bind(w.user_id)
            .bind(w.agent_id)
            .bind(w.secret)
            .bind(w.unattended)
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
        sqlx::query(CLOSE_DETACHED_SQL)
            .bind(user_id)
            .bind(agent_id)
            .execute(&mut *tx)
            .await?;
        let names = sqlx::query_scalar(LIST_OPEN_SQL)
            .bind(user_id)
            .bind(agent_id)
            .bind(vm_id)
            .fetch_all(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(names)
    }

    /// Closes for good the open windows of `agent_id` whose secret is revoked, not `set`, or no
    /// longer attached to it; returns how many. Called on every send decision, also for a send
    /// that is blocked for that very reason, so a detach is final even when nothing else reads
    /// windows before the secret is attached again (L1).
    pub async fn close_detached_secret_windows(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<u64, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let closed = sqlx::query(CLOSE_DETACHED_SQL)
            .bind(user_id)
            .bind(agent_id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        tx.commit().await?;
        Ok(closed)
    }

    /// Whether `agent_id` has an open window of `task_id` for the secret `secret` of `user_id`, on
    /// any VM. Windows of a secret that was detached or revoked are closed for good first. A read
    /// that fails is an error, never "open" and never "none".
    pub async fn has_open_secret_window(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
        secret: &str,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        sqlx::query(CLOSE_DETACHED_SQL)
            .bind(user_id)
            .bind(agent_id)
            .execute(&mut *tx)
            .await?;
        let open = sqlx::query_scalar::<_, bool>(TASK_WINDOW_SQL)
            .bind(user_id)
            .bind(agent_id)
            .bind(task_id)
            .bind(secret)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(open)
    }

    /// Whether `exec_id` of `task_id` already has an open window of `agent_id` for `secret`: the
    /// window an earlier, concurrent or repeated proposal of the same exec opened. A read that
    /// fails is an error, never "open" and never "none".
    pub async fn exec_has_open_window(&self, w: &NewWindow<'_>) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(w.user_id).await?;
        let open = sqlx::query_scalar::<_, bool>(EXEC_WINDOW_SQL)
            .bind(w.user_id)
            .bind(w.agent_id)
            .bind(w.task_id)
            .bind(w.exec_id)
            .bind(w.secret)
            .fetch_one(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(open)
    }

    /// Closes the open windows of `exec_id` in `task_id` that `agent_id` ran; returns how many.
    /// Zero when there is none or they are closed already. It also records that the exec ended,
    /// even when it had no window, so a later open of the exec is refused (G2).
    pub async fn close_secret_windows(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
        exec_id: &str,
    ) -> Result<u64, sqlx::Error> {
        // Two passes, each its own transaction under the exec's lock. `closed_at = now()` is the
        // transaction's start, so a window an open committed after the first pass began has an
        // `opened_at` the first pass cannot close at; the second pass starts after it and can (I1).
        let mut closed = 0;
        for pass in 0..2 {
            let mut tx = self.begin(user_id).await?;
            sqlx::query(LOCK_EXEC_SQL)
                .bind(exec_lock_key(task_id, exec_id))
                .execute(&mut *tx)
                .await?;
            if pass == 0 {
                sqlx::query(MARK_ENDED_SQL)
                    .bind(user_id)
                    .bind(task_id)
                    .bind(exec_id)
                    .execute(&mut *tx)
                    .await?;
            }
            closed += sqlx::query(CLOSE_SQL)
                .bind(user_id)
                .bind(agent_id)
                .bind(task_id)
                .bind(exec_id)
                .execute(&mut *tx)
                .await?
                .rows_affected();
            tx.commit().await?;
        }
        Ok(closed)
    }
}
