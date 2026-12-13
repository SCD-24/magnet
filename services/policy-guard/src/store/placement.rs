//! Where an agent's computer is, and whether root there can act as a sibling, read from the Computer
//! Runtime's own rows (`computer.vm`, `computer.agent_settings`), for `CheckAgentPlacement`.

use super::Store;

/// Whether `vm_id` is the VM of `agent_id` of the user: its own isolated VM, or the user's shared VM
/// while the agent's settings are not isolated (no row means not isolated, as the Computer Runtime
/// resolves a placement). `tenant_isolation` limits both tables to the user of the transaction.
/// One row when placed, none when not. `attached_secrets` is false on the shared VM while any agent of
/// the user that is not isolated has root (`root_enabled`), and while the VM is `root_tainted` (a root
/// command ran on it since its system disk was last replaced): root can run as a sibling there, and
/// leave things behind, so the agent line is no proof of who is calling (#900, #804 item D). An
/// isolated VM has no sibling and ignores both.
const PLACED_SQL: &str = "SELECT (v.kind = 'isolated' OR (NOT v.root_tainted AND NOT EXISTS ( \
         SELECT 1 FROM computer.agent_settings r \
          WHERE r.user_id = v.user_id AND NOT r.isolated AND r.root_enabled))) AS attached_secrets \
     FROM computer.vm v \
     WHERE v.id = ($1::text)::public.ulid AND v.user_id = ($2::text)::public.ulid \
       AND ( (v.kind = 'isolated' AND v.agent_id = ($3::text)::public.ulid) \
          OR (v.kind = 'shared' AND NOT COALESCE( \
                (SELECT s.isolated FROM computer.agent_settings s \
                  WHERE s.user_id = v.user_id AND s.agent_id = ($3::text)::public.ulid), false)) )";

/// The VM `agent_id` of the user runs its commands on, as the Computer Runtime places it
/// (`Placement::resolve`): its own isolated VM while its settings say isolated, else the user's one
/// shared VM (no settings row means not isolated). `tenant_isolation` limits both tables to the
/// user of the transaction. At most one row (`vm_one_shared_per_user`, `vm_one_isolated_per_agent`);
/// none when that VM has not been created yet.
const AGENT_VM_SQL: &str = "SELECT v.id::text FROM computer.vm v \
     WHERE v.user_id = ($1::text)::public.ulid \
       AND ( (v.kind = 'isolated' AND v.agent_id = ($2::text)::public.ulid AND COALESCE( \
                (SELECT s.isolated FROM computer.agent_settings s \
                  WHERE s.user_id = v.user_id AND s.agent_id = ($2::text)::public.ulid), false)) \
          OR (v.kind = 'shared' AND NOT COALESCE( \
                (SELECT s.isolated FROM computer.agent_settings s \
                  WHERE s.user_id = v.user_id AND s.agent_id = ($2::text)::public.ulid), false)) )";

/// What the Guard knows about an agent that is placed on a VM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Placed {
    /// Whether secrets attached only to the agent may be injected on this VM.
    pub attached_secrets: bool,
}

impl Store {
    /// Where `agent_id` of `user_id` is on `vm_id`: `None` for a VM that does not exist, one of
    /// another user, another agent's isolated VM, and the shared VM for an isolated agent. The ids
    /// must be ULIDs (the caller checks); a read that fails is an error, never "placed". Runs under
    /// the user's row-level security.
    pub async fn agent_placement(
        &self,
        user_id: &str,
        agent_id: &str,
        vm_id: &str,
    ) -> Result<Option<Placed>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let attached: Option<bool> = sqlx::query_scalar(PLACED_SQL)
            .bind(vm_id)
            .bind(user_id)
            .bind(agent_id)
            .fetch_optional(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(attached.map(|attached_secrets| Placed { attached_secrets }))
    }

    /// The id of the VM `agent_id` of `user_id` runs its commands on, from the Computer Runtime's own
    /// rows and never from a request: `None` when that VM does not exist (yet). The ids must be
    /// ULIDs (the caller checks); a read that fails is an error, never "no VM" and never a guess.
    pub async fn agent_vm(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Option<String>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let vm: Option<String> = sqlx::query_scalar(AGENT_VM_SQL)
            .bind(user_id)
            .bind(agent_id)
            .fetch_optional(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(vm)
    }
}
