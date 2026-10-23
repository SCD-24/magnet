use super::*;

#[tokio::test]
async fn changes_page_oldest_first_and_stay_inside_the_users_rows() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let other = caller(&e).await;
    let svc = service(&e, 1, 1_000);
    for (n, p) in ["a", "b", "c"].iter().enumerate() {
        svc.commit(&c, p, &sha(u8::try_from(n).unwrap()), 1, "", None)
            .await
            .unwrap();
    }
    svc.commit(&other, "theirs", &sha(7), 1, "", None)
        .await
        .unwrap();
    // A rewrite moves the file to the end of the feed.
    svc.commit(&c, "a", &sha(5), 1, "", None).await.unwrap();

    let first = svc.changes(&c, "", 2).await.unwrap();
    let paths = |p: &computer_runtime::shared::Changes| {
        p.files
            .iter()
            .map(|(c, _)| c.file.path.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(paths(&first), ["b", "c"]);
    let seq = first.next_cursor.strip_prefix('s').unwrap();
    assert!(seq.parse::<i64>().unwrap() > 0, "{}", first.next_cursor);
    assert_eq!(
        first.files[0].1,
        format!("get:shared/{}/{}/{}", c.user_id, c.agent_id, sha(1))
    );
    let second = svc.changes(&c, &first.next_cursor, 2).await.unwrap();
    assert_eq!(paths(&second), ["a"]);
    let end = svc.changes(&c, &second.next_cursor, 2).await.unwrap();
    assert_eq!(end.files.len(), 0);
    assert_eq!(end.next_cursor, second.next_cursor);
    assert_eq!(
        paths(&svc.changes(&other, "", 0).await.unwrap()),
        ["theirs"]
    );
}

#[tokio::test]
async fn deletes_and_moves_reach_the_feed_as_tombstones_in_commit_order() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let other = caller(&e).await;
    let svc = service(&e, 1, 1_000);
    svc.commit(&c, "a", &sha(1), 1, "", None).await.unwrap();
    svc.commit(&c, "b", &sha(2), 1, "", None).await.unwrap();
    let before = svc.changes(&c, "", 0).await.unwrap().next_cursor;

    svc.rename(&c, "a", "moved", Some(1)).await.unwrap();
    svc.delete(&c, "b", Some(1)).await.unwrap();
    let page = svc.changes(&c, &before, 0).await.unwrap();
    let got: Vec<_> = page
        .files
        .iter()
        .map(|(ch, url)| {
            let f = &ch.file;
            (
                f.path.as_str(),
                ch.deleted,
                f.version,
                f.sha256.clone(),
                url.is_empty(),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            ("moved", false, 2, sha(1), false),
            ("a", true, 1, sha(1), true),
            ("b", true, 1, sha(2), true),
        ]
    );
    // Seen once: nothing follows the last tombstone, and another user sees none of it.
    assert_eq!(feed(&svc, &c, &page.next_cursor).await, []);
    assert_eq!(feed(&svc, &other, "").await, []);

    // Writing a deleted path again replaces its tombstone by the new file.
    svc.commit(&c, "b", &sha(3), 1, "", Some(0)).await.unwrap();
    assert_eq!(
        feed(&svc, &c, &before).await,
        [("moved", false), ("a", true), ("b", false)].map(|(p, d)| (p.into(), d))
    );
}

#[tokio::test]
async fn a_write_that_commits_late_is_listed_after_a_cursor_taken_before_its_commit() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let svc = service(&e, 1, 1_000);

    // The platform API stamps updated_at = now(), the start of its transaction.
    let mut slow = scoped(&e.admin, "platform_api_files", &c.user_id).await;
    sqlx::query("SELECT now()")
        .execute(&mut *slow)
        .await
        .unwrap();
    svc.commit(&c, "fast", &sha(1), 1, "", None).await.unwrap();
    let between = svc.changes(&c, "", 0).await.unwrap().next_cursor;
    sqlx::query(
        "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, sha256, \
         updated_by) VALUES ($1::text, $2::text, 'slow', $3, 1, $4, 'platform-api')",
    )
    .bind(ulid())
    .bind(&c.user_id)
    .bind(format!("{}/{}", c.user_id, ulid()))
    .bind(sha(2))
    .execute(&mut *slow)
    .await
    .unwrap();
    slow.commit().await.unwrap();

    assert_eq!(
        feed(&svc, &c, &between).await,
        [("slow".to_string(), false)]
    );
}
