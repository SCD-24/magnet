//! Tests of the identity of a `REDIRECT`ed connection. The rows are the ones the transparent
//! egress spike (`docs/spikes/transparent-egress.md`, A3) read on the host kernel: uid 1000
//! connected from `198.18.0.7:42658` to `198.18.0.7:443`, redirected to `127.0.0.1:3129`.

use std::io;
use std::net::{SocketAddr, SocketAddrV4};

use crate::peer_uid::{uid_of_client_orig, EgressIdentity, Tables, TransparentIdentity};
use crate::relay::{Head, TcpEnds};

const HEADER: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const LISTENING: &str = "   0: 0100007F:0C39 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5001 1 0000000000000000 100 0 0 10 0\n";
/// The daemon's accepted socket: its remote is the client, its uid the daemon's.
const ACCEPTED: &str = "   1: 0100007F:0C39 070012C6:A6A2 01 00000000:00000000 00:00000000 00000000     0        0 5003 1 0000000000000000 20 4 30 10 -1\n";
/// The client's socket keeps the pre-NAT tuple.
const CLIENT: &str = "   2: 070012C6:A6A2 070012C6:01BB 01 00000000:00000000 00:00000000 00000000  1000        0 5002 1 0000000000000000 20 4 30 10 -1\n";
/// An earlier connection with the same pair, in `TIME_WAIT`: no process holds it.
const TIME_WAIT: &str = "   3: 070012C6:A6A2 070012C6:01BB 06 00000000:00000000 03:00000F9F 00000000     0        0 0 3 0000000000000000\n";
/// The client's socket after the proxy closed its side (`CLOSE_WAIT`): still held, not live.
const CLOSE_WAIT: &str = "   2: 070012C6:A6A2 070012C6:01BB 08 00000000:00000000 00:00000000 00000000  1000        0 5002 1 0000000000000000 20 4 30 10 -1\n";

const PASSWD: &str = "root:x:0:0:root:/root:/bin/bash\n\
agent-01arz3ndektsv4rrffq69g5fav:x:1000:1000::/home/agent:/usr/sbin/nologin\n";
const AGENT_LINE: &[u8] = b"MAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAV\r\n";

fn v4(s: &str) -> SocketAddrV4 {
    s.parse().unwrap()
}

fn client() -> SocketAddrV4 {
    v4("198.18.0.7:42658")
}

fn orig_dst() -> SocketAddrV4 {
    v4("198.18.0.7:443")
}

fn table(rows: &[&str]) -> String {
    std::iter::once(HEADER)
        .chain(rows.iter().copied())
        .collect()
}

struct Fixed(String);

impl Tables for Fixed {
    fn net_tcp(&self) -> io::Result<String> {
        Ok(self.0.clone())
    }

    fn passwd(&self) -> io::Result<String> {
        Ok(PASSWD.to_string())
    }
}

fn ends(orig_dst: Option<SocketAddrV4>) -> TcpEnds {
    TcpEnds {
        peer: SocketAddr::V4(client()),
        local: SocketAddr::V4(v4("127.0.0.1:3129")),
        orig_dst,
    }
}

#[test]
fn the_client_row_answers_not_the_accepted_one() {
    let t = table(&[LISTENING, ACCEPTED, CLIENT]);
    assert_eq!(uid_of_client_orig(&t, client(), orig_dst()), Some(1000));
}

#[test]
fn a_time_wait_row_with_the_same_pair_is_skipped() {
    let t = table(&[LISTENING, TIME_WAIT, ACCEPTED, CLIENT]);
    assert_eq!(uid_of_client_orig(&t, client(), orig_dst()), Some(1000));
}

#[test]
fn only_an_established_row_counts() {
    let t = table(&[LISTENING, ACCEPTED, CLOSE_WAIT]);
    assert_eq!(uid_of_client_orig(&t, client(), orig_dst()), None);
}

#[test]
fn another_original_destination_does_not_match() {
    let t = table(&[LISTENING, ACCEPTED, CLIENT]);
    assert_eq!(uid_of_client_orig(&t, client(), v4("198.18.0.7:80")), None);
}

#[tokio::test]
async fn the_transparent_head_is_the_clients_line() {
    let identity = TransparentIdentity(EgressIdentity::new(Fixed(table(&[
        LISTENING, ACCEPTED, CLIENT,
    ]))));
    let line = identity.head(Some(ends(Some(orig_dst())))).await;
    assert_eq!(line.as_deref(), Some(AGENT_LINE));
}

#[tokio::test]
async fn ends_without_an_original_destination_have_no_transparent_head() {
    let identity = EgressIdentity::new(Fixed(table(&[LISTENING, ACCEPTED, CLIENT])));
    assert_eq!(identity.head_for(Some(ends(None))).await, None);
    assert_eq!(identity.head_for(None).await, None);
}
