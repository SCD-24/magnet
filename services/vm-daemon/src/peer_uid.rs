use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::Path;
use std::sync::Arc;
use std::{fs, io};

use async_trait::async_trait;

use crate::desktop::agent_id_of_user;
use crate::relay::{Head, TcpEnds};

const PROC_NET_TCP: &str = "/proc/net/tcp";
const PASSWD: &str = "/etc/passwd";
const APT_USER: &str = "_apt";
const ROOT_UID: u32 = 0;
const SYSTEM_LINE: &str = "MAGNET-AGENT system\r\n";
const NO_INODE: u64 = 0;
const LOCAL_FIELD: usize = 1;
const REMOTE_FIELD: usize = 2;
const STATE_FIELD: usize = 3;
const ESTABLISHED: u8 = 0x01;
const UID_FIELD: usize = 7;
const INODE_FIELD: usize = 9;
const HEX: u32 = 16;
const PASSWD_UID_AFTER_NAME: usize = 1;

pub trait Tables: Send + Sync + 'static {
    fn net_tcp(&self) -> io::Result<String>;

    fn passwd(&self) -> io::Result<String>;
}

pub struct ProcTables;

impl Tables for ProcTables {
    fn net_tcp(&self) -> io::Result<String> {
        read_text(Path::new(PROC_NET_TCP))
    }

    fn passwd(&self) -> io::Result<String> {
        read_text(Path::new(PASSWD))
    }
}

fn read_text(path: &Path) -> io::Result<String> {
    Ok(String::from_utf8_lossy(&fs::read(path)?).into_owned())
}

pub struct EgressIdentity<T> {
    tables: Arc<T>,
}

impl<T: Tables> EgressIdentity<T> {
    #[must_use]
    pub fn new(tables: T) -> Self {
        Self {
            tables: Arc::new(tables),
        }
    }
}

impl<T: Tables> EgressIdentity<T> {
    pub async fn head_for(&self, ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        self.line_off_runtime(ends, lookup_orig).await
    }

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

pub struct TransparentIdentity<T>(pub EgressIdentity<T>);

#[async_trait]
impl<T: Tables> Head for TransparentIdentity<T> {
    async fn head(&self, ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        self.0.head_for(ends).await
    }
}

fn lookup(tables: &impl Tables, ends: TcpEnds) -> Option<String> {
    let (SocketAddr::V4(peer), SocketAddr::V4(local)) = (ends.peer, ends.local) else {
        return None;
    };
    line_of(tables, |table| uid_of_client(table, peer, local))
}

fn lookup_orig(tables: &impl Tables, ends: TcpEnds) -> Option<String> {
    let (SocketAddr::V4(client), Some(orig_dst)) = (ends.peer, ends.orig_dst) else {
        return None;
    };
    line_of(tables, |table| uid_of_client_orig(table, client, orig_dst))
}

fn line_of(tables: &impl Tables, uid_in: impl FnOnce(&str) -> Option<u32>) -> Option<String> {
    let table = tables
        .net_tcp()
        .inspect_err(|e| tracing::error!(error = %e, "cannot read the TCP table"))
        .ok()?;
    let uid = uid_in(&table)?;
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

#[must_use]
pub fn uid_of_client(table: &str, peer: SocketAddrV4, local: SocketAddrV4) -> Option<u32> {
    table
        .lines()
        .filter_map(Row::parse)
        .find(|r| r.local == peer && r.remote == local && r.inode != NO_INODE)
        .map(|r| r.uid)
}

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

fn user_of(uid: u32, passwd: &str) -> Option<&str> {
    let uid = uid.to_string();
    passwd.lines().find_map(|line| {
        let mut fields = line.split(':');
        let name = fields.next()?;
        (fields.nth(PASSWD_UID_AFTER_NAME)? == uid).then_some(name)
    })
}

struct Row {
    local: SocketAddrV4,
    remote: SocketAddrV4,
    state: Option<u8>,
    uid: u32,
    inode: u64,
}

impl Row {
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

fn parse_addr(text: &str) -> Option<SocketAddrV4> {
    let (ip, port) = text.split_once(':')?;
    let ip = u32::from_str_radix(ip, HEX).ok()?;
    let port = u16::from_str_radix(port, HEX).ok()?;
    Some(SocketAddrV4::new(Ipv4Addr::from(ip.to_ne_bytes()), port))
}
