use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::policy::{check_connect_port, check_host, check_plain, HostList};
use super::preamble::{read_preamble, read_preamble_within, PreambleError, VmPreamble};
use super::target::{dial, dial_reason, resolve_target};
use super::*;
use crate::addr::{HostLookup, PublicResolver};
use crate::decision::{self, CallerKind, Decision, Verdict};

mod agent;

struct Stub {
    map: HashMap<String, Vec<IpAddr>>,
    calls: AtomicUsize,
}

#[tonic::async_trait]
impl HostLookup for Stub {
    async fn lookup(&self, host: &str) -> io::Result<Vec<IpAddr>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.map
            .get(host)
            .cloned()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "nxdomain"))
    }
}

fn resolver(entries: &[(&str, &[&str])]) -> (PublicResolver, Arc<Stub>) {
    let map = entries
        .iter()
        .map(|(n, ips)| {
            (
                (*n).to_owned(),
                ips.iter().map(|i| i.parse().unwrap()).collect(),
            )
        })
        .collect();
    let stub = Arc::new(Stub {
        map,
        calls: AtomicUsize::new(0),
    });
    (PublicResolver::new(stub.clone()), stub)
}

fn list(s: &str) -> HostList {
    HostList::parse(s).unwrap()
}

#[tokio::test]
async fn blocked_literals_refused() {
    let (r, stub) = resolver(&[]);
    for host in [
        "127.0.0.1",
        "10.1.2.3",
        "::1",
        "[fd00::1]",
        "::ffff:10.0.0.1",
    ] {
        let err = resolve_target(host, 443, &r).await.unwrap_err();
        assert_eq!(err, decision::DESTINATION_PRIVATE, "{host}");
    }
    assert_eq!(stub.calls.load(Ordering::SeqCst), 0);
    let ok = resolve_target("8.8.8.8", 443, &r).await.unwrap();
    assert_eq!(ok, vec!["8.8.8.8:443".parse::<SocketAddr>().unwrap()]);
}

#[tokio::test]
async fn name_with_any_private_address_refused() {
    let (r, _) = resolver(&[("mixed.test", &["8.8.8.8", "192.168.0.5"])]);
    let err = resolve_target("mixed.test", 443, &r).await.unwrap_err();
    assert_eq!(err, decision::DESTINATION_PRIVATE);
}

#[tokio::test]
async fn localhost_refused_without_lookup() {
    let (r, stub) = resolver(&[("localhost", &["8.8.8.8"])]);
    for host in ["localhost", "App.LOCALHOST."] {
        let err = resolve_target(host, 80, &r).await.unwrap_err();
        assert_eq!(err, decision::DESTINATION_PRIVATE);
    }
    assert_eq!(stub.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn name_resolved_once_and_returns_exact_addrs() {
    let (r, stub) = resolver(&[("ok.test", &["8.8.8.8", "2606:4700::1111"])]);
    let addrs = resolve_target("ok.test", 443, &r).await.unwrap();
    assert_eq!(stub.calls.load(Ordering::SeqCst), 1);
    let want: Vec<SocketAddr> = vec![
        "8.8.8.8:443".parse().unwrap(),
        "[2606:4700::1111]:443".parse().unwrap(),
    ];
    assert_eq!(addrs, want);
}

#[tokio::test]
async fn unknown_name_is_unreachable() {
    let (r, _) = resolver(&[]);
    let err = resolve_target("nx.test", 443, &r).await.unwrap_err();
    assert_eq!(err, decision::UPSTREAM_UNREACHABLE);
}

#[tokio::test]
async fn dial_uses_only_given_addrs_in_order() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let good = listener.local_addr().unwrap();
    let dead = TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap()
        .local_addr()
        .unwrap();
    let accept = tokio::spawn(async move { listener.accept().await.unwrap().1 });
    let stream = dial(&[dead, good], Duration::from_secs(5)).await.unwrap();
    assert_eq!(stream.peer_addr().unwrap(), good);
    assert_eq!(accept.await.unwrap(), stream.local_addr().unwrap());
}

#[tokio::test]
async fn dial_failures_map_to_reasons() {
    let dead = TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap()
        .local_addr()
        .unwrap();
    let err = dial(&[dead], Duration::from_secs(5)).await.unwrap_err();
    assert_eq!(dial_reason(&err), decision::UPSTREAM_UNREACHABLE);
    let err = dial(&[], Duration::from_secs(5)).await.unwrap_err();
    assert_eq!(dial_reason(&err), decision::UPSTREAM_UNREACHABLE);
    let timed_out = io::Error::from(io::ErrorKind::TimedOut);
    assert_eq!(dial_reason(&timed_out), decision::UPSTREAM_TIMEOUT);
}

#[tokio::test]
async fn preamble_valid_does_not_over_read() {
    let (mut c, mut s) = tokio::io::duplex(256);
    c.write_all(b"MAGNET-VM 1 01HZX9\r\nGET / HTTP/1.1\r\n")
        .await
        .unwrap();
    let got = read_preamble(&mut s).await.unwrap();
    assert_eq!((got.vm_id.as_str(), got.user_id), ("01HZX9", None));
    let mut rest = [0u8; 5];
    s.read_exact(&mut rest).await.unwrap();
    assert_eq!(&rest, b"GET /");
}

#[tokio::test]
async fn preamble_v2_names_the_user_and_does_not_over_read() {
    let (mut c, mut s) = tokio::io::duplex(256);
    c.write_all(b"MAGNET-VM 2 01HZX9 01ARZ3user\r\nGET /")
        .await
        .unwrap();
    let got = read_preamble(&mut s).await.unwrap();
    assert_eq!(got.vm_id, "01HZX9");
    assert_eq!(got.user_id.as_deref(), Some("01ARZ3user"));
    let mut rest = [0u8; 5];
    s.read_exact(&mut rest).await.unwrap();
    assert_eq!(&rest, b"GET /");
}

async fn preamble_of(bytes: &[u8]) -> Result<VmPreamble, PreambleError> {
    let (mut c, mut s) = tokio::io::duplex(256);
    c.write_all(bytes).await.unwrap();
    drop(c);
    read_preamble(&mut s).await
}

#[tokio::test]
async fn preamble_rejects_bad_input() {
    let long = format!("MAGNET-VM 1 {}\r\n", "A".repeat(70));
    let long_v2 = format!("MAGNET-VM 2 ABC {}\r\n", "a".repeat(70));
    let cases: [&[u8]; 13] = [
        b"MAGNET-VM 2 ABC\r\n",
        b"MAGNET-VM 2 ABC \r\n",
        b"MAGNET-VM 2  u1\r\n",
        b"MAGNET-VM 2 abc u1\r\n",
        b"MAGNET-VM 2 ABC u/1\r\n",
        b"MAGNET-VM 2 ABC u1 x\r\n",
        b"MAGNET-VM 1 ABC u1\r\n",
        long_v2.as_bytes(),
        b"HELLO ABC\r\n",
        b"MAGNET-VM 1 abc\r\n",
        b"MAGNET-VM 1 ILOU\r\n",
        b"MAGNET-VM 1 \r\n",
        long.as_bytes(),
    ];
    for case in cases {
        let err = preamble_of(case).await.unwrap_err();
        assert_eq!(err.reason(), decision::VM_PREAMBLE_INVALID);
    }
    assert_eq!(
        preamble_of(long.as_bytes()).await,
        Err(PreambleError::Malformed)
    );
}

// A zero deadline elapses on first poll: deterministic, no real wait (tokio
// `test-util` paused time is not enabled for this crate).
#[tokio::test]
async fn preamble_times_out() {
    let (_c, mut s) = tokio::io::duplex(64);
    assert_eq!(
        read_preamble_within(&mut s, Duration::ZERO).await,
        Err(PreambleError::Timeout)
    );
}

#[test]
fn policy_grammar_errors() {
    for bad in [
        "a..b", "a/b", "host:80", "a b", "*.", "a.*.b", "ok.com,", ",x.com", "*a.com", ".",
    ] {
        assert!(HostList::parse(bad).is_err(), "{bad:?}");
    }
    assert!(HostList::parse("  ").unwrap().is_empty());
}

#[test]
fn policy_matching_rules() {
    let deny = list("Bad.Example.com., *.evil.org");
    let allow = list("good.com, *.cdn.net");
    assert_eq!(
        check_host(&deny, &allow, "bad.example.com"),
        Err(decision::DESTINATION_DENIED)
    );
    assert_eq!(
        check_host(&deny, &allow, "x.EVIL.org."),
        Err(decision::DESTINATION_DENIED)
    );
    assert!(
        check_host(&deny, &allow, "evil.org").is_err(),
        "bare not on allowlist"
    );
    assert_eq!(
        check_host(&deny, &allow, "other.com"),
        Err(decision::DESTINATION_NOT_ALLOWED)
    );
    assert!(check_host(&deny, &allow, "GOOD.com.").is_ok());
    assert!(check_host(&deny, &allow, "a.cdn.net").is_ok());
    assert!(
        check_host(&deny, &allow, "cdn.net").is_err(),
        "wildcard excludes bare"
    );
    assert!(check_host(&deny, &HostList::default(), "anything.com").is_ok());
}

#[test]
fn deny_wins_over_allow() {
    let both = list("x.com");
    assert_eq!(
        check_host(&both, &both, "x.com"),
        Err(decision::DESTINATION_DENIED)
    );
}

#[test]
fn plain_and_connect_rules() {
    assert!(check_plain("GET", "http", 80).is_ok());
    assert!(check_plain("HEAD", "https", 443).is_ok());
    assert_eq!(
        check_plain("POST", "http", 80),
        Err(decision::METHOD_NOT_ALLOWED)
    );
    assert_eq!(
        check_plain("GET", "http", 443),
        Err(decision::PORT_NOT_ALLOWED)
    );
    assert_eq!(
        check_plain("GET", "https", 80),
        Err(decision::PORT_NOT_ALLOWED)
    );
    assert!(check_connect_port(443).is_ok());
    assert_eq!(check_connect_port(80), Err(decision::PORT_NOT_ALLOWED));
}

#[test]
fn config_defaults_and_errors() {
    let cfg = VmConfig::from_vars(|_| None).unwrap();
    assert_eq!(cfg.port, None);
    assert_eq!(cfg.max_tunnels, DEFAULT_MAX_TUNNELS);
    assert_eq!(
        cfg.tunnel_idle,
        Duration::from_millis(DEFAULT_TUNNEL_IDLE_MS)
    );
    assert_eq!(
        cfg.connect_timeout,
        Duration::from_millis(DEFAULT_CONNECT_TIMEOUT_MS)
    );
    let vars = |k: &str| match k {
        VM_PORT_ENV => Some("3128".to_owned()),
        VM_DENYLIST_ENV => Some("*.bad.com".to_owned()),
        _ => None,
    };
    let cfg = VmConfig::from_vars(vars).unwrap();
    assert_eq!(cfg.port, Some(3128));
    assert_eq!(
        cfg.check_host("a.bad.com"),
        Err(decision::DESTINATION_DENIED)
    );
    let bad = |k: &str| (k == VM_ALLOWLIST_ENV).then(|| "a/b".to_owned());
    assert!(VmConfig::from_vars(bad).is_err());
    let zero = |k: &str| (k == VM_MAX_TUNNELS_ENV).then(|| "0".to_owned());
    assert!(VmConfig::from_vars(zero).is_err());
}

#[test]
fn vm_max_response_bytes_is_optional_and_positive() {
    assert_eq!(
        VmConfig::from_vars(|_| None).unwrap().max_response_bytes,
        None
    );
    let set = |k: &str| (k == VM_MAX_RESPONSE_ENV).then(|| "1048576".to_owned());
    let cfg = VmConfig::from_vars(set).unwrap();
    assert_eq!(cfg.max_response_bytes, Some(1_048_576));
    for bad in ["0", "-1", "abc", ""] {
        let get = |k: &str| (k == VM_MAX_RESPONSE_ENV).then(|| bad.to_owned());
        assert!(VmConfig::from_vars(get).is_err(), "{bad:?}");
    }
}

#[test]
fn decision_has_no_path_or_secret_fields() {
    let d = Decision {
        decision: Verdict::Refuse,
        reason: decision::DESTINATION_DENIED.0,
        method: "CONNECT".into(),
        host: "h.test".into(),
        port: 443,
        status: 403,
        caller: CallerKind::Vm,
        vm_id: Some("ABC".into()),
        cred: Some("user.gh".into()),
    };
    let dbg = format!("{d:?}");
    for field in [
        "decision", "reason", "method", "host", "port", "status", "caller", "vm_id", "cred",
    ] {
        assert!(dbg.contains(&format!("{field}:")), "{field}");
    }
    for banned in ["path", "query", "header", "token", "uri"] {
        assert!(!dbg.contains(&format!("{banned}:")), "{banned}");
    }
    decision::emit(&d);
    decision::emit_tunnel_closed("h.test", 443, 1, 2, 3, "idle");
}
