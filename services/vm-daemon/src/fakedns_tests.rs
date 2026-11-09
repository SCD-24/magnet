//! Unit tests of the fake DNS name map, and the query helpers the wire and server tests share.

use std::net::Ipv4Addr;
use std::time::Duration;

use crate::fakedns::{AllocError, FakeDns, Limits, MAP_TTL, MAX_ENTRIES, SERVFAIL};

pub(crate) const A: u16 = 1;
pub(crate) const AAAA: u16 = 28;
pub(crate) const MX: u16 = 15;
pub(crate) const TXT: u16 = 16;

/// A query as a stub resolver sends it: one question, RD set, no compression.
pub(crate) fn query(id: u16, name: &str, qtype: u16) -> Vec<u8> {
    let mut p = Vec::new();
    for field in [id, 0x0100, 1, 0, 0, 0] {
        p.extend_from_slice(&field.to_be_bytes());
    }
    for label in name.split('.').filter(|l| !l.is_empty()) {
        p.push(u8::try_from(label.len()).unwrap());
        p.extend_from_slice(label.as_bytes());
    }
    p.push(0);
    p.extend_from_slice(&qtype.to_be_bytes());
    p.extend_from_slice(&1u16.to_be_bytes());
    p
}

/// The fields of a reply a test checks.
#[derive(Debug)]
pub(crate) struct Reply {
    pub(crate) id: u16,
    pub(crate) flags: u16,
    pub(crate) rcode: u16,
    pub(crate) qdcount: u16,
    pub(crate) ancount: u16,
    /// TTL and address of the first answer, when there is one.
    pub(crate) a: Option<(u32, Ipv4Addr)>,
}

pub(crate) fn be16(p: &[u8], at: usize) -> u16 {
    u16::from_be_bytes([p[at], p[at + 1]])
}

/// Decodes a reply whose question (if any) is the one `q` asked.
pub(crate) fn decode(reply: &[u8], q: &[u8]) -> Reply {
    let (qdcount, ancount) = (be16(reply, 4), be16(reply, 6));
    let mut a = None;
    if ancount > 0 {
        let at = q.len();
        assert_eq!(&reply[12..at], &q[12..], "question not echoed");
        assert_eq!(&reply[at..at + 6], &[0xC0, 0x0C, 0, 1, 0, 1]);
        let ttl = u32::from_be_bytes(reply[at + 6..at + 10].try_into().unwrap());
        assert_eq!(be16(reply, at + 10), 4);
        let ip: [u8; 4] = reply[at + 12..at + 16].try_into().unwrap();
        a = Some((ttl, Ipv4Addr::from(ip)));
    }
    Reply {
        id: be16(reply, 0),
        flags: be16(reply, 2),
        rcode: be16(reply, 2) & 0xF,
        qdcount,
        ancount,
        a,
    }
}

/// The reply of `map` to a fresh query for `name`.
pub(crate) fn ask(map: &FakeDns, name: &str, qtype: u16) -> Reply {
    let q = query(7, name, qtype);
    decode(&crate::fakedns::answer(map, &q).expect("no reply"), &q)
}

fn small(max_entries: usize, pool: u32) -> FakeDns {
    FakeDns::new(Limits {
        ttl: MAP_TTL,
        max_entries,
        pool,
    })
}

#[tokio::test(start_paused = true)]
async fn case_differences_share_one_address() {
    let map = FakeDns::default();
    let ip = map.lookup_or_alloc("Foo.Example.Org").unwrap();
    assert_eq!(map.lookup_or_alloc("foo.example.org.").unwrap(), ip);
    assert_eq!(map.lookup_or_alloc("FOO.EXAMPLE.ORG").unwrap(), ip);
}

#[tokio::test(start_paused = true)]
async fn a_mapping_expires_after_its_ttl_and_a_lookup_extends_it() {
    let map = FakeDns::default();
    let a = map.lookup_or_alloc("a.example").unwrap();
    let b = map.lookup_or_alloc("b.example").unwrap();
    tokio::time::advance(Duration::from_secs(500)).await;
    assert_eq!(
        map.lookup_or_alloc("a.example").unwrap(),
        a,
        "refresh keeps the address"
    );
    tokio::time::advance(Duration::from_secs(200)).await;
    assert_eq!(map.name_of(a).as_deref(), Some("a.example"));
    assert_eq!(map.name_of(b), None, "b expired");
    tokio::time::advance(MAP_TTL).await;
    assert_eq!(map.name_of(a), None, "a expired");
}

#[tokio::test(start_paused = true)]
async fn the_least_recently_used_name_is_evicted() {
    let map = small(2, 1 << 17);
    let a = map.lookup_or_alloc("a.example").unwrap();
    let b = map.lookup_or_alloc("b.example").unwrap();
    map.lookup_or_alloc("a.example").unwrap();
    let c = map.lookup_or_alloc("c.example").unwrap();
    assert_eq!(map.name_of(b), None);
    assert_eq!(map.name_of(a).as_deref(), Some("a.example"));
    assert_eq!(map.name_of(c).as_deref(), Some("c.example"));
}

#[tokio::test(start_paused = true)]
async fn the_default_map_holds_sixty_thousand_names() {
    let map = FakeDns::default();
    let first = map.lookup_or_alloc("n0.example").unwrap();
    for i in 1..=MAX_ENTRIES {
        map.lookup_or_alloc(&format!("n{i}.example")).unwrap();
    }
    assert_eq!(map.name_of(first), None, "the oldest went at entry 60,001");
    let second = Ipv4Addr::from(u32::from(first) + 1);
    assert_eq!(map.name_of(second).as_deref(), Some("n1.example"));
}

#[tokio::test(start_paused = true)]
async fn an_evicted_address_is_not_reused_within_its_ttl() {
    // Pool of 4: offsets 1 and 2 are the only ones handed out.
    let map = small(1, 4);
    let a = map.lookup_or_alloc("a.example").unwrap();
    let b = map.lookup_or_alloc("b.example").unwrap();
    assert_ne!(a, b);
    assert_eq!(
        map.lookup_or_alloc("c.example"),
        Err(AllocError::PoolExhausted)
    );
    assert_eq!(ask(&map, "c.example", A).rcode, SERVFAIL);
    tokio::time::advance(MAP_TTL).await;
    let c = map.lookup_or_alloc("c.example").unwrap();
    assert_eq!(c, a, "wraps around once a's window is over");
    assert_eq!(map.name_of(c).as_deref(), Some("c.example"));
}

#[tokio::test(start_paused = true)]
async fn addresses_outside_the_pool_map_to_nothing() {
    let map = FakeDns::default();
    map.lookup_or_alloc("a.example").unwrap();
    for ip in [[198, 20, 0, 1], [127, 0, 0, 1], [198, 17, 255, 255]] {
        assert_eq!(map.name_of(Ipv4Addr::from(ip)), None);
    }
}

#[test]
fn the_module_has_no_way_to_resolve_or_forward() {
    let sources = [
        ("fakedns.rs", include_str!("fakedns.rs")),
        ("fakedns/wire.rs", include_str!("fakedns/wire.rs")),
        ("fakedns/server.rs", include_str!("fakedns/server.rs")),
    ];
    for banned in [
        "lookup_host",
        "to_socket_addrs",
        "ToSocketAddrs",
        "getaddrinfo",
        "::connect",
        ".connect(",
        "reqwest",
        "resolv.conf",
    ] {
        for (file, src) in sources {
            assert!(!src.contains(banned), "{file} mentions {banned}");
        }
    }
}
