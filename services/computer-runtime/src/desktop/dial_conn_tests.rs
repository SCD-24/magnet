use super::*;

const CONNECT_LINE: &str = "CONNECT 4231\n";

async fn restart(rig: Rig) -> Rig {
    let Rig {
        cfg,
        ca,
        stop,
        server,
        mux,
        _dir: dir,
        ..
    } = rig;
    mux.abort();
    let _ = mux.await;
    let _ = stop.send(());
    server.await.unwrap();
    let uds = VmLayout::new(&cfg, VM_ID).unwrap().vsock_socket();
    std::fs::remove_file(&uds).unwrap();
    let desktop = StubDesktop::default();
    let (addr, stop, server) = serve_daemon(&ca, desktop.clone()).await;
    let (mux, seen) = bridge_mux(&uds, addr, 0);
    Rig {
        cfg,
        ca,
        stop,
        server,
        mux,
        seen,
        desktop,
        _dir: dir,
    }
}

#[tokio::test]
async fn two_inputs_to_one_vm_use_one_connection() {
    let rig = Rig::start().await;
    let driver = ready_driver(&rig, mtls(&rig.ca, RUNTIME_URI), LONG_READY_CAP);

    for _ in 0..2 {
        let out = driver
            .agent_input(&vm(), &input("click", &[]))
            .await
            .unwrap();
        assert_eq!(out.result, OBSERVED);
    }

    assert_eq!(rig.desktop.inputs.lock().unwrap().len(), 2);
    assert_eq!(rig.seen.lock().unwrap().as_slice(), [CONNECT_LINE]);
    rig.stop().await;
}

#[tokio::test]
async fn a_restarted_daemon_is_reached_over_a_new_connection() {
    let rig = Rig::start().await;
    let driver = ready_driver(&rig, mtls(&rig.ca, RUNTIME_URI), LONG_READY_CAP);
    driver
        .agent_input(&vm(), &input("click", &[]))
        .await
        .unwrap();

    let rig = restart(rig).await;
    let out = driver
        .agent_input(&vm(), &input("click", &[]))
        .await
        .unwrap();

    assert_eq!(out.result, OBSERVED);
    assert_eq!(rig.desktop.inputs.lock().unwrap().len(), 1);
    assert_eq!(rig.seen.lock().unwrap().as_slice(), [CONNECT_LINE]);
    rig.stop().await;
}

#[tokio::test]
async fn a_channel_whose_connection_was_lost_never_reconnects() {
    let rig = Rig::start().await;
    let tls = mtls(&rig.ca, RUNTIME_URI);
    let dialer = VsockDialer::new(tls, TEST_DNS_NAME.to_string(), rig.cfg.clone());
    let channel = dialer.connect(&vm()).await.unwrap();

    let rig = restart(rig).await;
    let status = KeyDistributionClient::new(channel)
        .publish_keys(KeySet::default())
        .await
        .unwrap_err();

    assert!(std::error::Error::source(&status).is_some(), "{status}");
    assert!(
        rig.seen.lock().unwrap().is_empty(),
        "the channel reconnected"
    );
    rig.stop().await;
}

#[test]
fn the_url_dialer_substitutes_the_vm_id() {
    let dialer = UrlDialer::new(
        mtls(&TestCa::new(), RUNTIME_URI),
        "https://{vm_id}.vms.internal:4231".to_string(),
        TEST_DNS_NAME.to_string(),
    );
    assert_eq!(
        dialer.url(&vm()),
        format!("https://{VM_ID}.vms.internal:4231")
    );
}
