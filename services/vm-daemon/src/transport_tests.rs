//! Unit tests of the transport and sync settings from the environment.

use std::collections::HashMap;
use std::io;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};

use tokio::net::TcpListener;

use crate::shared_disk::{DiskMode, DISK_CURSOR_PATH, DISK_FILES};
use crate::transparent_start::{
    parse_switch, start_transparent_egress, wanted, DNS_ADDR, TRANSPARENT_ENV,
};
use crate::transport::{
    start_egress_relay, SyncSettings, Transport, DEFAULT_SYNC_TLS_DOMAIN, EGRESS_PROXY_ADDR,
    EGRESS_PROXY_PORT, EGRESS_PROXY_URL, OBJECT_STORE_SOCKET,
};

/// A variable lookup over `vars`.
fn env(vars: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let map: HashMap<String, String> = vars
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect();
    move |k| map.get(k).cloned()
}

const IDS: [(&str, &str); 2] = [("VM_DAEMON_USER_ID", "u1"), ("VM_DAEMON_VM_ID", "vm1")];

#[test]
fn the_transport_defaults_to_tcp_and_refuses_unknown_values() {
    assert_eq!(Transport::parse(None), Ok(Transport::Tcp));
    assert_eq!(Transport::parse(Some("tcp")), Ok(Transport::Tcp));
    assert_eq!(Transport::parse(Some("vsock")), Ok(Transport::Vsock));
    for bad in ["", "VSOCK", "udp", " vsock"] {
        let err = Transport::parse(Some(bad)).unwrap_err();
        assert!(err.0.contains("VM_DAEMON_TRANSPORT"), "{bad:?}: {err}");
    }
}

#[test]
fn over_vsock_health_listens_on_loopback_only() {
    assert_eq!(
        Transport::Tcp.health_addr(4230),
        "0.0.0.0:4230".parse::<SocketAddr>().unwrap()
    );
    assert_eq!(
        Transport::Vsock.health_addr(4230),
        "127.0.0.1:4230".parse::<SocketAddr>().unwrap()
    );
}

#[test]
fn the_fixed_local_endpoints_are_pinned() {
    assert_eq!(EGRESS_PROXY_PORT, 3128);
    assert_eq!(
        EGRESS_PROXY_URL,
        format!("http://127.0.0.1:{EGRESS_PROXY_PORT}")
    );
    assert_eq!(EGRESS_PROXY_ADDR.to_string(), "127.0.0.1:3128");
    assert_eq!(OBJECT_STORE_SOCKET, "/run/vm-daemon/object-store.sock");
}

#[tokio::test]
async fn an_egress_relay_port_already_taken_is_an_error_naming_the_port() {
    let taken = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let addr = taken.local_addr().unwrap();
    let err = start_egress_relay(addr, std::future::pending())
        .await
        .unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::AddrInUse, "{err}");
    assert!(err.to_string().contains(&addr.to_string()), "{err}");
    drop(taken);
}

#[tokio::test]
async fn a_free_egress_relay_port_is_bound_until_shutdown() {
    let probe = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let addr = probe.local_addr().unwrap();
    drop(probe);
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    start_egress_relay(addr, async move {
        let _ = stopped.await;
    })
    .await
    .unwrap();
    let again = TcpListener::bind(addr).await;
    assert!(again.is_err(), "the relay does not hold {addr}");
    let _ = stop.send(());
}

#[test]
fn over_tcp_the_sync_needs_its_url_and_fetches_objects_directly() {
    assert!(SyncSettings::from_env(Transport::Tcp, env(&IDS))
        .unwrap()
        .is_none());
    let mut vars = IDS.to_vec();
    vars.push(("VM_DAEMON_SYNC_URL", "https://runtime:4241"));
    let s = SyncSettings::from_env(Transport::Tcp, env(&vars))
        .unwrap()
        .unwrap();
    assert_eq!(s.url.as_deref(), Some("https://runtime:4241"));
    assert_eq!(s.tls_domain, DEFAULT_SYNC_TLS_DOMAIN);
    assert_eq!(s.object_socket(), None);
    assert_eq!(
        (s.config.user_id.as_str(), s.config.vm_id.as_str()),
        ("u1", "vm1")
    );
}

#[test]
fn over_vsock_the_sync_is_on_without_a_url_and_objects_go_through_the_relay() {
    let mut vars = IDS.to_vec();
    vars.extend([
        ("VM_DAEMON_SYNC_URL", "https://ignored:1"),
        ("VM_DAEMON_SYNC_TLS_DOMAIN", "runtime.magnet"),
        ("VM_DAEMON_SYNC_CURSOR", "/tmp/cursor"),
        ("VM_DAEMON_SYNC_AGENT_ID", "a1"),
    ]);
    let s = SyncSettings::from_env(Transport::Vsock, env(&vars))
        .unwrap()
        .unwrap();
    assert_eq!(s.url, None);
    assert_eq!(s.tls_domain, "runtime.magnet");
    assert_eq!(s.config.cursor_path, Path::new("/tmp/cursor"));
    assert_eq!(s.config.default_agent.as_deref(), Some("a1"));
    assert_eq!(s.object_socket(), Some(PathBuf::from(OBJECT_STORE_SOCKET)));
}

#[test]
fn over_vsock_a_sync_without_any_id_is_off_but_over_tcp_it_is_refused() {
    assert!(SyncSettings::from_env(Transport::Vsock, env(&[]))
        .unwrap()
        .is_none());
    let err = SyncSettings::from_env(
        Transport::Tcp,
        env(&[("VM_DAEMON_SYNC_URL", "https://r:1")]),
    )
    .unwrap_err();
    assert!(err.0.contains("VM_DAEMON_USER_ID"), "{err}");
}

#[test]
fn a_sync_with_only_one_of_its_ids_is_refused() {
    let err = SyncSettings::from_env(Transport::Vsock, env(&[IDS[0]])).unwrap_err();
    assert!(err.0.contains("VM_DAEMON_VM_ID"), "{err}");
    let err = SyncSettings::from_env(
        Transport::Tcp,
        env(&[("VM_DAEMON_SYNC_URL", "https://r:1"), IDS[1]]),
    )
    .unwrap_err();
    assert!(err.0.contains("VM_DAEMON_USER_ID"), "{err}");
}

#[test]
fn the_sync_follows_the_shared_disk_and_never_starts_on_an_unverified_one() {
    let mut vars = IDS.to_vec();
    vars.push(("VM_DAEMON_SYNC_URL", "https://r:1"));
    let legacy = SyncSettings::from_env_on(Transport::Tcp, &DiskMode::Legacy, env(&vars));
    assert_eq!(legacy.unwrap().unwrap().config.root, Path::new("/shared"));
    let on_disk = SyncSettings::from_env_on(Transport::Tcp, &DiskMode::Mounted, env(&vars));
    let cfg = on_disk.unwrap().unwrap().config;
    assert_eq!(
        (cfg.root.as_path(), cfg.cursor_path.as_path()),
        (Path::new(DISK_FILES), Path::new(DISK_CURSOR_PATH))
    );
    vars.push(("VM_DAEMON_SYNC_CURSOR", "/tmp/cursor"));
    let overridden = SyncSettings::from_env_on(Transport::Tcp, &DiskMode::Mounted, env(&vars));
    let cfg = overridden.unwrap().unwrap().config;
    assert_eq!(cfg.cursor_path, Path::new("/tmp/cursor"));
    let unverified = DiskMode::Unavailable("no device".into());
    let err = SyncSettings::from_env_on(Transport::Tcp, &unverified, env(&vars)).unwrap_err();
    assert!(err.0.contains("no device"), "{err}");
}

#[test]
fn the_transparent_switch_accepts_only_its_four_values() {
    assert_eq!(parse_switch("1"), Some(true));
    assert_eq!(parse_switch("true"), Some(true));
    assert_eq!(parse_switch("0"), Some(false));
    assert_eq!(parse_switch("false"), Some(false));
    for bad in ["", "yes", "TRUE", " 1", "on"] {
        assert_eq!(parse_switch(bad), None, "{bad:?}");
    }
    assert_eq!(TRANSPARENT_ENV, "VM_DAEMON_TRANSPARENT");
    assert_eq!(DNS_ADDR.to_string(), "127.0.0.1:53");
}

#[test]
fn transparent_egress_starts_only_when_switched_on_over_vsock() {
    for (value, transport, on) in [
        (Some("1"), Transport::Vsock, true),
        (Some("true"), Transport::Vsock, true),
        (Some("1"), Transport::Tcp, false),
        (Some("0"), Transport::Vsock, false),
        (Some("false"), Transport::Vsock, false),
        (Some("garbage"), Transport::Vsock, false),
        (None, Transport::Vsock, false),
    ] {
        assert_eq!(wanted(value, transport), on, "{value:?} {transport:?}");
    }
}

/// A loopback port free for both UDP and TCP, as the DNS listener binds it for both. A port
/// probed for one protocol only can be held in the other, by this test or a parallel one.
fn free_udp_and_tcp_port() -> SocketAddr {
    loop {
        let tcp = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = tcp.local_addr().unwrap();
        if std::net::UdpSocket::bind(addr).is_ok() {
            return addr;
        }
    }
}

#[tokio::test]
async fn a_transparent_port_already_taken_leaves_the_dns_port_free() {
    let taken = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let addr = taken.local_addr().unwrap();
    let dns_addr = free_udp_and_tcp_port();
    let Err(err) = start_transparent_egress(dns_addr, addr, std::future::pending()).await else {
        panic!("bound a taken port");
    };
    assert_eq!(err.kind(), io::ErrorKind::AddrInUse, "{err}");
    assert!(err.to_string().contains(&addr.to_string()), "{err}");
    std::net::UdpSocket::bind(dns_addr).expect("the DNS UDP port is released");
    std::net::TcpListener::bind(dns_addr).expect("the DNS TCP port is released");
}
