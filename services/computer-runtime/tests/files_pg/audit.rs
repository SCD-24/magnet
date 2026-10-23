use super::*;

#[tokio::test]
async fn agent_writes_are_audited_as_untrusted_without_content() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let agent = &agents[0];
    let svc = e.actions(1_000_000, 1_000_000);
    let actor = format!("agent:{agent}");

    let created = result(
        e.run(
            &svc,
            &user,
            agent,
            "files@1:write",
            &json!({ "path": "a.md", "content": "top secret body" }),
        )
        .await
        .unwrap(),
    );
    assert_eq!(created["version"], 1);
    let updated = result(
        e.run(
            &svc,
            &user,
            agent,
            "files@1:write",
            &json!({ "path": "a.md", "content": "second body", "expected_version": 1 }),
        )
        .await
        .unwrap(),
    );
    assert_eq!(updated["version"], 2);
    let stale = result(
        e.run(
            &svc,
            &user,
            agent,
            "files@1:write",
            &json!({ "path": "a.md", "content": "lost", "expected_version": 1 }),
        )
        .await
        .unwrap(),
    );
    assert_eq!(stale, json!({ "error": "version_conflict" }));
    let read = result(
        e.run(
            &svc,
            &user,
            agent,
            "files@1:read",
            &json!({ "path": "a.md" }),
        )
        .await
        .unwrap(),
    );
    assert_eq!(read["text"], "second body");
    let gone = result(
        e.run(
            &svc,
            &user,
            agent,
            "files@1:delete",
            &json!({ "path": "a.md" }),
        )
        .await
        .unwrap(),
    );
    assert_eq!(gone["deleted"], true);

    let rows = events(&e.admin, &user).await;
    let kinds: Vec<&str> = rows.iter().map(|r| r.0.as_str()).collect();
    assert_eq!(
        kinds,
        [
            "shared_file.created",
            "shared_file.updated",
            "shared_file.deleted"
        ],
        "rejected and read calls append nothing"
    );
    for (_, trust, source, agent_id, payload) in &rows {
        assert_eq!(trust, "untrusted");
        assert_eq!(source, &actor);
        assert_eq!(agent_id.as_deref(), Some(agent.as_str()));
        let mut keys: Vec<_> = payload.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["path", "sha256", "size_bytes", "version"]);
        assert!(!payload.to_string().contains("secret"));
    }
    assert_eq!(rows[0].4["path"], format!("agents/{agent}/a.md"));
}
