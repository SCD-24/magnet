//! The identity line of the Egress Proxy relay, `services/egress-proxy/src/vm/preamble.rs` is its
//! reader: `MAGNET-AGENT <ulid>\r\n` for an agent's uid, `MAGNET-AGENT system\r\n` for root and
//! for `_apt` (apt runs as root in the install unit, and its download methods drop to `_apt`).
//! Any other connection has no line and is closed.
//!
//! The uid comes from the connecting socket's row in `/proc/net/tcp`. Each loopback connection
//! has two rows: only the client's names the connecting uid, the relay's own side always shows
//! the daemon's. A socket no process holds any more shows uid 0 and inode 0 whoever opened it, so
//! such a row counts as missing: otherwise connect, write and close would read as root.
//!
//! A `REDIRECT`ed connection keeps its pre-NAT tuple on the client's side: that row's local
//! address is the accepted socket's peer and its remote is the original destination. Only an
//! established (`01`) row counts there, so a socket in `TIME_WAIT` from an earlier connection
//! with the same pair (uid 0) cannot answer.

use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::Path;
use std::sync::Arc;
use std::{fs, io};

use async_trait::async_trait;

use crate::desktop::agent_id_of_user;
use crate::relay::{Head, TcpEnds};

/// The kernel's table of IPv4 TCP sockets in the daemon's network namespace.
const PROC_NET_TCP: &str = "/proc/net/tcp";
/// The guest's accounts; agent users are created here by `useradd`.
const PASSWD: &str = "/etc/passwd";
/// The user apt's download methods run as (`APT::Sandbox::User`, not overridden in the image).
const APT_USER: &str = "_apt";
const ROOT_UID: u32 = 0;
/// The line of root and apt.
const SYSTEM_LINE: &str = "MAGNET-AGENT system\r\n";
/// Inode of a row whose socket no process holds.
const NO_INODE: u64 = 0;
/// Whitespace-separated field of a `/proc/net/tcp` row: `local_address`.
const LOCAL_FIELD: usize = 1;
/// Whitespace-separated field of a `/proc/net/tcp` row: `rem_address`.
const REMOTE_FIELD: usize = 2;
/// Whitespace-separated field of a `/proc/net/tcp` row: `st`.
const STATE_FIELD: usize = 3;
/// `st` of an established connection.
const ESTABLISHED: u8 = 0x01;
/// Whitespace-separated field of a `/proc/net/tcp` row: `uid`.
const UID_FIELD: usize = 7;
/// Whitespace-separated field of a `/proc/net/tcp` row: `inode`.
const INODE_FIELD: usize = 9;
const HEX: u32 = 16;
/// Colon-separated field of a `passwd` line after the name: the uid is the second one on.
const PASSWD_UID_AFTER_NAME: usize = 1;

/// The tables a lookup reads; blocking calls, made off the runtime.
pub trait Tables: Send + Sync + 'static {
    /// The text of `/proc/net/tcp`.
    ///
    /// # Errors
    /// When it cannot be read.
    fn net_tcp(&self) -> io::Result<String>;

    /// The text of `/etc/passwd`.
    ///
    /// # Errors
    /// When it cannot be read.
    fn passwd(&self) -> io::Result<String>;
}

/// The guest's real tables.
pub struct ProcTables;

impl Tables for ProcTables {
    fn net_tcp(&self) -> io::Result<String> {
        read_text(Path::new(PROC_NET_TCP))
    }

    fn passwd(&self) -> io::Result<String> {
        read_text(Path::new(PASSWD))
    }
}

/// One stray non-UTF-8 byte in `passwd` must not close every connection.
fn read_text(path: &Path) -> io::Result<String> {
    Ok(String::from_utf8_lossy(&fs::read(path)?).into_owned())
}

/// The [`Head`] of the Egress Proxy relay: the connection's identity line.
pub struct EgressIdentity<T> {
    tables: Arc<T>,
}

impl<T: Tables> EgressIdentity<T> {
    /// An identity reading `tables`.
    #[must_use]
    pub fn new(tables: T) -> Self {
        Self {
            tables: Arc::new(tables),
        }
    }
}

impl<T: Tables> EgressIdentity<T> {
    /// The identity line of a `REDIRECT`ed connection, found from its peer and original
    /// destination ([`uid_of_client_orig`]); `None` for ends without an IPv4 peer and an
    /// original destination, or an unknown uid.
    pub async fn head_for(&self, ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        self.line_off_runtime(ends, lookup_orig).await
    }

    /// The bytes of `lookup` on `ends`, run where blocking reads are allowed.
    async fn line_off_runtime(
        &self,
        ends: Option<TcpEnds>,
        lookup: fn(&T, TcpEnds) -> Option<String>,
    ) -> Option<Vec<u8>> {
        let tables = Arc::clone(&self.tables);
        let looked_up = tokio::task::spawn_blocking(move || lookup(tables.as_ref(), ends?));
        let line = looked_up.await.ok()??;
        Some(line.into_bytes())
    }
}

#[async_trait]
impl<T: Tables> Head for EgressIdentity<T> {
    async fn head(&self, ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        self.line_off_runtime(ends, lookup).await
    }
}

/// The [`Head`] of a transparent egress relay: [`EgressIdentity::head_for`].
pub struct TransparentIdentity<T>(pub EgressIdentity<T>);

#[async_trait]
impl<T: Tables> Head for TransparentIdentity<T> {
    async fn head(&self, ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        self.0.head_for(ends).await
    }
}

/// The identity line of the connection with `ends`; `None` for anything but two IPv4 ends and a
/// known uid.
fn lookup(tables: &impl Tables, ends: TcpEnds) -> Option<String> {
    let (SocketAddr::V4(peer), SocketAddr::V4(local)) = (ends.peer, ends.local) else {
        return None;
    };
    line_of(tables, |table| uid_of_client(table, peer, local))
}

/// The identity line of the redirected connection with `ends`; `None` without an IPv4 peer and
/// an original destination, or for an unknown uid.
fn lookup_orig(tables: &impl Tables, ends: TcpEnds) -> Option<String> {
    let (SocketAddr::V4(client), Some(orig_dst)) = (ends.peer, ends.orig_dst) else {
        return None;
    };
    line_of(tables, |table| uid_of_client_orig(table, client, orig_dst))
}

/// The identity line of the uid `uid_in` finds in the TCP table.
fn line_of(tables: &impl Tables, uid_in: impl FnOnce(&str) -> Option<u32>) -> Option<String> {
    let table = tables
        .net_tcp()
        .inspect_err(|e| tracing::error!(error = %e, "cannot read the TCP table"))
        .ok()?;
    let uid = uid_in(&table)?;
    // Root needs no account lookup; without a passwd every other uid is unknown, so closed.
    let passwd = tables
        .passwd()
        .inspect_err(|e| tracing::error!(error = %e, "cannot read passwd"))
        .unwrap_or_default();
    let line = identity_line(uid, &passwd);
    if line.is_none() {
        tracing::warn!(uid, "egress relay connection from an unknown uid: closed");
    }
    line
}

/// The uid behind the live client socket `peer` connected to `local`, from the text of
/// `/proc/net/tcp`: the row with exactly those addresses that a process still holds.
#[must_use]
pub fn uid_of_client(table: &str, peer: SocketAddrV4, local: SocketAddrV4) -> Option<u32> {
    table
        .lines()
        .filter_map(Row::parse)
        .find(|r| r.local == peer && r.remote == local && r.inode != NO_INODE)
        .map(|r| r.uid)
}

/// The uid behind the live, established client socket `client` that a `REDIRECT` sent away
/// from `orig_dst`: the row whose local address is `client` and remote is `orig_dst`. The
/// accepted socket's row (remote `client`) is the daemon's own and never matches.
#[must_use]
pub fn uid_of_client_orig(
    table: &str,
    client: SocketAddrV4,
    orig_dst: SocketAddrV4,
) -> Option<u32> {
    table
        .lines()
        .filter_map(Row::parse)
        .find(|r| {
            r.local == client
                && r.remote == orig_dst
                && r.state == Some(ESTABLISHED)
                && r.inode != NO_INODE
        })
        .map(|r| r.uid)
}

/// The identity line of `uid`, given the text of `/etc/passwd`; `None` for a uid that is neither
/// root, nor `_apt`, nor an agent's.
#[must_use]
pub fn identity_line(uid: u32, passwd: &str) -> Option<String> {
    if uid == ROOT_UID {
        return Some(SYSTEM_LINE.to_string());
    }
    let user = user_of(uid, passwd)?;
    if user == APT_USER {
        return Some(SYSTEM_LINE.to_string());
    }
    agent_id_of_user(user).map(|id| format!("MAGNET-AGENT {id}\r\n"))
}

/// The name on the first `passwd` line with `uid`.
fn user_of(uid: u32, passwd: &str) -> Option<&str> {
    let uid = uid.to_string();
    passwd.lines().find_map(|line| {
        let mut fields = line.split(':');
        let name = fields.next()?;
        (fields.nth(PASSWD_UID_AFTER_NAME)? == uid).then_some(name)
    })
}

/// The fields of one `/proc/net/tcp` row that a lookup needs.
struct Row {
    local: SocketAddrV4,
    remote: SocketAddrV4,
    /// `None` when unreadable; only the redirected lookup needs it.
    state: Option<u8>,
    uid: u32,
    inode: u64,
}

impl Row {
    /// The row on `line`; `None` for the header and anything else that is not a row.
    fn parse(line: &str) -> Option<Self> {
        let fields: Vec<&str> = line.split_whitespace().collect();
        Some(Self {
            local: parse_addr(fields.get(LOCAL_FIELD)?)?,
            remote: parse_addr(fields.get(REMOTE_FIELD)?)?,
            state: (fields.get(STATE_FIELD)).and_then(|st| u8::from_str_radix(st, HEX).ok()),
            uid: fields.get(UID_FIELD)?.parse().ok()?,
            inode: fields.get(INODE_FIELD)?.parse().ok()?,
        })
    }
}

/// `0100007F:0C38`: the address is the network-order value printed as a native integer, the port
/// is in host order.
fn parse_addr(text: &str) -> Option<SocketAddrV4> {
    let (ip, port) = text.split_once(':')?;
    let ip = u32::from_str_radix(ip, HEX).ok()?;
    let port = u16::from_str_radix(port, HEX).ok()?;
    Some(SocketAddrV4::new(Ipv4Addr::from(ip.to_ne_bytes()), port))
}
