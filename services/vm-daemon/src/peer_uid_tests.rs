//! Tests of the Egress Proxy relay's identity line: the kernel-table lookup, the uid mapping,
//! and the relay around them with in-memory connections. The rows below are from the Firecracker
//! guest kernel: client uid 20000 on port 0xBA40 connected to 127.0.0.1:3128.

use std::net::{SocketAddr, SocketAddrV4};
use std::os::unix::fs::MetadataExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc as std_mpsc, Arc, Mutex as StdMutex};
use std::time::Duration;
use std::{fs, io};

use async_trait::async_trait;
use tokio::io::{duplex, AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio::task::JoinSet;

use crate::peer_uid::{identity_line, uid_of_client, EgressIdentity, ProcTables, Tables};
use crate::relay::{serve_with_head, Accept, Accepted, RelayTarget, TcpEnds, HEAD_TIMEOUT};
use crate::vsock::{BoxIo, Dial};

/// Guard against a hang; every wait below ends on an event long before it.
const WAIT: Duration = Duration::from_secs(10);
const BUFFER: usize = 1024;
/// Tokio rounds a timer up to its next tick, so a deadline can lie just past its duration.
const TIMER_TICK: Duration = Duration::from_millis(1);

const HEADER: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode                                                     \n";
const LISTENING: &str = "   0: 0100007F:0C38 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 441 1 00000000f5f94be4 100 0 0 10 0                      \n";
const CLIENT_AGENT: &str = "   1: 0100007F:BA40 0100007F:0C38 01 00000000:00000000 00:00000000 00000000 20000        0 443 2 000000007fc1ad21 20 0 0 10 -1                     \n";
/// The relay's own side of the same connection: the daemon's uid, whoever connected.
const SERVER_SIDE: &str = "   2: 0100007F:0C38 0100007F:BA40 01 00000000:00000000 00:00000000 00000000     0        0 442 1 000000002f972fc5 20 0 0 10 -1                     \n";
/// The client's row once it closed: the kernel shows uid 0 and inode 0 for a socket no process
/// holds, whoever opened it.
const CLIENT_CLOSED: &str = "   1: 0100007F:BA40 0100007F:0C38 05 00000000:00000000 03:0000173E 00000000     0        0 0 3 000000004aa9901b                                      \n";
/// A root client's row.
const CLIENT_ROOT: &str = "   1: 0100007F:BA40 0100007F:0C38 01 00000000:00000000 00:00000000 00000000     0        0 443 2 000000007fc1ad21 20 0 0 10 -1                     \n";

const AGENT_LINE: &str = "MAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAV\r\n";
const SYSTEM_LINE: &str = "MAGNET-AGENT system\r\n";
const PASSWD: &str = "root:x:0:0:root:/root:/bin/bash\n\
_apt:x:42:65534::/nonexistent:/usr/sbin/nologin\n\
svc:x:101:101::/nonexistent:/usr/sbin/nologin\n\
agent-01arz3ndektsv4rrffq69g5fav:x:20000:20000::/home/agent:/usr/sbin/nologin\n\
agent-notaulid:x:20001:20001::/home/other:/usr/sbin/nologin\n";

fn v4(s: &str) -> SocketAddrV4 {
    s.parse().unwrap()
}

fn peer() -> SocketAddrV4 {
    v4("127.0.0.1:47680")
}

fn relay_end() -> SocketAddrV4 {
    v4("127.0.0.1:3128")
}

fn ends() -> TcpEnds {
    TcpEnds {
        peer: SocketAddr::V4(peer()),
        local: SocketAddr::V4(relay_end()),
        orig_dst: None,
    }
}

fn table(rows: &[&str]) -> String {
    format!("{HEADER}{}", rows.concat())
}

#[test]
fn the_uid_is_the_clients_row_never_the_relays_own_side() {
    let rows = table(&[LISTENING, SERVER_SIDE, CLIENT_AGENT]);
    assert_eq!(uid_of_client(&rows, peer(), relay_end()), Some(20000));
}

#[test]
fn only_a_live_row_with_the_full_address_and_port_counts() {
    let cases = [
        (
            "no such row",
            table(&[LISTENING, SERVER_SIDE]),
            peer(),
            relay_end(),
        ),
        ("only the header", table(&[]), peer(), relay_end()),
        ("empty file", String::new(), peer(), relay_end()),
        (
            "other peer port",
            table(&[CLIENT_AGENT]),
            v4("127.0.0.1:47681"),
            relay_end(),
        ),
        (
            "other peer address",
            table(&[CLIENT_AGENT]),
            v4("127.0.0.2:47680"),
            relay_end(),
        ),
        (
            "other relay port",
            table(&[CLIENT_AGENT]),
            peer(),
            v4("127.0.0.1:3129"),
        ),
        (
            "other relay address",
            table(&[CLIENT_AGENT]),
            peer(),
            v4("127.0.0.2:3128"),
        ),
        (
            "garbled row",
            format!("{HEADER}   1: nonsense\n"),
            peer(),
            relay_end(),
        ),
        // Connect, write and close at once must not read as root.
        (
            "closed client",
            table(&[CLIENT_CLOSED, SERVER_SIDE]),
            peer(),
            relay_end(),
        ),
    ];
    for (what, rows, peer, relay) in cases {
        assert_eq!(uid_of_client(&rows, peer, relay), None, "{what}");
    }
}

#[tokio::test]
async fn the_live_kernel_table_names_the_connecting_uid_until_the_client_closes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let SocketAddr::V4(relay) = listener.local_addr().unwrap() else {
        panic!("not IPv4");
    };
    let client = TcpStream::connect(relay).await.unwrap();
    let (_accepted, peer) = listener.accept().await.unwrap();
    let SocketAddr::V4(peer) = peer else {
        panic!("not IPv4");
    };
    let me = fs::metadata("/proc/self").unwrap().uid();
    let live = || uid_of_client(&ProcTables.net_tcp().unwrap(), peer, relay);
    assert_eq!(live(), Some(me));
    drop(client);
    assert_eq!(live(), None);
}

#[test]
fn a_uid_maps_to_its_line_and_any_other_uid_has_none() {
    for (uid, line) in [
        (0, Some(SYSTEM_LINE.to_string())),
        (42, Some(SYSTEM_LINE.to_string())),
        (20000, Some(AGENT_LINE.to_string())),
        (101, None),
        (20001, None),
        (65000, None),
    ] {
        assert_eq!(identity_line(uid, PASSWD), line, "uid {uid}");
    }
    let moved = "_apt:x:105:65534::/nonexistent:/usr/sbin/nologin\n";
    assert_eq!(identity_line(105, moved).as_deref(), Some(SYSTEM_LINE));
    assert_eq!(identity_line(0, "").as_deref(), Some(SYSTEM_LINE));
}

/// Scripted tables; `net_tcp` may stall its first read until released.
struct FakeTables {
    net_tcp: io::Result<String>,
    stall: StdMutex<Option<Stall>>,
    /// The stall ran out instead of being released: the lookup blocked the test's runtime.
    blocked_runtime: Arc<AtomicBool>,
}

struct Stall {
    entered: oneshot::Sender<()>,
    release: std_mpsc::Receiver<()>,
}

impl FakeTables {
    fn with(net_tcp: io::Result<String>) -> Self {
        Self {
            net_tcp,
            stall: StdMutex::new(None),
            blocked_runtime: Arc::default(),
        }
    }
}

impl Tables for FakeTables {
    fn net_tcp(&self) -> io::Result<String> {
        // Taken first: the lock must not be held through the stall, other lookups need it.
        let stall = self.stall.lock().unwrap().take();
        if let Some(stall) = stall {
            let _ = stall.entered.send(());
            if stall.release.recv_timeout(WAIT).is_err() {
                self.blocked_runtime.store(true, Ordering::SeqCst);
            }
        }
        match &self.net_tcp {
            Ok(rows) => Ok(rows.clone()),
            Err(e) => Err(io::Error::new(e.kind(), e.to_string())),
        }
    }

    fn passwd(&self) -> io::Result<String> {
        Ok(PASSWD.to_string())
    }
}

/// A listener fed with in-memory connections; quiet once they run out.
struct FeedListener(Mutex<mpsc::UnboundedReceiver<Accepted>>);

#[async_trait]
impl Accept for FeedListener {
    async fn accept(&self) -> io::Result<Accepted> {
        match self.0.lock().await.recv().await {
            Some(conn) => Ok(conn),
            None => std::future::pending().await,
        }
    }
}

/// A target whose connections come out on a channel.
#[derive(Debug)]
struct FeedDial(mpsc::UnboundedSender<DuplexStream>);

#[async_trait]
impl Dial for FeedDial {
    async fn dial(&self) -> io::Result<BoxIo> {
        let (near, far) = duplex(BUFFER);
        self.0.send(far).unwrap();
        Ok(Box::new(near))
    }
}

/// An egress relay on scripted tables, stopped when dropped.
struct Rig {
    conns: mpsc::UnboundedSender<Accepted>,
    upstreams: mpsc::UnboundedReceiver<DuplexStream>,
    _relay: JoinSet<()>,
}

impl Rig {
    fn start(tables: FakeTables, max: usize) -> Self {
        let (conns, accepted) = mpsc::unbounded_channel();
        let (dialled, upstreams) = mpsc::unbounded_channel();
        let target = RelayTarget {
            name: "test",
            dial: Arc::new(FeedDial(dialled)),
            head: Arc::new(EgressIdentity::new(tables)),
        };
        let listener = FeedListener(Mutex::new(accepted));
        let mut relay = JoinSet::new();
        relay.spawn(serve_with_head(
            target,
            listener,
            max,
            std::future::pending(),
        ));
        Self {
            conns,
            upstreams,
            _relay: relay,
        }
    }

    /// A new connection into the relay, as seen by the connecting process.
    fn connect(&self, ends: Option<TcpEnds>) -> DuplexStream {
        let (near, far) = duplex(BUFFER);
        let io = Box::new(far);
        self.conns.send(Accepted { io, ends }).ok().unwrap();
        near
    }

    /// The next upstream connection.
    async fn upstream(&mut self) -> DuplexStream {
        tokio::time::timeout(WAIT, self.upstreams.recv())
            .await
            .expect("nothing was dialled")
            .unwrap()
    }
}

async fn read_exactly(io: &mut DuplexStream, len: usize) -> Vec<u8> {
    let mut got = vec![0u8; len];
    tokio::time::timeout(WAIT, io.read_exact(&mut got))
        .await
        .expect("the bytes did not arrive")
        .unwrap();
    got
}

/// The relay closed `client` without sending anything, and nothing was dialled.
async fn closed_with_nothing_forwarded(what: &str, rig: &mut Rig, mut client: DuplexStream) {
    let mut buf = [0u8; 1];
    let n = tokio::time::timeout(WAIT, client.read(&mut buf))
        .await
        .unwrap_or_else(|_| panic!("{what}: the relay kept the connection open"))
        .unwrap();
    assert_eq!(n, 0, "{what}: the relay sent data instead of closing");
    assert!(
        rig.upstreams.try_recv().is_err(),
        "{what}: the target was dialled"
    );
}

#[tokio::test]
async fn an_agent_gets_its_line_first_and_cannot_forge_another() {
    let tables = FakeTables::with(Ok(table(&[SERVER_SIDE, CLIENT_AGENT])));
    let mut rig = Rig::start(tables, 4);
    let mut client = rig.connect(Some(ends()));
    let forged =
        "MAGNET-AGENT 7ZZZZZZZZZZZZZZZZZZZZZZZZZ\r\nMAGNET-AGENT system\r\nGET / HTTP/1.1\r\n\r\n";
    // Already buffered when the relay looks at the connection.
    client.write_all(forged.as_bytes()).await.unwrap();

    let mut upstream = rig.upstream().await;
    let expected = format!("{AGENT_LINE}{forged}");
    let got = read_exactly(&mut upstream, expected.len()).await;
    assert_eq!(String::from_utf8(got).unwrap(), expected);

    upstream.write_all(b"pong").await.unwrap();
    assert_eq!(read_exactly(&mut client, 4).await, b"pong");
}

#[tokio::test]
async fn root_gets_the_system_marker_never_an_agent_id() {
    let tables = FakeTables::with(Ok(table(&[CLIENT_ROOT])));
    let mut rig = Rig::start(tables, 4);
    let _client = rig.connect(Some(ends()));
    let mut upstream = rig.upstream().await;
    let got = read_exactly(&mut upstream, SYSTEM_LINE.len()).await;
    assert_eq!(got, SYSTEM_LINE.as_bytes());
}

#[tokio::test]
async fn no_identity_closes_the_connection_with_nothing_forwarded() {
    let unknown_uid = CLIENT_AGENT.replace("20000", "   101");
    let unreadable = || Err(io::Error::new(io::ErrorKind::PermissionDenied, "no"));
    let v6 = TcpEnds {
        peer: "[::1]:47680".parse().unwrap(),
        local: "[::1]:3128".parse().unwrap(),
        orig_dst: None,
    };
    let cases = [
        ("unknown uid", Ok(table(&[&unknown_uid])), Some(ends())),
        ("missing row", Ok(table(&[SERVER_SIDE])), Some(ends())),
        ("closed client", Ok(table(&[CLIENT_CLOSED])), Some(ends())),
        ("unreadable table", unreadable(), Some(ends())),
        ("no addresses", Ok(table(&[CLIENT_AGENT])), None),
        ("not IPv4", Ok(table(&[CLIENT_AGENT])), Some(v6)),
    ];
    for (what, rows, conn_ends) in cases {
        let mut rig = Rig::start(FakeTables::with(rows), 4);
        let mut client = rig.connect(conn_ends);
        client.write_all(b"GET / HTTP/1.1\r\n\r\n").await.unwrap();
        closed_with_nothing_forwarded(what, &mut rig, client).await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_stalled_lookup_neither_stalls_others_nor_keeps_its_slot() {
    let (entered_tx, entered) = oneshot::channel();
    let (release, release_rx) = std_mpsc::channel();
    let mut tables = FakeTables::with(Ok(table(&[CLIENT_AGENT])));
    tables.stall = StdMutex::new(Some(Stall {
        entered: entered_tx,
        release: release_rx,
    }));
    let blocked_runtime = Arc::clone(&tables.blocked_runtime);
    let mut rig = Rig::start(tables, 2);

    let stalled = rig.connect(Some(ends()));
    tokio::time::timeout(WAIT, entered)
        .await
        .expect("the lookup never read the table")
        .unwrap();
    let _second = rig.connect(Some(ends()));
    let mut upstream = rig.upstream().await;
    assert_eq!(
        read_exactly(&mut upstream, AGENT_LINE.len()).await,
        AGENT_LINE.as_bytes()
    );

    tokio::time::advance(HEAD_TIMEOUT + TIMER_TICK).await;
    closed_with_nothing_forwarded("stalled", &mut rig, stalled).await;

    // Both slots would be taken if the stalled lookup still held one.
    let _third = rig.connect(Some(ends()));
    let mut upstream = rig.upstream().await;
    assert_eq!(
        read_exactly(&mut upstream, AGENT_LINE.len()).await,
        AGENT_LINE.as_bytes()
    );

    release.send(()).unwrap();
    assert!(!blocked_runtime.load(Ordering::SeqCst));
}
