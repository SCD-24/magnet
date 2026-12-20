#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::Ordering::SeqCst;

use common::{connect, new_id, Harness, Seed, DEF_VERSION};
use guard_proto::guard::v1::{ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::config::GateMode;
use policy_guard::eval::routine_grant::spec_hash;
use policy_guard::store::Store;
use serde_json::{json, Value};
use sqlx::PgPool;
use tonic::{Code, Status};

const COMPUTER: &str = "internal:computer";
const PROMPT: &str = "Check the room and summarise it.";
const BROWSER: &str = "open-browser";

type Verdict = (Outcome, String, String);

fn harness(pool: PgPool, mode: GateMode) -> Harness {
    let mut h = Harness::new(Store::from_pool(pool));
    let grant = ("computer".to_string(), GrantMode::Allow);
    h.principals.extra_grants.lock().unwrap().push(grant);
    h.risk.computer_internal.store(true, SeqCst);
    h.deps.routine_grant_mode = mode;
    h
}

struct Fixture {
    h: Harness,
    seed: Seed,
    routine: String,
}

async fn setup(mode: GateMode) -> Option<Fixture> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let routine = new_id();
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO registry.\"user\" (id, username) VALUES ($1::public.ulid, $1) \
         ON CONFLICT DO NOTHING",
    )
    .bind(&seed.user)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO registry.agent (id, owner_id) VALUES ($2::public.ulid, $1::public.ulid) \
         ON CONFLICT DO NOTHING",
    )
    .bind(&seed.user)
    .bind(&seed.agent)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO scheduling.routine (id, user_id, agent_id, name, kind, cron, prompt) \
         VALUES ($1::text, $2::text, $3::text, 'r', 'schedule', '0 * * * *', $4)",
    )
    .bind(&routine)
    .bind(&seed.user)
    .bind(&seed.agent)
    .bind(PROMPT)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE runtime.task SET routine_id = $2::text, unattended = true WHERE id = $1::text",
    )
    .bind(&seed.task)
    .bind(&routine)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    Some(Fixture {
        h: harness(pool, mode),
        seed,
        routine,
    })
}

impl Fixture {
    fn commands() -> Value {
        json!([
            {"action":"start_program","command":BROWSER,"mode":"display","ports":[]},
            {"action":"exec","command":"ls -la","mode":"none","ports":[]}
        ])
    }

    async fn grant(&self, from: i64, until: i64, revoked: bool) {
        let hash = spec_hash(&self.seed.agent, "schedule", None, PROMPT);
        let mut tx = self.seed.tx().await;
        sqlx::query(
            "INSERT INTO scheduling.routine_grant \
             (id, user_id, routine_id, spec_hash, created_at, expires_at, commands, hosts, limits) \
             VALUES ($1::text, $2::text, $3::text, $4, \
               floor(extract(epoch FROM now()))::bigint + $5, \
               floor(extract(epoch FROM now()))::bigint + $6, $7, '[]'::jsonb, $8)",
        )
        .bind(new_id())
        .bind(&self.seed.user)
        .bind(&self.routine)
        .bind(hash)
        .bind(from)
        .bind(until)
        .bind(Self::commands())
        .bind(json!({"wall_clock_s":3600,"cpu_s":3600,"memory_mib":512,"processes":32}))
        .execute(&mut *tx)
        .await
        .unwrap();
        if revoked {
            sqlx::query(
                "UPDATE scheduling.routine_grant SET revoked_at = created_at WHERE routine_id = $1::text",
            )
            .bind(&self.routine)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        tx.commit().await.unwrap();
    }

    async fn live_grant(&self) {
        self.grant(-60, 3600, false).await;
    }

    async fn edit_prompt(&self) {
        let mut tx = self.seed.tx().await;
        sqlx::query("UPDATE scheduling.routine SET prompt = 'Something else.' WHERE id = $1::text")
            .bind(&self.routine)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    async fn child(&self, parent: Option<&str>, origin: Option<&str>, run: Option<&str>) -> String {
        let id = new_id();
        let mut tx = self.seed.tx().await;
        sqlx::query(
            "INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, \
             definition_version, parent_task_id, origin_routine_id, run_id, unattended) \
             VALUES ($1::text, $2::text, $3::text, 'normal', 1, $4, $5::text, $6::text, $7::text, true)",
        )
        .bind(&id)
        .bind(&self.seed.agent)
        .bind(&self.seed.user)
        .bind(DEF_VERSION)
        .bind(parent)
        .bind(origin)
        .bind(run)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        id
    }

    fn from_task(req: ActionRequest, task: &str) -> ActionRequest {
        ActionRequest {
            task_id: task.to_string(),
            ..req
        }
    }

    fn request(&self, action: &str, args: &Value) -> ActionRequest {
        let mut req = self.seed.request();
        req.tool_ref = format!("computer@1:{action}");
        req.destination = COMPUTER.into();
        req.arguments = serde_json::to_vec(args).unwrap();
        req.credential_handle = String::new();
        req
    }

    fn browser(&self) -> ActionRequest {
        self.request(
            "start_program",
            &json!({"name":"b","command":BROWSER,"display":true}),
        )
    }

    fn ls(&self) -> ActionRequest {
        self.request("exec", &json!({"command":"ls -la","timeout_s":60}))
    }

    async fn propose(&self, req: ActionRequest) -> Result<Verdict, Status> {
        let caller = req.agent_id.clone();
        let out = propose_action(&self.h.deps, &caller, req).await?;
        Ok((out.outcome(), out.stage, out.reason))
    }

    async fn verdict(&self, req: ActionRequest) -> Verdict {
        self.propose(req).await.unwrap()
    }

    async fn cleanup(&self) {
        for table in ["scheduling.routine_grant", "scheduling.routine"] {
            let mut tx = self.seed.tx().await;
            sqlx::query(sqlx::AssertSqlSafe(format!("DELETE FROM {table}")))
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        }
        self.seed.cleanup().await;
    }
}

fn refused(reason: &str) -> Verdict {
    (Outcome::Block, "hard_rules".into(), reason.into())
}

fn is_grant_refusal(v: &Verdict) -> bool {
    v.2.starts_with("grant_")
}

#[tokio::test]
async fn off_by_default_nothing_is_read_and_a_call_is_decided_as_before() {
    let Some(f) = setup(GateMode::Off).await else {
        return;
    };
    let before = f.verdict(f.browser()).await;
    assert!(!is_grant_refusal(&before), "{before:?}");
    f.live_grant().await;
    assert_eq!(f.verdict(f.browser()).await.2, before.2);
    f.cleanup().await;
}

#[tokio::test]
async fn enforce_refuses_a_routine_with_no_grant_for_each_command_action() {
    let Some(f) = setup(GateMode::Enforce).await else {
        return;
    };
    for req in [
        f.browser(),
        f.ls(),
        f.request("run_job", &json!({"name":"j","command":"ls"})),
    ] {
        assert_eq!(f.verdict(req).await, refused("grant_missing"));
    }
    f.cleanup().await;
}

#[tokio::test]
async fn enforce_leaves_a_covered_call_to_the_stages_after_it() {
    let Some(f) = setup(GateMode::Enforce).await else {
        return;
    };
    f.live_grant().await;
    for req in [f.browser(), f.ls()] {
        let v = f.verdict(req).await;
        assert!(!is_grant_refusal(&v), "{v:?}");
    }
    let other = f.request("exec", &json!({"command":"rm -rf ~","timeout_s":60}));
    assert_eq!(f.verdict(other).await, refused("grant_command_not_granted"));
    let long = f.request("exec", &json!({"command":"ls -la","timeout_s":600}));
    assert!(!is_grant_refusal(&f.verdict(long).await));
    let desktop = f.request(
        "start_program",
        &json!({"name":"b","command":BROWSER,"display":true,"desktop":true}),
    );
    assert_eq!(
        f.verdict(desktop).await,
        refused("grant_action_not_covered")
    );
    f.cleanup().await;
}

#[tokio::test]
async fn enforce_refuses_an_expired_a_revoked_and_a_not_yet_valid_grant() {
    for (from, until, revoked, reason) in [
        (-7200, -3600, false, "grant_expired"),
        (-60, 3600, true, "grant_revoked"),
        (3600, 7200, false, "grant_not_yet_valid"),
    ] {
        let Some(f) = setup(GateMode::Enforce).await else {
            return;
        };
        f.grant(from, until, revoked).await;
        assert_eq!(f.verdict(f.browser()).await, refused(reason), "{reason}");
        f.cleanup().await;
    }
}

#[tokio::test]
async fn enforce_voids_the_grant_when_the_routine_spec_changes() {
    let Some(f) = setup(GateMode::Enforce).await else {
        return;
    };
    f.live_grant().await;
    assert!(!is_grant_refusal(&f.verdict(f.browser()).await));
    f.edit_prompt().await;
    assert_eq!(f.verdict(f.browser()).await, refused("grant_spec_changed"));
    f.cleanup().await;
}

#[tokio::test]
async fn the_stage_reads_only_the_unattended_task_of_a_routine() {
    let Some(f) = setup(GateMode::Enforce).await else {
        return;
    };
    let mut tx = f.seed.tx().await;
    sqlx::query("UPDATE runtime.task SET unattended = false WHERE id = $1::text")
        .bind(&f.seed.task)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(f.verdict(f.browser()).await, refused("grant_missing"));
    let mut tx = f.seed.tx().await;
    sqlx::query("UPDATE runtime.task SET routine_id = NULL, unattended = true WHERE id = $1::text")
        .bind(&f.seed.task)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert!(!is_grant_refusal(&f.verdict(f.browser()).await));
    let mut tx = f.seed.tx().await;
    sqlx::query("UPDATE runtime.task SET routine_id = $2::text WHERE id = $1::text")
        .bind(&f.seed.task)
        .bind(&f.routine)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let shot = f.request("screenshot", &json!({}));
    assert!(!is_grant_refusal(&f.verdict(shot).await));
    f.cleanup().await;
}

#[tokio::test]
async fn shadow_logs_and_never_refuses() {
    let Some(f) = setup(GateMode::Shadow).await else {
        return;
    };
    let v = f.verdict(f.browser()).await;
    assert!(!is_grant_refusal(&v), "{v:?}");
    f.cleanup().await;
}

#[tokio::test]
async fn another_users_routine_reads_as_no_grant() {
    let Some(f) = setup(GateMode::Enforce).await else {
        return;
    };
    f.live_grant().await;
    let mine =
        f.h.deps
            .store
            .routine_grant_facts(&f.seed.user, &f.routine)
            .await;
    assert!(mine.unwrap().is_some_and(|x| x.grant.is_some()));
    let theirs =
        f.h.deps
            .store
            .routine_grant_facts(&new_id(), &f.routine)
            .await
            .unwrap();
    assert!(theirs.is_none());
    let nobody = f.h.deps.store.routine_grant_facts("", &f.routine).await;
    assert!(nobody.is_err() || nobody.unwrap().is_none());
    f.cleanup().await;
}

#[tokio::test]
async fn a_failed_read_fails_the_proposal_in_enforce_and_never_allows_it() {
    let Some(f) = setup(GateMode::Enforce).await else {
        return;
    };
    f.live_grant().await;
    let opts = (*f.seed.pool.connect_options()).clone();
    let opts = opts.options([("lock_timeout", "100")]);
    let locked = harness(
        sqlx::postgres::PgPoolOptions::new()
            .connect_with(opts)
            .await
            .unwrap(),
        GateMode::Enforce,
    );
    let mut tx = f.seed.tx().await;
    sqlx::query("LOCK TABLE scheduling.routine_grant IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *tx)
        .await
        .unwrap();
    let caller = f.seed.agent.clone();
    let out = propose_action(&locked.deps, &caller, f.browser()).await;
    let other = propose_action(&locked.deps, &caller, f.request("screenshot", &json!({}))).await;
    tx.rollback().await.unwrap();
    let err = out.unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::Unavailable, "store_unavailable")
    );
    assert!(other.is_ok());
    f.cleanup().await;
}

#[tokio::test]
async fn a_routines_child_task_meets_the_routines_grant_for_exec() {
    let Some(f) = setup(GateMode::Enforce).await else {
        return;
    };
    let routine = f.routine.clone();
    let copied = f.child(Some(&f.seed.task), Some(&routine), None).await;
    let grandchild = f.child(Some(&copied), Some(&routine), None).await;
    let old_child = f.child(Some(&f.seed.task), None, None).await;
    let old_grandchild = f.child(Some(&old_child), None, None).await;
    let mut tx = f.seed.tx().await;
    sqlx::query("UPDATE runtime.task SET run_id = id WHERE id = $1::text")
        .bind(&f.seed.task)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let by_run = f.child(None, None, Some(&f.seed.task)).await;
    for task in [&copied, &grandchild, &old_child, &old_grandchild, &by_run] {
        for req in [
            f.ls(),
            f.request("run_job", &json!({"name":"j","command":"ls"})),
        ] {
            let v = f.verdict(Fixture::from_task(req, task)).await;
            assert_eq!(v, refused("grant_missing"), "task {task}");
        }
    }
    f.live_grant().await;
    let named = f.verdict(Fixture::from_task(f.ls(), &copied)).await;
    assert!(!is_grant_refusal(&named), "{named:?}");
    let other = f.request("exec", &json!({"command":"rm -rf ~","timeout_s":60}));
    assert_eq!(
        f.verdict(Fixture::from_task(other, &old_grandchild)).await,
        refused("grant_command_not_granted")
    );
    f.cleanup().await;
}

#[tokio::test]
async fn a_task_with_no_routine_in_its_lineage_is_decided_as_before() {
    let Some(f) = setup(GateMode::Enforce).await else {
        return;
    };
    let mut tx = f.seed.tx().await;
    sqlx::query("UPDATE runtime.task SET routine_id = NULL WHERE id = $1::text")
        .bind(&f.seed.task)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let wake = f.child(None, None, None).await;
    let child = f.child(Some(&f.seed.task), None, None).await;
    for task in [&wake, &child] {
        let v = f.verdict(Fixture::from_task(f.ls(), task)).await;
        assert!(!is_grant_refusal(&v), "{v:?}");
    }
    f.cleanup().await;
}

#[tokio::test]
async fn a_restart_continuation_keeps_its_own_rule_for_start_program_only() {
    let Some(f) = setup(GateMode::Enforce).await else {
        return;
    };
    let restart = f.child(Some(&f.seed.task), Some(&f.routine), None).await;
    let mut tx = f.seed.tx().await;
    sqlx::query(
        "UPDATE runtime.task SET requested_by = 'computer-runtime:restart' WHERE id = $1::text",
    )
    .bind(&restart)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let v = f.verdict(Fixture::from_task(f.browser(), &restart)).await;
    assert!(!is_grant_refusal(&v), "{v:?}");
    let v = f.verdict(Fixture::from_task(f.ls(), &restart)).await;
    assert_eq!(v, refused("grant_missing"));
    f.cleanup().await;
}

#[tokio::test]
async fn enforce_refuses_a_command_when_the_tasks_origin_cannot_be_resolved() {
    let Some(f) = setup(GateMode::Enforce).await else {
        return;
    };
    let orphan = f.child(Some(&new_id()), None, None).await;
    let v = f.verdict(Fixture::from_task(f.ls(), &orphan)).await;
    assert_eq!(v, refused("grant_origin_unresolved"));
    let shot = f.request("screenshot", &json!({}));
    assert!(!is_grant_refusal(
        &f.verdict(Fixture::from_task(shot, &orphan)).await
    ));
    f.cleanup().await;
    let Some(f) = setup(GateMode::Shadow).await else {
        return;
    };
    let orphan = f.child(Some(&new_id()), None, None).await;
    let v = f.verdict(Fixture::from_task(f.ls(), &orphan)).await;
    assert!(!is_grant_refusal(&v), "{v:?}");
    f.cleanup().await;
}

#[tokio::test]
async fn another_users_task_is_never_read_as_a_routine_origin() {
    let Some(f) = setup(GateMode::Enforce).await else {
        return;
    };
    let mine = f.child(Some(&f.seed.task), None, None).await;
    let origin =
        f.h.deps
            .store
            .routine_origin(&f.seed.user, &mine)
            .await
            .unwrap();
    assert_eq!(
        origin,
        policy_guard::store::RoutineOrigin::Routine(f.routine.clone())
    );
    let theirs =
        f.h.deps
            .store
            .routine_origin(&new_id(), &mine)
            .await
            .unwrap();
    assert_eq!(theirs, policy_guard::store::RoutineOrigin::Unresolved);
    f.cleanup().await;
}
