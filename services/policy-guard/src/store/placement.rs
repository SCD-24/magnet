//! Where an agent's computer is, read from the Computer Runtime's own rows (`computer.vm`,
//! `computer.agent_settings`), for `CheckAgentPlacement`.

use super::Store;

/// Whether `vm_id` is the VM of `agent_id` of the user: its own isolated VM, or the user's shared VM
/// while the agent's settings are not isolated (no row means not isolated, as the Computer Runtime
/// resolves a placement). `tenant_isolation` limits both tables to the user of the transaction.
const PLACED_SQL: &str = "SELECT EXISTS ( \
     SELECT 1 FROM computer.vm v \
     WHERE v.id = ($1::text)::public.ulid AND v.user_id = ($2::text)::public.ulid \
       AND ( (v.kind = 'isolated' AND v.agent_id = ($3::text)::public.ulid) \
          OR (v.kind = 'shared' AND NOT COALESCE( \
                (SELECT s.isolated FROM computer.agent_settings s \
                  WHERE s.user_id = v.user_id AND s.agent_id = ($3::text)::public.ulid), false)) ) )";

impl Store {
    /// Whether `vm_id` hosts `agent_id` of `user_id`: false for a VM that does not exist, one of
    /// another user, another agent's isolated VM, and the shared VM for an isolated agent. The ids
    /// must be ULIDs (the caller checks); a read that fails is an error, never "placed". Runs under
    /// the user's row-level security.
    pub async fn agent_placed_on_vm(
        &self,
        user_id: &str,
        agent_id: &str,
        vm_id: &str,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let placed: bool = sqlx::query_scalar(PLACED_SQL)
            .bind(vm_id)
            .bind(user_id)
            .bind(agent_id)
            .fetch_one(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(placed)
    }
}
