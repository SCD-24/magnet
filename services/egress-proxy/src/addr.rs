//! Public-address filter: blocked ranges, hostname checks and the DNS resolver
//! that refuses to hand non-public addresses to the HTTP client.

use std::collections::HashSet;
use std::error::Error;
use std::fmt;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};

/// Boxed error type used by the resolver interface.
type BoxError = Box<dyn Error + Send + Sync>;

/// Raised by [`PublicResolver`] when a name resolves to a non-public address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrivateDestination;

impl fmt::Display for PrivateDestination {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("destination resolves to a non-public address")
    }
}

impl Error for PrivateDestination {}

/// True if `err` (or any error in its source chain) is [`PrivateDestination`].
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
    // ::/96 covers :: , ::1 and the deprecated IPv4-compatible form.
    if s[..6].iter().all(|&x| x == 0) {
        return true;
    }
    // 64:ff9b::/96 NAT64 embeds an IPv4 address.
    if s[0] == 0x64 && s[1] == 0xff9b && s[2..6].iter().all(|&x| x == 0) {
        return v4_blocked(embedded_v4(s[6], s[7]));
    }
    // 2002::/16 6to4 embeds an IPv4 address.
    if s[0] == 0x2002 {
        return v4_blocked(embedded_v4(s[1], s[2]));
    }
    (s[0] == 0x64 && s[1] == 0xff9b && s[2] == 1) // 64:ff9b:1::/48
        || (s[0] == 0x100 && s[1..4].iter().all(|&x| x == 0)) // 100::/64
        || s[0] == 0x5f00 // 5f00::/16 SRv6 SIDs
        || (s[0] == 0x2001 && (s[1] == 0 || s[1] == 2 || s[1] == 0xdb8)) // Teredo, benchmarking, docs
        || (s[0] == 0x2001 && matches!(s[1] & 0xfff0, 0x10 | 0x20)) // ORCHID
        || (s[0] == 0x3fff && s[1] < 0x1000) // 3fff::/20 documentation
        || s[0] & 0xfe00 == 0xfc00 // fc00::/7 unique local
        || s[0] & 0xffc0 == 0xfe80 // fe80::/10 link-local
        || s[0] & 0xffc0 == 0xfec0 // fec0::/10 site-local
        || s[0] & 0xff00 == 0xff00 // ff00::/8 multicast
}

/// True if `ip` is not a public unicast address.
#[must_use]
pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4_blocked(v4),
        IpAddr::V6(v6) => v6_blocked(v6),
    }
}

/// True for `localhost` and `*.localhost` (trailing dot and case ignored).
#[must_use]
pub fn is_local_name(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    h == "localhost" || h.ends_with(".localhost")
}

/// Parses a host as the HTTP client will see it: an IP literal (any
/// WHATWG spelling such as `0x7f000001`, already normalised by the URL
/// parser) or `None` for a domain name.
#[must_use]
pub fn literal_ip(host: &str) -> Option<IpAddr> {
    host.trim_start_matches('[')
        .trim_end_matches(']')
        .parse()
        .ok()
}

/// Which client may carry a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// Public destination: use the filtering client.
    Public,
    /// Explicitly allowlisted private destination: use the unfiltered client.
    Allowlisted,
}

/// Static pre-flight check of a destination URL (before any DNS lookup).
///
/// # Errors
/// Returns [`PrivateDestination`] for IP literals in blocked ranges and for
/// `localhost` names, unless the exact `host:port` is in `allowlist`.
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

/// Parses `host:port` entries (comma-separated, exact, case-insensitive).
///
/// # Errors
/// Fails on an entry without a numeric `:port`.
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

/// Name → addresses lookup; injectable so tests never use real DNS.
#[tonic::async_trait]
pub trait HostLookup: Send + Sync {
    /// Resolves `host` to its addresses.
    async fn lookup(&self, host: &str) -> io::Result<Vec<IpAddr>>;
}

/// Lookup backed by the operating system resolver.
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

/// Resolver that refuses names resolving to any non-public address.
///
/// The addresses it returns are the ones the client connects to, so there is
/// no second lookup an attacker could re-point (DNS rebinding).
#[derive(Clone)]
pub struct PublicResolver {
    inner: Arc<dyn HostLookup>,
}

impl PublicResolver {
    /// Wraps `inner`.
    #[must_use]
    pub fn new(inner: Arc<dyn HostLookup>) -> Self {
        Self { inner }
    }

    /// Resolves `host`; fails if the result is empty or any address is blocked.
    ///
    /// # Errors
    /// [`PrivateDestination`] (boxed) or the inner lookup error.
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

/// Resolver without filtering, for explicitly allowlisted destinations.
#[derive(Clone)]
pub struct OpenResolver {
    inner: Arc<dyn HostLookup>,
}

impl OpenResolver {
    /// Wraps `inner`.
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
