//! Picks the secret for one intercepted request from the host's routes.
//!
//! Mirrors `selectRoute` in `packages/api-contract/src/secret-routing.ts`; the contract is
//! `packages/api-contract/src/secret-routing.vectors.json`. Pure: no I/O, no logging.

/// Hosts whose paths are case-insensitive: prefix and path are lower-cased for them.
pub const FOLDED_HOSTS: [&str; 3] = ["github.com", "api.github.com", "uploads.github.com"];

const SEPARATOR: char = '/';
const PERCENT: u8 = b'%';
const HEX_RADIX: u32 = 16;
const DOT_SEGMENTS: [&str; 2] = [".", ".."];
/// The path ends at the first of these; the caller should already have cut the query.
const PATH_END: [char; 2] = ['?', '#'];

/// One secret routed on a host. An empty `agents` means no agent may use it (#45 W8).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    /// Secret handle.
    pub handle: String,
    /// Canonical path prefixes: leading `/`, no trailing `/`, valid segments.
    pub prefixes: Vec<String>,
    /// Agents this secret is attached to; empty means no agent: the route is never selected.
    pub agents: Vec<String>,
    /// Also the default for this host although it has prefixes.
    pub unscoped_default: bool,
    /// Keep an `Authorization` header the client already sent.
    pub respect_existing_auth: bool,
    /// "Ask me each time" (#45, infosec G1): the secret is injected only while an open secret window
    /// of the calling agent names it, whatever the VM allows otherwise and whether or not the route
    /// is attached to the agent.
    pub ask_each_time: bool,
}

impl Route {
    fn lists(&self, agent: &str) -> bool {
        self.agents.iter().any(|a| a == agent)
    }

    fn is_default(&self) -> bool {
        self.prefixes.is_empty() || self.unscoped_default
    }
}

/// Which rule picked the route. No selection is `None` from [`select`] (log label `none`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    /// Longest whole-segment prefix match.
    Prefix,
    /// The default of a route attached to the calling agent.
    AgentDefault,
}

impl Tier {
    /// The log label.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Prefix => "prefix",
            Self::AgentDefault => "agent_default",
        }
    }
}

/// The chosen route and the rule that chose it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Selection<'a> {
    /// The route whose secret is injected.
    pub route: &'a Route,
    /// The rule that picked it.
    pub tier: Tier,
}

/// Picks the route for one request, or `None` when no route applies.
///
/// Only routes attached to `agent` are eligible; with `system` or no agent none is, and a route
/// with no agents never is (#45 W8). A route that is `ask_each_time` is never eligible here: it
/// needs an open window ([`select_open`]). Among eligible routes the longest whole-segment prefix
/// match wins (the first listed on a tie); otherwise the first default route. `path` is the path
/// as sent; anything from `?` or `#` is ignored.
#[must_use]
pub fn select<'a>(
    routes: &'a [Route],
    agent: Option<&str>,
    system: bool,
    host: &str,
    path: &str,
) -> Option<Selection<'a>> {
    select_with(routes, host, path, |r| usable_plain(r, agent, system))
}

/// [`select`] with open secret windows: a route is also eligible when [`window_grants`] it.
/// `attached` says whether routes attached only to `agent` may be used without a window
/// (`routing::attached_now`); a window grants a route attached to `agent` even when it is false.
/// A route that is `ask_each_time` is eligible only when a window grants it: `attached` changes
/// nothing for it (G1).
#[must_use]
pub fn select_open<'a>(
    routes: &'a [Route],
    agent: Option<&str>,
    system: bool,
    attached: bool,
    host: &str,
    path: &str,
    open: &[String],
) -> Option<Selection<'a>> {
    let plain = agent.filter(|_| attached);
    select_with(routes, host, path, |r| {
        usable_plain(r, plain, system) || window_grants(r, agent, system, open)
    })
}

/// Whether an open window lets `agent` use `route`: never for `system` or no agent, and only when
/// the route's handle is among the `open` handles. The route needs `agent` on its own list (the
/// Guard's list never widens it); a route with no agents is granted to nobody.
#[must_use]
pub(crate) fn window_grants(
    route: &Route,
    agent: Option<&str>,
    system: bool,
    open: &[String],
) -> bool {
    let Some(agent) = agent.filter(|_| !system) else {
        return false;
    };
    route.lists(agent) && open.contains(&route.handle)
}

/// Whether the Guard must be asked about windows for `agent`: a route lists the agent and is
/// `ask_each_time`, or attached secrets are withheld (`attached` false).
#[must_use]
pub(crate) fn needs_windows(routes: &[Route], agent: &str, attached: bool) -> bool {
    routes
        .iter()
        .any(|r| r.lists(agent) && (r.ask_each_time || !attached))
}

/// The selection among the routes `pred` keeps; see [`select`].
fn select_with<'a>(
    routes: &'a [Route],
    host: &str,
    path: &str,
    pred: impl Fn(&Route) -> bool,
) -> Option<Selection<'a>> {
    let eligible: Vec<&Route> = routes.iter().filter(|r| pred(r)).collect();
    let fold = is_folded_host(host);
    path_segments(path, fold)
        .and_then(|segments| select_by_prefix(&eligible, &segments, fold))
        .or_else(|| select_default(&eligible))
}

/// [`eligible`] for a route that needs no window: an `ask_each_time` route never is (G1).
#[must_use]
pub(crate) fn usable_plain(route: &Route, agent: Option<&str>, system: bool) -> bool {
    !route.ask_each_time && eligible(route, agent, system)
}

/// The agent gate of [`select`]: a route attached to `agent` when the caller is not `system`. A
/// route with no agents is eligible for nobody.
#[must_use]
pub(crate) fn eligible(route: &Route, agent: Option<&str>, system: bool) -> bool {
    let caller = if system { None } else { agent };
    caller.is_some_and(|a| route.lists(a))
}

/// Whether `path` lies under one of the route's prefixes on whole segments, with the same case
/// folding, percent-decoding and dot-segment refusal as [`select`]; a route without prefixes covers
/// the whole host. A path with a `.`/`..` segment or a bad escape is under no prefix. The route's
/// `unscoped_default` flag is not consulted: it only decides which route the VM path picks for a
/// path outside every prefix, and a token never asks for that.
#[must_use]
pub(crate) fn path_within_prefixes(route: &Route, host: &str, path: &str) -> bool {
    if route.prefixes.is_empty() {
        return true;
    }
    let fold = is_folded_host(host);
    path_segments(path, fold)
        .is_some_and(|segments| longest_match(route, &segments, fold).is_some())
}

fn is_folded_host(host: &str) -> bool {
    FOLDED_HOSTS.iter().any(|h| h.eq_ignore_ascii_case(host))
}

/// Lower-cases ASCII letters only, matching the TS reference; non-ASCII is left as is.
fn fold_case(s: &str, fold: bool) -> String {
    if fold {
        s.to_ascii_lowercase()
    } else {
        s.to_owned()
    }
}

/// Decoded, folded path segments; `None` when a segment is `.`/`..` or encoding is malformed.
fn path_segments(path: &str, fold: bool) -> Option<Vec<String>> {
    let path = path.split(PATH_END).next().unwrap_or_default();
    let mut out = Vec::new();
    for raw in path.split(SEPARATOR).filter(|s| !s.is_empty()) {
        let decoded = percent_decode(raw)?;
        if DOT_SEGMENTS.contains(&decoded.as_str()) {
            return None;
        }
        out.push(fold_case(&decoded, fold));
    }
    Some(out)
}

/// Decodes `%XX` escapes once; `None` on a bad escape or invalid UTF-8.
fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == PERCENT {
            out.push(hex_byte(bytes.get(i + 1..i + 3)?)?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_byte(pair: &[u8]) -> Option<u8> {
    let hi = char::from(pair[0]).to_digit(HEX_RADIX)?;
    let lo = char::from(pair[1]).to_digit(HEX_RADIX)?;
    u8::try_from(hi * HEX_RADIX + lo).ok()
}

/// Segment count of the longest prefix of `route` matching `segments` on whole segments.
fn longest_match(route: &Route, segments: &[String], fold: bool) -> Option<usize> {
    route
        .prefixes
        .iter()
        .map(|p| fold_case(p, fold))
        .filter_map(|p| {
            let parts: Vec<&str> = p.split(SEPARATOR).filter(|s| !s.is_empty()).collect();
            let hit =
                parts.len() <= segments.len() && parts.iter().zip(segments).all(|(a, b)| a == b);
            hit.then_some(parts.len())
        })
        .max()
}

fn select_by_prefix<'a>(
    eligible: &[&'a Route],
    segments: &[String],
    fold: bool,
) -> Option<Selection<'a>> {
    let scored: Vec<(&Route, usize)> = eligible
        .iter()
        .filter_map(|r| longest_match(r, segments, fold).map(|n| (*r, n)))
        .collect();
    let top = scored.iter().map(|(_, n)| *n).max()?;
    let (route, _) = scored.iter().find(|(_, n)| *n == top)?;
    Some(Selection {
        route: *route,
        tier: Tier::Prefix,
    })
}

fn select_default<'a>(eligible: &[&'a Route]) -> Option<Selection<'a>> {
    let route = eligible.iter().copied().find(|r| r.is_default())?;
    Some(Selection {
        route,
        tier: Tier::AgentDefault,
    })
}
