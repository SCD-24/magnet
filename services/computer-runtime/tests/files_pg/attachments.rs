//! `view` against a real database: the chain lookup, row-level security and the tenant boundary.

use computer_runtime::files::ATTACHMENT_REFUSED;
use sha2::{Digest, Sha256};

use super::*;

const PATH: &str = "uploads/thread/01ARZ3NDEKTSV4RRFFQ69G5FB0-note.txt";
const BODY: &[u8] = b"exact bytes";

fn sha() -> String {
    hex::encode(Sha256::digest(BODY))
}

fn view_args() -> Value {
    json!({ "path": PATH, "version": 1, "sha256": sha() })
}

fn refused() -> Value {
    json!({ "error": ATTACHMENT_REFUSED })
}

/// Stores the upload for `user` as the platform API does, its bytes at `key`.
async fn upload(e: &Env, user: &str, key: &str) {
    e.objects.insert(key, BODY, "text/plain");
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    sqlx::query(
        "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, \
         content_type, sha256, updated_by) \
         VALUES ($1::text, $2::text, $3, $4, $5, 'text/plain', $6, 'platform-api')",
    )
    .bind(ulid())
    .bind(user)
    .bind(PATH)
    .bind(key)
    .bind(i32::try_from(BODY.len()).unwrap())
    .bind(sha())
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// Appends an event as `role`, the way that role's service does; returns its id.
async fn event(
    e: &Env,
    user: &str,
    how: (&'static str, &str, &str, &str),
    payload: &Value,
) -> String {
    let (role, kind, source, trust) = how;
    let id = ulid();
    let mut tx = scoped(&e.admin, role, user).await;
    sqlx::query(
        "INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust) \
         VALUES ($1::text, $2, $3, now(), $4::text, $5, $6)",
    )
    .bind(&id)
    .bind(kind)
    .bind(payload)
    .bind(user)
    .bind(source)
    .bind(trust)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

/// A human message that carries the attachment, in a thread of its own.
async fn human_message(e: &Env, user: &str) -> String {
    human_message_in(e, user, &ulid()).await
}

/// A human message that carries the attachment, in `thread`.
async fn human_message_in(e: &Env, user: &str, thread: &str) -> String {
    let payload = json!({
        "threadId": thread, "text": "look", "mentions": [],
        "attachments": [{
            "path": PATH, "version": 1, "sha256": sha(),
            "name": "note.txt", "mediaType": "text/plain", "size": BODY.len(),
        }],
    });
    let how = (
        "event_ingestion_writer",
        "message.received",
        "web-app",
        "user",
    );
    event(e, user, how, &payload).await
}

/// A human message without a file, in `thread`.
async fn bare_message_in(e: &Env, user: &str, thread: &str) -> String {
    let payload = json!({ "threadId": thread, "text": "and now?", "mentions": [] });
    let how = (
        "event_ingestion_writer",
        "message.received",
        "web-app",
        "user",
    );
    event(e, user, how, &payload).await
}

/// An agent's room reply, the source event of the task its @mention wakes.
async fn agent_reply(e: &Env, user: &str) -> String {
    let how = (
        "agent_worker_writer",
        "agent.reply",
        "agent-worker",
        "untrusted",
    );
    event(e, user, how, &json!({ "text": "@other look" })).await
}

/// Creates a task as agent-runtime does; returns its id.
async fn task(e: &Env, user: &str, agent: &str, source: &str, correlation: Option<&str>) -> String {
    let id = ulid();
    let mut tx = scoped(&e.admin, "runtime_service", user).await;
    sqlx::query(
        "INSERT INTO runtime.task (id, owner_agent_id, status, user_id, mode, delegation_depth, \
         source_event_id, correlation_id) VALUES ($1::text, $2::text, 'queued', $3::text, \
         'normal', 0, $4::text, $5::text)",
    )
    .bind(&id)
    .bind(agent)
    .bind(user)
    .bind(source)
    .bind(correlation)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

/// Runs `files@1:view` for `agent` of `user` on `task`.
async fn view(e: &Env, user: &str, agent: &str, task: &str) -> Value {
    let svc = e.actions(1_000_000, 1_000_000);
    let args = view_args();
    let req = e
        .decision_on(user, agent, task, "files@1:view", &args)
        .await;
    let action = action_of("files@1:view", &args).unwrap();
    result(svc.execute(&req, &action).await.unwrap())
}

#[tokio::test]
async fn the_task_a_message_started_reads_the_exact_bytes() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    upload(&e, &user, "direct").await;
    let message = human_message(&e, &user).await;
    let t = task(&e, &user, &agents[0], &message, None).await;
    let got = view(&e, &user, &agents[0], &t).await;
    assert_eq!(got["text"].as_str().unwrap().as_bytes(), BODY);
    assert_eq!(got["version"], 1);
}

#[tokio::test]
async fn a_task_woken_by_a_room_mention_reads_through_the_chain_to_the_human_message() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 2).await;
    upload(&e, &user, "room").await;
    let message = human_message(&e, &user).await;
    // The room task: its correlation id is the message event's own id (subscriber.ts).
    let first = task(&e, &user, &agents[0], &message, Some(&message)).await;
    assert_eq!(
        view(&e, &user, &agents[0], &first).await["text"]
            .as_str()
            .unwrap()
            .as_bytes(),
        BODY
    );
    // Its reply @mentions the second member: the woken task's source event is the reply, and the
    // correlation id carries through (room-reply-subscriber.ts).
    let reply = agent_reply(&e, &user).await;
    let woken = task(&e, &user, &agents[1], &reply, Some(&message)).await;
    let got = view(&e, &user, &agents[1], &woken).await;
    assert_eq!(got["text"].as_str().unwrap().as_bytes(), BODY);
}

#[tokio::test]
async fn a_chain_no_human_message_started_is_refused() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    upload(&e, &user, "agentic").await;
    // A reply with no room conversation: agent-runtime falls back to the reply's own id.
    let reply = agent_reply(&e, &user).await;
    let t = task(&e, &user, &agents[0], &reply, Some(&reply)).await;
    assert_eq!(view(&e, &user, &agents[0], &t).await, refused());
}

#[tokio::test]
async fn an_agent_cannot_read_through_another_agents_task_or_a_message_without_the_file() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 2).await;
    upload(&e, &user, "other").await;
    let message = human_message(&e, &user).await;
    let theirs = task(&e, &user, &agents[0], &message, None).await;
    assert_eq!(view(&e, &user, &agents[1], &theirs).await, refused());

    let bare = json!({ "threadId": ulid(), "text": "hi", "mentions": [] });
    let how = (
        "event_ingestion_writer",
        "message.received",
        "web-app",
        "user",
    );
    let other_message = event(&e, &user, how, &bare).await;
    let mine = task(&e, &user, &agents[1], &other_message, None).await;
    assert_eq!(view(&e, &user, &agents[1], &mine).await, refused());
}

#[tokio::test]
async fn a_later_task_in_the_thread_reads_a_file_from_an_earlier_message() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    upload(&e, &user, "later").await;
    let thread = ulid();
    let first = human_message_in(&e, &user, &thread).await;
    task(&e, &user, &agents[0], &first, None).await;
    let second = bare_message_in(&e, &user, &thread).await;
    let later = task(&e, &user, &agents[0], &second, None).await;
    let got = view(&e, &user, &agents[0], &later).await;
    assert_eq!(got["text"].as_str().unwrap().as_bytes(), BODY);
}

#[tokio::test]
async fn a_later_task_reads_a_file_its_agent_saw_through_a_room_chain() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 2).await;
    upload(&e, &user, "chain").await;
    let thread = ulid();
    let first = human_message_in(&e, &user, &thread).await;
    task(&e, &user, &agents[0], &first, Some(&first)).await;
    let reply = agent_reply(&e, &user).await;
    task(&e, &user, &agents[1], &reply, Some(&first)).await;
    let second = bare_message_in(&e, &user, &thread).await;
    let later = task(&e, &user, &agents[1], &second, Some(&second)).await;
    let got = view(&e, &user, &agents[1], &later).await;
    assert_eq!(got["text"].as_str().unwrap().as_bytes(), BODY);
}

#[tokio::test]
async fn a_file_addressed_only_to_another_agent_in_the_thread_is_refused() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 2).await;
    upload(&e, &user, "theirs").await;
    let thread = ulid();
    let first = human_message_in(&e, &user, &thread).await;
    task(&e, &user, &agents[0], &first, None).await;
    let second = bare_message_in(&e, &user, &thread).await;
    let mine = task(&e, &user, &agents[1], &second, None).await;
    assert_eq!(view(&e, &user, &agents[1], &mine).await, refused());
}

#[tokio::test]
async fn a_file_from_another_thread_is_refused() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    upload(&e, &user, "elsewhere").await;
    let first = human_message_in(&e, &user, &ulid()).await;
    task(&e, &user, &agents[0], &first, None).await;
    let second = bare_message_in(&e, &user, &ulid()).await;
    let other = task(&e, &user, &agents[0], &second, None).await;
    assert_eq!(view(&e, &user, &agents[0], &other).await, refused());
}

#[tokio::test]
async fn a_task_no_human_message_started_gets_nothing_from_its_thread() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    upload(&e, &user, "agentic-thread").await;
    let thread = ulid();
    let first = human_message_in(&e, &user, &thread).await;
    task(&e, &user, &agents[0], &first, None).await;
    let how = (
        "agent_worker_writer",
        "agent.reply",
        "agent-worker",
        "untrusted",
    );
    let reply = event(&e, &user, how, &json!({ "threadId": thread, "text": "hi" })).await;
    let t = task(&e, &user, &agents[0], &reply, Some(&reply)).await;
    assert_eq!(view(&e, &user, &agents[0], &t).await, refused());
}

#[tokio::test]
async fn a_view_leaves_no_bytes_in_the_audit_summary_or_the_events() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    upload(&e, &user, "audit").await;
    let message = human_message(&e, &user).await;
    let t = task(&e, &user, &agents[0], &message, None).await;
    let got = view(&e, &user, &agents[0], &t).await;
    assert_eq!(got["text"].as_str().unwrap().as_bytes(), BODY);

    let mut tx = scoped(&e.admin, "computer_service", &user).await;
    let summaries: Vec<Option<String>> = sqlx::query_scalar(
        "SELECT result_summary FROM computer.action_execution WHERE user_id = $1::text",
    )
    .bind(&user)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(summaries.len(), 1);
    let summary = summaries[0].clone().unwrap();
    let body = String::from_utf8_lossy(BODY).to_string();
    assert!(!summary.contains(&body), "{summary}");
    assert!(!summary.contains(&sha()), "{summary}");
    let rows: Vec<EventRow> = read_events(
        &e.admin,
        &user,
        "SELECT type, trust, source, agent_id::text, payload FROM event_log.event \
         WHERE user_id = $1::text ORDER BY id::text",
        &user,
    )
    .await;
    assert!(rows.iter().any(|r| r.0 == "message.received"));
    assert!(
        rows.iter().all(|r| !r.4.to_string().contains(&body)),
        "a view appends no content to the event log"
    );
}

#[tokio::test]
async fn another_tenant_gets_the_same_refusal_as_a_file_that_does_not_exist() {
    let Some(e) = env().await else { return };
    let (victim, victim_agents) = seed(&e.admin, 1).await;
    let (attacker, attacker_agents) = seed(&e.admin, 1).await;
    upload(&e, &victim, "victim").await;
    let victims_message = human_message(&e, &victim).await;
    let victims_task = task(&e, &victim, &victim_agents[0], &victims_message, None).await;
    assert_eq!(
        view(&e, &victim, &victim_agents[0], &victims_task).await["text"]
            .as_str()
            .unwrap()
            .as_bytes(),
        BODY
    );

    // The victim's task id under the attacker's user: row-level security hides it.
    let across = view(&e, &attacker, &attacker_agents[0], &victims_task).await;
    assert_eq!(across, refused());
    // The attacker's own message naming the victim's path, version and hash: the attacker's user
    // holds no such row. The same refusal as for a path nobody holds.
    let own_message = human_message(&e, &attacker).await;
    let own_task = task(&e, &attacker, &attacker_agents[0], &own_message, None).await;
    assert_eq!(
        view(&e, &attacker, &attacker_agents[0], &own_task).await,
        refused()
    );
}

#[tokio::test]
async fn the_runtime_role_cannot_read_the_tables_the_lookup_uses() {
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin, 0).await;
    for sql in [
        "SELECT payload FROM event_log.event LIMIT 1",
        "SELECT correlation_id FROM runtime.task LIMIT 1",
    ] {
        let mut tx = scoped(&e.admin, "computer_service", &user).await;
        let err = sqlx::query(sql).execute(&mut *tx).await.unwrap_err();
        let code = err.as_database_error().unwrap().code();
        assert_eq!(code.as_deref(), Some("42501"), "{sql}");
        tx.rollback().await.unwrap();
    }
}
