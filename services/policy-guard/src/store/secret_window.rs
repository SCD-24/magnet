use super::Store;

pub const MAX_WINDOW_SECS: u32 = 600;

const CLOSE_EXPIRED_SQL: &str = "UPDATE runtime.secret_window w SET closed_at = now() \
     FROM runtime.user_secret s \
     WHERE w.user_id = $1::text AND w.agent_id = ($2::text)::public.ulid \
       AND w.vm_id = ($3::text)::public.ulid \
       AND s.user_id = w.user_id AND s.id = w.secret_id AND s.name = $4 \
       AND w.closed_at IS NULL AND w.expires_at <= now() AND w.opened_at <= now()";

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

const CLOSE_SQL: &str = "UPDATE runtime.secret_window SET closed_at = now() \
     WHERE user_id = $1::text AND agent_id = ($2::text)::public.ulid \
       AND task_id = ($3::text)::public.ulid AND exec_id = $4 AND closed_at IS NULL \
       AND opened_at <= now()";

const CLOSE_DETACHED_SQL: &str = "UPDATE runtime.secret_window w SET closed_at = now() \
     FROM runtime.user_secret s \
     WHERE w.user_id = $1::text AND w.agent_id = ($2::text)::public.ulid \
       AND s.user_id = w.user_id AND s.id = w.secret_id \
       AND w.closed_at IS NULL AND w.opened_at <= now() \
       AND (s.status <> 'set' \
            OR NOT ($2::text = ANY (s.agent_ids)) \
            OR (w.unattended AND NOT (s.allow_unattended AND NOT s.ask_each_time)))";

const EXEC_ENDED_SQL: &str = "SELECT EXISTS (SELECT 1 FROM runtime.secret_exec_end e \
       WHERE e.user_id = $1::text AND e.task_id = ($3::text)::public.ulid AND e.exec_id = $4) \
     OR EXISTS (SELECT 1 FROM runtime.secret_window w \
       WHERE w.user_id = $1::text AND w.agent_id = ($2::text)::public.ulid \
         AND w.task_id = ($3::text)::public.ulid AND w.exec_id = $4 AND w.closed_at IS NOT NULL)";

const MARK_ENDED_SQL: &str = "INSERT INTO runtime.secret_exec_end (user_id, task_id, exec_id) \
     VALUES (($1::text)::public.ulid, ($2::text)::public.ulid, $3) ON CONFLICT DO NOTHING";

const TASK_WINDOW_SQL: &str = "SELECT EXISTS (SELECT 1 \
     FROM runtime.secret_window w \
     JOIN runtime.user_secret s ON s.user_id = w.user_id AND s.id = w.secret_id \
     WHERE w.user_id = $1::text AND w.agent_id = ($2::text)::public.ulid \
       AND w.task_id = ($3::text)::public.ulid AND s.name = $4 \
       AND w.closed_at IS NULL AND w.expires_at > now() \
       AND s.status = 'set' \
       AND $2::text = ANY (s.agent_ids) \
       AND (NOT w.unattended OR (s.allow_unattended AND NOT s.ask_each_time)))";

const EXEC_WINDOW_SQL: &str = "SELECT EXISTS (SELECT 1 \
     FROM runtime.secret_window w \
     JOIN runtime.user_secret s ON s.user_id = w.user_id AND s.id = w.secret_id \
     WHERE w.user_id = $1::text AND w.agent_id = ($2::text)::public.ulid \
       AND w.task_id = ($3::text)::public.ulid AND w.exec_id = $4 AND s.name = $5 \
       AND w.closed_at IS NULL AND w.expires_at > now() \
       AND (NOT w.unattended OR (s.allow_unattended AND NOT s.ask_each_time)))";

const LOCK_EXEC_SQL: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

#[derive(Debug, Clone)]
pub struct NewWindow<'a> {
    pub user_id: &'a str,
    pub agent_id: &'a str,
    pub secret: &'a str,
    pub vm_id: &'a str,
    pub task_id: &'a str,
    pub exec_id: &'a str,
    pub ttl_secs: u32,
    pub unattended: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Opened {
    Yes,
    NoSuchSecret,
    AlreadyOpen,
    ExecEnded,
}

fn exec_lock_key(task_id: &str, exec_id: &str) -> String {
    format!("secret_window:{task_id}:{exec_id}")
}

impl Store {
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

    pub async fn close_secret_windows(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
        exec_id: &str,
    ) -> Result<u64, sqlx::Error> {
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
