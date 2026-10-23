use super::*;

#[tokio::test]
async fn agent_and_user_writers_never_exceed_the_quota() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let agent = agents[0].clone();
    // Room for exactly two 40-byte files, whoever writes them.
    let svc = e.actions(1_000_000, 100);
    let body = "x".repeat(40);

    let mut calls = Vec::new();
    for n in 0..4 {
        let (svc, user, agent, body) = (svc.clone(), user.clone(), agent.clone(), body.clone());
        let req = e
            .decision(
                &user,
                &agent,
                "files@1:write",
                &json!({ "path": format!("f{n}.md"), "content": body }),
            )
            .await;
        calls.push(tokio::spawn(async move {
            let action = action_of(
                "files@1:write",
                &json!({ "path": format!("f{n}.md"), "content": body }),
            )
            .unwrap();
            let done = svc.execute(&req, &action).await.unwrap();
            result(done).get("path").is_some()
        }));
    }
    // The platform API's `putSharedFile`: the same advisory lock key, then a quota check and an
    // insert in one transaction.
    for n in 0..4 {
        let (pool, user) = (e.admin.clone(), user.clone());
        calls.push(tokio::spawn(async move {
            let mut tx = scoped(&pool, "computer_service", &user).await;
            sqlx::query(
                "SELECT pg_advisory_xact_lock(hashtextextended('shared_file_quota:' || $1::text, 0))",
            )
            .bind(&user)
            .execute(&mut *tx)
            .await
            .unwrap();
            let held: i64 = sqlx::query_scalar(
                "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM computer.shared_file \
                 WHERE user_id = $1::text",
            )
            .bind(&user)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            if held + 40 > 100 {
                tx.rollback().await.unwrap();
                return false;
            }
            sqlx::query(
                "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, \
                 content_type, sha256, updated_by, created_at, updated_at) \
                 VALUES ($1::text, $2::text, $3, $4, 40, 'text/plain', $5, 'user', \
                 clock_timestamp(), clock_timestamp())",
            )
            .bind(ulid())
            .bind(&user)
            .bind(format!("user/u{n}.md"))
            .bind(format!("shared/{user}/u{n}"))
            .bind("ab".repeat(32))
            .execute(&mut *tx)
            .await
            .unwrap();
            tx.commit().await.unwrap();
            true
        }));
    }
    let mut stored = 0;
    for call in calls {
        if call.await.unwrap() {
            stored += 1;
        }
    }
    assert_eq!(stored, 2, "only two 40-byte files fit in 100 bytes");
    assert_eq!(e.used(&user).await, 80);
}
