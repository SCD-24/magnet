//! Seeding of rooms, room members and room-chain tasks for the room-chain approval tests.

use async_trait::async_trait;
use guard_proto::guard::v1::{
    ActionKind, ActionRequest, AgentPrincipal, GetAgentPrincipalRequest, ListGrantsRequest,
    ListGrantsResponse,
};
use policy_guard::clients::{ClientError, Principals};
use sqlx::PgPool;

use super::{new_id, Seed, DEF_VERSION};

/// Tool ref of delegations.
pub const DELEGATE_TOOL_REF: &str = "magnet.delegate";
/// Number of agents (members) in a seeded room.
pub const MEMBERS: usize = 3;
/// Source and trust of the runtime's own `task.created` event.
const EVENT_SOURCE: &str = "agent-runtime";
const EVENT_TRUST: &str = "system";
/// SHA-256 (hex) placeholder of the delegated task text: 64 hex digits.
const TASK_SHA256: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// A user's room with `MEMBERS` agent members.
pub struct Room {
    pub pool: PgPool,
    pub user: String,
    pub id: String,
    pub agents: Vec<String>,
}

impl Room {
    /// A room of a brand-new user.
    pub async fn new(pool: PgPool) -> Self {
        Self::for_user(pool, new_id()).await
    }

    /// Another room of the same user.
    pub async fn sibling(&self) -> Self {
        Self::for_user(self.pool.clone(), self.user.clone()).await
    }

    async fn for_user(pool: PgPool, user: String) -> Self {
        let room = Self {
            pool,
            user,
            id: new_id(),
            agents: (0..MEMBERS).map(|_| new_id()).collect(),
        };
        room.insert().await;
        room
    }

    async fn insert(&self) {
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO registry.\"user\" (id, username) VALUES ($1::text, $1::text) \
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(&self.user)
        .execute(&mut *tx)
        .await
        .unwrap();
        for agent in &self.agents {
            sqlx::query(
                "INSERT INTO registry.agent (id, owner_id, status) \
                 VALUES ($1::text, $2::text, 'active')",
            )
            .bind(agent)
            .bind(&self.user)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO runtime.room (id, user_id, title) VALUES ($1::text, $2::text, 'r')",
        )
        .bind(&self.id)
        .bind(&self.user)
        .execute(&mut *tx)
        .await
        .unwrap();
        for agent in &self.agents {
            sqlx::query(
                "INSERT INTO runtime.room_member (room_id, user_id, agent_id) \
                 VALUES ($1::text, $2::text, $3::text)",
            )
            .bind(&self.id)
            .bind(&self.user)
            .bind(agent)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        tx.commit().await.unwrap();
    }

    async fn tx(&self) -> sqlx::Transaction<'static, sqlx::Postgres> {
        self.seed_for(&self.agents[0], &new_id()).tx().await
    }

    fn seed_for(&self, agent: &str, task: &str) -> Seed {
        Seed {
            pool: self.pool.clone(),
            user: self.user.clone(),
            agent: agent.to_string(),
            task: task.to_string(),
        }
    }

    /// A task of `agent` in this room, in conversation chain `chain`: its `correlation_id` is
    /// the chain and its `task.created` event carries this room as `threadId`.
    pub async fn task(&self, agent: &str, chain: &str) -> Seed {
        self.task_in(agent, Some(chain)).await
    }

    /// A task of `agent` in this room outside any chain, as agent-runtime's keep-awake check
    /// creates it: no `correlation_id`, and a `task.created` event carrying this room as
    /// `threadId`.
    pub async fn unchained_task(&self, agent: &str) -> Seed {
        self.task_in(agent, None).await
    }

    async fn task_in(&self, agent: &str, chain: Option<&str>) -> Seed {
        let seed = self.seed_for(agent, &new_id());
        let mut tx = seed.tx().await;
        sqlx::query(
            "INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, \
             definition_version, correlation_id) \
             VALUES ($1::text, $2::text, $3::text, 'normal', 0, $4, $5::text)",
        )
        .bind(&seed.task)
        .bind(agent)
        .bind(&self.user)
        .bind(DEF_VERSION)
        .bind(chain)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
             user_id, source, trust) VALUES ($1::text, $2::text, $3::text, 'task.created', \
             jsonb_build_object('threadId', $4::text), now(), $5::text, $6, $7)",
        )
        .bind(new_id())
        .bind(agent)
        .bind(&seed.task)
        .bind(&self.id)
        .bind(&self.user)
        .bind(EVENT_SOURCE)
        .bind(EVENT_TRUST)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        seed
    }

    /// Makes `agent` (a member) the room's lead, as Platform API does on create or lead change.
    pub async fn set_lead(&self, agent: &str) {
        let mut tx = self.tx().await;
        sqlx::query("UPDATE runtime.room SET lead_agent_id = $2::text WHERE id = $1::text")
            .bind(&self.id)
            .bind(agent)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    /// Adds a new agent of the user to the room; returns its id.
    pub async fn add_member(&mut self) -> String {
        let agent = new_id();
        let mut tx = self.tx().await;
        sqlx::query(
            "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1::text, $2::text, 'active')",
        )
        .bind(&agent)
        .bind(&self.user)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO runtime.room_member (room_id, user_id, agent_id) \
             VALUES ($1::text, $2::text, $3::text)",
        )
        .bind(&self.id)
        .bind(&self.user)
        .bind(&agent)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        self.agents.push(agent.clone());
        agent
    }

    /// Makes every room-chain scope of this user already expired.
    pub async fn expire_scopes(&self) {
        let seed = self.seed_for(&self.agents[0], &new_id());
        seed.exec(
            "UPDATE policy.room_chain_approval SET expires_at = now() - interval '1 second' \
             WHERE user_id = $1::text",
            &self.user,
        )
        .await;
    }

    /// Removes the scopes, the task rows of `seed`, the room (members cascade) and its registry rows.
    pub async fn cleanup(&self, seed: &Seed) {
        for table in [
            "policy.room_chain_approval",
            "runtime.room",
            "registry.agent",
            "registry.\"user\"",
        ] {
            let mut tx = seed.tx().await;
            sqlx::query(sqlx::AssertSqlSafe(format!("DELETE FROM {table}")))
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        }
        seed.cleanup().await;
    }
}

/// A task of `agent` that `parent`'s task delegated, as agent-runtime creates it: linked to the
/// parent, one delegation deeper, in the parent's chain (`chain`), and with a `task.created` event
/// whose thread is the delegation message, not a room.
pub async fn delegated_task(parent: &Seed, agent: &str, chain: Option<&str>, depth: i32) -> Seed {
    let seed = Seed {
        pool: parent.pool.clone(),
        user: parent.user.clone(),
        agent: agent.to_string(),
        task: new_id(),
    };
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, \
         definition_version, correlation_id, parent_task_id) \
         VALUES ($1::text, $2::text, $3::text, 'normal', $4, $5, $6::text, $7::text)",
    )
    .bind(&seed.task)
    .bind(agent)
    .bind(&seed.user)
    .bind(depth)
    .bind(DEF_VERSION)
    .bind(chain)
    .bind(&parent.task)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, NULL, $2::text, 'task.created', \
         jsonb_build_object('threadId', $3::text), now(), $4::text, $5, $6)",
    )
    .bind(new_id())
    .bind(&seed.task)
    .bind(new_id())
    .bind(&seed.user)
    .bind(EVENT_SOURCE)
    .bind(EVENT_TRUST)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    seed
}

/// A tainted `MESSAGE` from `seed`'s agent to `recipient`.
pub fn tainted_message(seed: &Seed, recipient: &str) -> ActionRequest {
    let mut req = seed.message_request(recipient);
    req.taint = vec!["web".into()];
    req
}

/// A `DELEGATE` from `seed`'s agent to `recipient`, optionally web-tainted.
pub fn delegation(seed: &Seed, recipient: &str, tainted: bool) -> ActionRequest {
    let arguments = format!(
        r#"{{"acceptance_criteria_sha256":null,"recipient_agent_id":"{recipient}","task_sha256":"{TASK_SHA256}"}}"#
    );
    let mut req = seed.message_request(recipient);
    req.kind = ActionKind::Delegate as i32;
    req.tool_ref = DELEGATE_TOOL_REF.into();
    req.arguments = arguments.into_bytes();
    if tainted {
        req.taint = vec!["web".into()];
    }
    req
}

/// Principals that may delegate to any agent in `targets`.
pub struct DelegatingPrincipals {
    pub targets: Vec<String>,
}

#[async_trait]
impl Principals for DelegatingPrincipals {
    async fn get_agent_principal(
        &self,
        req: GetAgentPrincipalRequest,
    ) -> Result<AgentPrincipal, ClientError> {
        Ok(AgentPrincipal {
            agent_id: req.agent_id,
            user_id: req.user_id,
            status: "active".into(),
            active_definition_version: DEF_VERSION.to_string(),
            can_delegate_to: self.targets.clone(),
            handle: String::new(),
        })
    }

    async fn list_grants(&self, _: ListGrantsRequest) -> Result<ListGrantsResponse, ClientError> {
        Ok(ListGrantsResponse { grants: vec![] })
    }
}
