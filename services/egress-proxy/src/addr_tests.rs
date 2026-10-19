//! Unit tests for the public-address filter and resolver (no real DNS).

use std::collections::{HashMap, HashSet};
use std::io;
use std::net::IpAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use crate::addr::{
    check_destination, is_blocked_ip, is_local_name, is_private_destination,
    parse_private_allowlist, HostLookup, PublicResolver, Route,
};

fn ip(s: &str) -> IpAddr {
    s.parse().unwrap()
}

fn url(s: &str) -> reqwest::Url {
    reqwest::Url::parse(s).unwrap()
}

#[test]
fn blocked_ipv4_ranges() {
    for s in [
        "0.0.0.0",
        "0.1.2.3",
        "10.0.0.1",
        "10.255.255.255",
        "100.64.0.1",
        "100.127.255.255",
        "127.0.0.1",
        "127.255.255.254",
        "169.254.169.254",
        "172.16.0.1",
        "172.31.255.255",
        "192.0.0.8",
        "192.0.2.1",
        "192.88.99.1",
        "192.168.1.1",
        "198.18.0.1",
        "198.19.255.255",
        "198.51.100.7",
        "203.0.113.9",
        "224.0.0.1",
        "239.255.255.255",
        "240.0.0.1",
        "255.255.255.255",
    ] {
        assert!(is_blocked_ip(ip(s)), "{s} must be blocked");
    }
}

#[test]
fn public_ipv4_is_allowed() {
    for s in [
        "1.1.1.1",
        "8.8.8.8",
        "9.255.255.255",
        "11.0.0.1",
        "100.63.255.255",
        "100.128.0.1",
        "172.15.255.255",
        "172.32.0.1",
        "169.253.1.1",
        "192.0.1.1",
        "192.169.0.1",
        "198.17.0.1",
        "198.20.0.1",
        "223.255.255.255",
    ] {
        assert!(!is_blocked_ip(ip(s)), "{s} must be allowed");
    }
}

#[test]
fn blocked_ipv6_ranges() {
    for s in [
        "::",
        "::1",
        "::7f00:1",
        "::ffff:127.0.0.1",
        "::ffff:10.0.0.1",
        "::ffff:169.254.169.254",
        "64:ff9b::7f00:1",
        "64:ff9b::a00:1",
        "64:ff9b:1::1",
        "100::1",
        "2001::1",
        "2001:db8::1",
        "2001:2::1",
        "2001:10::1",
        "2001:20::1",
        "2002:7f00:1::1",
        "2002:a9fe:a9fe::1",
        "3fff::1",
        "fc00::1",
        "fd12:3456::1",
        "fe80::1",
        "febf::1",
        "fec0::1",
        "ff02::1",
        "5f00::1",
    ] {
        assert!(is_blocked_ip(ip(s)), "{s} must be blocked");
    }
}

#[test]
fn public_ipv6_is_allowed() {
    for s in [
        "2606:4700:4700::1111",
        "2a00:1450:4001::200e",
        "::ffff:8.8.8.8",
        "64:ff9b::808:808",
        "2002:808:808::1",
        "2001:4860:4860::8888",
    ] {
        assert!(!is_blocked_ip(ip(s)), "{s} must be allowed");
    }
}

#[test]
fn localhost_names() {
    for h in [
        "localhost",
        "LOCALHOST",
        "localhost.",
        "a.localhost",
        "x.y.Localhost.",
    ] {
        assert!(is_local_name(h), "{h}");
    }
    for h in ["notlocalhost", "localhost.example.com", "example.com"] {
        assert!(!is_local_name(h), "{h}");
    }
}

#[test]
fn ip_literal_spellings_are_checked() {
    let none = HashSet::new();
    for u in [
        "http://127.0.0.1/",
        "http://0x7f000001/",
        "http://2130706433/",
        "http://127.1/",
        "http://0177.0.0.1/",
        "http://[::1]/",
        "http://[::ffff:127.0.0.1]/",
        "http://[::ffff:7f00:1]:8080/",
        "http://169.254.169.254/latest/meta-data",
        "http://localhost:3000/",
        "http://foo.localhost/",
        "http://localhost./",
    ] {
        assert!(check_destination(&url(u), &none).is_err(), "{u}");
    }
    for u in [
        "http://8.8.8.8/",
        "https://example.com/",
        "http://[2606:4700::1111]/",
    ] {
        assert_eq!(check_destination(&url(u), &none), Ok(Route::Public), "{u}");
    }
}

#[test]
fn allowlist_is_exact_host_and_port() {
    let allow = parse_private_allowlist("127.0.0.1:8080, Internal.Svc:443").unwrap();
    assert_eq!(
        check_destination(&url("http://127.0.0.1:8080/x"), &allow),
        Ok(Route::Allowlisted)
    );
    assert_eq!(
        check_destination(&url("https://internal.svc/x"), &allow),
        Ok(Route::Allowlisted)
    );
    assert!(check_destination(&url("http://127.0.0.1:8081/"), &allow).is_err());
    assert!(check_destination(&url("http://127.0.0.2:8080/"), &allow).is_err());
    assert!(check_destination(&url("http://0x7f000001:8080/"), &allow).is_ok());
}

#[test]
fn allowlist_parsing_rejects_entries_without_port() {
    assert!(parse_private_allowlist("").unwrap().is_empty());
    assert!(parse_private_allowlist("host").is_err());
    assert!(parse_private_allowlist("host:x").is_err());
    assert!(parse_private_allowlist(":80").is_err());
    assert!(parse_private_allowlist("[::1]:80").is_ok());
}

struct Fake {
    map: HashMap<String, Vec<IpAddr>>,
    calls: AtomicUsize,
}

#[tonic::async_trait]
impl HostLookup for Fake {
    async fn lookup(&self, host: &str) -> io::Result<Vec<IpAddr>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.map
            .get(host)
            .cloned()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "nxdomain"))
    }
}

fn resolver(entries: &[(&str, &[&str])]) -> (PublicResolver, Arc<Fake>) {
    let map = entries
        .iter()
        .map(|(h, ips)| ((*h).to_string(), ips.iter().map(|s| ip(s)).collect()))
        .collect();
    let fake = Arc::new(Fake {
        map,
        calls: AtomicUsize::new(0),
    });
    (PublicResolver::new(fake.clone()), fake)
}

#[tokio::test]
async fn resolver_passes_public_addresses() {
    let (r, _) = resolver(&[("ok.test", &["8.8.8.8", "2606:4700:4700::1111"])]);
    let ips = r.resolve_host("ok.test").await.unwrap();
    assert_eq!(ips.len(), 2);
}

#[tokio::test]
async fn resolver_refuses_private_and_mixed_answers() {
    let (r, _) = resolver(&[
        ("priv.test", &["10.1.2.3"]),
        ("mixed.test", &["8.8.8.8", "127.0.0.1"]),
        ("mapped.test", &["::ffff:192.168.0.1"]),
    ]);
    for h in ["priv.test", "mixed.test", "mapped.test"] {
        let err = r.resolve_host(h).await.unwrap_err();
        assert!(is_private_destination(err.as_ref()), "{h}");
    }
}

#[tokio::test]
async fn resolver_lookup_failures_are_not_private() {
    let (r, _) = resolver(&[("empty.test", &[])]);
    for h in ["missing.test", "empty.test"] {
        let err = r.resolve_host(h).await.unwrap_err();
        assert!(!is_private_destination(err.as_ref()), "{h}");
    }
}

#[tokio::test]
async fn every_resolution_is_rechecked() {
    // A name that flips from public to private between lookups is refused on
    // the lookup that returns the private answer: nothing is cached.
    struct Flip(AtomicUsize);
    #[tonic::async_trait]
    impl HostLookup for Flip {
        async fn lookup(&self, _: &str) -> io::Result<Vec<IpAddr>> {
            let first = self.0.fetch_add(1, Ordering::SeqCst) == 0;
            Ok(vec![ip(if first { "8.8.8.8" } else { "127.0.0.1" })])
        }
    }
    let r = PublicResolver::new(Arc::new(Flip(AtomicUsize::new(0))));
    assert!(r.resolve_host("flip.test").await.is_ok());
    let err = r.resolve_host("flip.test").await.unwrap_err();
    assert!(is_private_destination(err.as_ref()));
}
