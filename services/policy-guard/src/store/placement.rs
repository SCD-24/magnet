use super::Store;

const PLACED_SQL: &str = "SELECT (v.kind = 'isolated') AS attached_secrets, \
         (v.kind = 'shared' AND (v.root_tainted OR EXISTS ( \
            SELECT 1 FROM computer.agent_settings r \
             WHERE r.user_id = v.user_id AND NOT r.isolated AND r.root_enabled))) AS shared_root \
     FROM computer.vm v \
     WHERE v.id = ($1::text)::public.ulid AND v.user_id = ($2::text)::public.ulid \
       AND ( (v.kind = 'isolated' AND v.agent_id = ($3::text)::public.ulid) \
          OR (v.kind = 'shared' AND NOT COALESCE( \
                (SELECT s.isolated FROM computer.agent_settings s \
                  WHERE s.user_id = v.user_id AND s.agent_id = ($3::text)::public.ulid), false)) )";

const AGENT_VM_SQL: &str = "SELECT v.id::text FROM computer.vm v \
     WHERE v.user_id = ($1::text)::public.ulid \
       AND ( (v.kind = 'isolated' AND v.agent_id = ($2::text)::public.ulid AND COALESCE( \
                (SELECT s.isolated FROM computer.agent_settings s \
                  WHERE s.user_id = v.user_id AND s.agent_id = ($2::text)::public.ulid), false)) \
          OR (v.kind = 'shared' AND NOT COALESCE( \
                (SELECT s.isolated FROM computer.agent_settings s \
                  WHERE s.user_id = v.user_id AND s.agent_id = ($2::text)::public.ulid), false)) )";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Placed {
    pub attached_secrets: bool,
    pub shared_root: bool,
}

impl Store {
    pub async fn agent_placement(
        &self,
        user_id: &str,
        agent_id: &str,
        vm_id: &str,
    ) -> Result<Option<Placed>, sqlx::Error> {
        let mut tx = self.begin(user_id).await?;
        let facts: Option<(bool, bool)> = sqlx::query_as(PLACED_SQL)
            .bind(vm_id)
            .bind(user_id)
            .bind(agent_id)
            .fetch_optional(&mut *tx)
            .await?;
        tx.rollback().await?;
        Ok(facts.map(|(attached_secrets, shared_root)| Placed {
            attached_secrets,
            shared_root,
        }))
    }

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
