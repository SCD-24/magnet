//! Unit tests of the wire handling: query parsing, the replies built from it, and garbage input.

use std::net::Ipv4Addr;

use crate::fakedns::{
    answer, normalize_name, parse_query, AllocError, FakeDns, Limits, Query, Reject, FORMERR,
    NOERROR, NOTIMP, NXDOMAIN,
};
use crate::fakedns_tests::{ask, be16, decode, query, A, AAAA, MX, TXT};

#[test]
fn query_round_trips_through_the_parser() {
    let q = query(0xBEEF, "Api.Example.COM", AAAA);
    let parsed = parse_query(&q).unwrap();
    let want = Query {
        id: 0xBEEF,
        flags: 0x0100,
        name: Some("api.example.com".into()),
        qtype: AAAA,
        qclass: 1,
        question_end: q.len(),
    };
    assert_eq!(parsed, want);
}

#[tokio::test(start_paused = true)]
async fn a_query_gets_one_pool_address_with_a_short_ttl() {
    let map = FakeDns::default();
    let r = ask(&map, "Example.COM", A);
    assert_eq!((r.id, r.rcode, r.qdcount, r.ancount), (7, NOERROR, 1, 1));
    assert_eq!(r.flags & 0x8100, 0x8100, "QR set and RD echoed");
    let (ttl, ip) = r.a.unwrap();
    assert_eq!((ttl, ip), (60, Ipv4Addr::new(198, 18, 0, 1)));
    assert_eq!(map.name_of(ip).as_deref(), Some("example.com"));
    assert_eq!(ask(&map, "example.com.", A).a.unwrap().1, ip);
}

#[tokio::test(start_paused = true)]
async fn other_types_get_an_empty_noerror_and_allocate_nothing() {
    let map = FakeDns::default();
    for qtype in [AAAA, MX, TXT, 255] {
        let r = ask(&map, "example.com", qtype);
        assert_eq!(
            (r.rcode, r.qdcount, r.ancount),
            (NOERROR, 1, 0),
            "type {qtype}"
        );
    }
    assert_eq!(map.name_of(Ipv4Addr::new(198, 18, 0, 1)), None);
    assert_eq!(
        ask(&map, "other.example", A).a.unwrap().1,
        Ipv4Addr::new(198, 18, 0, 1)
    );
}

#[tokio::test(start_paused = true)]
async fn names_with_nothing_to_proxy_get_nxdomain() {
    let map = FakeDns::default();
    for name in ["localhost", "db.localhost", "intranet", "Sub.LocalHost."] {
        for qtype in [A, AAAA] {
            assert_eq!(
                ask(&map, name, qtype).rcode,
                NXDOMAIN,
                "{name} type {qtype}"
            );
        }
    }
    assert_eq!(
        map.lookup_or_alloc("x.localhost."),
        Err(AllocError::InvalidName)
    );
    assert_eq!(map.lookup_or_alloc("a..b"), Err(AllocError::InvalidName));
}

#[tokio::test(start_paused = true)]
async fn names_that_could_break_a_request_line_are_refused() {
    let map = FakeDns::default();
    for name in [
        "a b.com",
        "a:443.com",
        "a/b.com",
        "a\r\nx.com",
        "é.com",
        "a@b.com",
    ] {
        assert_eq!(
            map.lookup_or_alloc(name),
            Err(AllocError::InvalidName),
            "{name:?}"
        );
        assert_eq!(ask(&map, name, A).rcode, NXDOMAIN, "{name:?}");
    }
    // A dot inside one wire label is not a separator.
    let mut q = query(1, "ab.com", A);
    q[13] = b'.';
    assert_eq!(decode(&answer(&map, &q).unwrap(), &q).rcode, NXDOMAIN);
    assert_eq!(map.name_of(Ipv4Addr::new(198, 18, 0, 1)), None);
}

#[test]
fn label_and_name_length_limits() {
    let label63 = "a".repeat(63);
    assert!(normalize_name(&format!("{label63}.com")).is_some());
    assert!(normalize_name(&format!("{label63}a.com")).is_none());
    let name253 = format!("{}.{}.{}.{}", label63, label63, label63, "b".repeat(61));
    assert_eq!(name253.len(), 253);
    assert!(normalize_name(&name253).is_some());
    assert!(normalize_name(&format!("{name253}.")).is_some());
    assert!(normalize_name(&format!("c{name253}")).is_none());
    // On the wire a 64-byte label is not a label (the top bits mark a pointer or extension).
    let q = query(3, &format!("{label63}a.com"), A);
    assert!(matches!(
        parse_query(&q),
        Err(Reject::Error { rcode: FORMERR, .. })
    ));
}

#[tokio::test(start_paused = true)]
async fn malformed_packets_get_formerr_or_nothing() {
    let map = FakeDns::default();
    let good = query(9, "a.example", A);
    assert_eq!(answer(&map, &good[..11]), None, "short header");
    assert_eq!(answer(&map, &[]), None);
    let mut response = good.clone();
    response[2] |= 0x80;
    assert_eq!(answer(&map, &response), None, "a response is not answered");
    let rcode = |p: &[u8]| answer(&map, p).map(|r| (be16(&r, 0), be16(&r, 2) & 0xF, be16(&r, 4)));
    for cut in [12, 14, good.len() - 1] {
        assert_eq!(rcode(&good[..cut]), Some((9, FORMERR, 0)), "cut at {cut}");
    }
    let mut two = good.clone();
    two[5] = 2;
    assert_eq!(rcode(&two), Some((9, FORMERR, 0)));
    let mut pointer = good[..12].to_vec();
    pointer.extend_from_slice(&[0xC0, 0x0C, 0, 1, 0, 1]);
    assert_eq!(rcode(&pointer), Some((9, FORMERR, 0)));
    let mut notify = good.clone();
    notify[2] = 0x20;
    assert_eq!(rcode(&notify), Some((9, NOTIMP, 0)));
}

#[test]
fn garbage_never_panics() {
    let map = FakeDns::new(Limits::default());
    let mut seed = 0x2545_F491_4F6C_DD1Du64;
    for len in 0..600 {
        let packet: Vec<u8> = (0..len)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                seed.to_be_bytes()[0]
            })
            .collect();
        let _ = answer(&map, &packet);
    }
}
