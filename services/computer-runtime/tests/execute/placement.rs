use super::*;

#[tokio::test]
async fn placement_follows_the_agents_settings() {
    let e = env();
    run(&e, &request()).await.unwrap();
    let shared_vm = e.lifecycle.status(&shared(USER)).await.unwrap();
    assert_eq!(e.desktops.inputs()[0].vm_id, shared_vm.id);

    e.lifecycle
        .update_settings(
            USER,
            AGENT,
            &Change {
                isolated: true,
                shared_enabled: false,
                expected_version: 0,
                ..Change::default()
            },
        )
        .await
        .unwrap();
    let second = "01ARZ3NDEKTSV4RRFFQ69G5FCE";
    e.actions.add_decision(USER, second, decision());
    let mut r = request();
    r.decision_id = second.into();
    run(&e, &r).await.unwrap();
    let iso_vm = e.lifecycle.status(&isolated(USER, AGENT)).await.unwrap();
    assert_ne!(iso_vm.id, shared_vm.id);
    assert_eq!(e.desktops.inputs()[1].vm_id, iso_vm.id);
}

#[tokio::test]
async fn without_an_action_store_nothing_executes() {
    let f = Fixture::new();
    let input = input_of(TOOL, &args()).unwrap();
    let err = f
        .lifecycle
        .execute_action(&request(), &input)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
}
