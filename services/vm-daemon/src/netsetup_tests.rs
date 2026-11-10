//! Unit tests of the transparent-egress route and rules, under [`FakeHost`].

use crate::fakedns::{POOL_LEN, POOL_NET};
use crate::host::{FakeHost, LimitedReply};
use crate::netsetup::{apply, POOL_CIDR, REDIRECT_PORT};
use crate::transparent::TRANSPARENT_ADDR;

const LO_UP: &str = "ip link set lo up";
const ROUTE: &str = "ip route replace local 198.18.0.0/15 dev lo src 127.0.0.1";
const SYSCTL: &str = "sysctl -w net.ipv4.conf.lo.accept_local=1";

/// A reply exiting with `status`.
fn exit(status: i32) -> LimitedReply {
    LimitedReply {
        status,
        ..LimitedReply::default()
    }
}

/// A host on which no rule is present yet: every `-C` check exits 1.
fn bare_host() -> FakeHost {
    let host = FakeHost::new();
    host.reply_limited("iptables -t nat -C", exit(1));
    host.reply_limited("ip6tables -C", exit(1));
    host
}

#[test]
fn the_pool_and_port_match_the_fake_dns_and_the_listener() {
    assert_eq!(
        POOL_CIDR,
        format!("{POOL_NET}/{}", 32 - POOL_LEN.trailing_zeros())
    );
    assert_eq!(REDIRECT_PORT, TRANSPARENT_ADDR.port().to_string());
}

#[tokio::test]
async fn a_bare_guest_gets_the_route_and_each_rule_checked_then_appended() {
    let host = bare_host();
    apply(&host).await.unwrap();
    let expected = [
        LO_UP,
        ROUTE,
        SYSCTL,
        "iptables -t nat -C OUTPUT -d 127.0.0.0/8 -j RETURN",
        "iptables -t nat -A OUTPUT -d 127.0.0.0/8 -j RETURN",
        "iptables -t nat -C OUTPUT -p tcp -d 198.18.0.0/15 -j REDIRECT --to-ports 3129",
        "iptables -t nat -A OUTPUT -p tcp -d 198.18.0.0/15 -j REDIRECT --to-ports 3129",
        "ip6tables -C OUTPUT ! -o lo -j REJECT",
        "ip6tables -A OUTPUT ! -o lo -j REJECT",
    ];
    assert_eq!(host.lines(), expected);
}

#[tokio::test]
async fn a_rerun_only_checks_the_rules_already_present() {
    let host = FakeHost::new();
    apply(&host).await.unwrap();
    let lines = host.lines();
    assert_eq!(lines[..3], [LO_UP, ROUTE, SYSCTL]);
    assert_eq!(lines.len(), 6, "{lines:?}");
    for line in &lines[3..] {
        assert!(line.contains(" -C "), "{line}");
    }
}

#[tokio::test]
async fn a_failing_command_is_an_error_naming_it_and_stops_the_setup() {
    let host = bare_host();
    host.reply_limited(
        "iptables -t nat -A OUTPUT -p tcp",
        LimitedReply {
            status: 3,
            stderr: b"Table does not exist\n".to_vec(),
            ..LimitedReply::default()
        },
    );
    let err = apply(&host).await.unwrap_err();
    assert_eq!(
        err.command,
        "iptables -t nat -A OUTPUT -p tcp -d 198.18.0.0/15 -j REDIRECT --to-ports 3129"
    );
    assert!(err.reason.contains("Table does not exist"), "{err}");
    assert!(err.to_string().contains(&err.command), "{err}");
    assert!(!host.lines().iter().any(|l| l.starts_with("ip6tables")));
}

#[tokio::test]
async fn a_failing_sysctl_is_an_error_naming_it_and_no_rule_is_applied() {
    let host = bare_host();
    host.reply_limited("sysctl", exit(1));
    let err = apply(&host).await.unwrap_err();
    assert_eq!(err.command, SYSCTL);
    assert_eq!(host.lines(), [LO_UP, ROUTE, SYSCTL]);
}

#[tokio::test]
async fn a_failing_ipv6_reject_append_is_skipped_and_every_ipv4_step_still_runs() {
    let host = bare_host();
    host.reply_limited("ip6tables -A", exit(1));
    apply(&host).await.unwrap();
    assert_eq!(
        host.lines(),
        [
            LO_UP,
            ROUTE,
            SYSCTL,
            "iptables -t nat -C OUTPUT -d 127.0.0.0/8 -j RETURN",
            "iptables -t nat -A OUTPUT -d 127.0.0.0/8 -j RETURN",
            "iptables -t nat -C OUTPUT -p tcp -d 198.18.0.0/15 -j REDIRECT --to-ports 3129",
            "iptables -t nat -A OUTPUT -p tcp -d 198.18.0.0/15 -j REDIRECT --to-ports 3129",
            "ip6tables -C OUTPUT ! -o lo -j REJECT",
            "ip6tables -A OUTPUT ! -o lo -j REJECT",
        ]
    );
}

#[tokio::test]
async fn a_hung_ipv6_reject_append_is_skipped_and_the_setup_succeeds() {
    let host = bare_host();
    host.reply_limited(
        "ip6tables -A",
        LimitedReply {
            hangs: true,
            ..LimitedReply::default()
        },
    );
    apply(&host).await.unwrap();
    let lines = host.lines();
    assert_eq!(lines.len(), 9, "{lines:?}");
    assert_eq!(lines[8], "ip6tables -A OUTPUT ! -o lo -j REJECT");
}

#[tokio::test]
async fn a_hung_command_is_an_error_naming_it() {
    let host = bare_host();
    host.reply_limited(
        ROUTE,
        LimitedReply {
            hangs: true,
            ..LimitedReply::default()
        },
    );
    let err = apply(&host).await.unwrap_err();
    assert_eq!(err.command, ROUTE);
    assert!(err.reason.contains("timed out"), "{err}");
    assert_eq!(host.lines(), [LO_UP, ROUTE]);
}
