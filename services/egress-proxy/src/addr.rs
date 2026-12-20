use std::collections::HashSet;
use std::error::Error;
use std::fmt;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};

type BoxError = Box<dyn Error + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrivateDestination;

impl fmt::Display for PrivateDestination {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("destination resolves to a non-public address")
    }
}

impl Error for PrivateDestination {}

#[must_use]
pub fn is_private_destination(err: &(dyn Error + 'static)) -> bool {
    let mut cur: Option<&(dyn Error + 'static)> = Some(err);
    while let Some(e) = cur {
        if e.is::<PrivateDestination>() {
            return true;
        }
        cur = e.source();
    }
    false
}

fn v4_blocked(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0
        || a == 10
        || (a == 100 && (64..=127).contains(&b))
        || a == 127
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224
}

fn embedded_v4(hi: u16, lo: u16) -> Ipv4Addr {
    let [a, b] = hi.to_be_bytes();
    let [c, d] = lo.to_be_bytes();
    Ipv4Addr::new(a, b, c, d)
}

fn v6_blocked(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return v4_blocked(v4);
    }
    let s = ip.segments();
    if s[..6].iter().all(|&x| x == 0) {
        return true;
    }
    if s[0] == 0x64 && s[1] == 0xff9b && s[2..6].iter().all(|&x| x == 0) {
        return v4_blocked(embedded_v4(s[6], s[7]));
    }
    if s[0] == 0x2002 {
        return v4_blocked(embedded_v4(s[1], s[2]));
    }
    (s[0] == 0x64 && s[1] == 0xff9b && s[2] == 1)
        || (s[0] == 0x100 && s[1..4].iter().all(|&x| x == 0))
        || s[0] == 0x5f00
        || (s[0] == 0x2001 && (s[1] == 0 || s[1] == 2 || s[1] == 0xdb8))
        || (s[0] == 0x2001 && matches!(s[1] & 0xfff0, 0x10 | 0x20))
        || (s[0] == 0x3fff && s[1] < 0x1000)
        || s[0] & 0xfe00 == 0xfc00
        || s[0] & 0xffc0 == 0xfe80
        || s[0] & 0xffc0 == 0xfec0
        || s[0] & 0xff00 == 0xff00
}

#[must_use]
pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4_blocked(v4),
        IpAddr::V6(v6) => v6_blocked(v6),
    }
}

#[must_use]
pub fn is_local_name(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    h == "localhost" || h.ends_with(".localhost")
}

#[must_use]
pub fn literal_ip(host: &str) -> Option<IpAddr> {
    host.trim_start_matches('[')
        .trim_end_matches(']')
        .parse()
        .ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Public,
    Allowlisted,
}

#[allow(clippy::implicit_hasher)]
pub fn check_destination(
    url: &reqwest::Url,
    allowlist: &HashSet<String>,
) -> Result<Route, PrivateDestination> {
    let host = url.host_str().ok_or(PrivateDestination)?;
    let port = url.port_or_known_default().ok_or(PrivateDestination)?;
    let key = format!("{}:{port}", host.to_ascii_lowercase());
    if allowlist.contains(&key) {
        return Ok(Route::Allowlisted);
    }
    match literal_ip(host) {
        Some(ip) if is_blocked_ip(ip) => Err(PrivateDestination),
        None if is_local_name(host) => Err(PrivateDestination),
        Some(_) | None => Ok(Route::Public),
    }
}

pub fn parse_private_allowlist(raw: &str) -> Result<HashSet<String>, String> {
    let mut out = HashSet::new();
    for entry in raw.split(',').map(str::trim).filter(|e| !e.is_empty()) {
        let valid = entry
            .rsplit_once(':')
            .is_some_and(|(h, p)| !h.is_empty() && p.parse::<u16>().is_ok());
        if !valid {
            return Err(format!("invalid private allowlist entry {entry:?}"));
        }
        out.insert(entry.to_ascii_lowercase());
    }
    Ok(out)
}

#[tonic::async_trait]
pub trait HostLookup: Send + Sync {
    async fn lookup(&self, host: &str) -> io::Result<Vec<IpAddr>>;
}

pub struct SystemLookup;

#[tonic::async_trait]
impl HostLookup for SystemLookup {
    async fn lookup(&self, host: &str) -> io::Result<Vec<IpAddr>> {
        let addrs = tokio::net::lookup_host((host, 0)).await?;
        Ok(addrs.map(|a| a.ip()).collect())
    }
}

fn to_addrs(ips: Vec<IpAddr>) -> Addrs {
    Box::new(ips.into_iter().map(|ip| SocketAddr::new(ip, 0)))
}

#[derive(Clone)]
pub struct PublicResolver {
    inner: Arc<dyn HostLookup>,
}

impl PublicResolver {
    #[must_use]
    pub fn new(inner: Arc<dyn HostLookup>) -> Self {
        Self { inner }
    }

    pub async fn resolve_host(&self, host: &str) -> Result<Vec<IpAddr>, BoxError> {
        let ips = self.inner.lookup(host).await?;
        if ips.is_empty() {
            return Err(Box::new(io::Error::new(
                io::ErrorKind::NotFound,
                "no addresses",
            )));
        }
        if ips.iter().any(|ip| is_blocked_ip(*ip)) {
            return Err(Box::new(PrivateDestination));
        }
        Ok(ips)
    }
}

impl Resolve for PublicResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let this = self.clone();
        Box::pin(async move {
            let ips = this.resolve_host(name.as_str()).await?;
            Ok(to_addrs(ips))
        })
    }
}

#[derive(Clone)]
pub struct OpenResolver {
    inner: Arc<dyn HostLookup>,
}

impl OpenResolver {
    #[must_use]
    pub fn new(inner: Arc<dyn HostLookup>) -> Self {
        Self { inner }
    }
}

impl Resolve for OpenResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let inner = self.inner.clone();
        Box::pin(async move {
            let ips = inner.lookup(name.as_str()).await?;
            Ok(to_addrs(ips))
        })
    }
}
