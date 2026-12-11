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

/// One secret routed on a host. Empty `agents` means all agents.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    /// Secret handle.
    pub handle: String,
    /// Canonical path prefixes: leading `/`, no trailing `/`, valid segments.
    pub prefixes: Vec<String>,
    /// Agents this secret is attached to; empty means all agents.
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
    fn attached(&self) -> bool {
        !self.agents.is_empty()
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
    /// The default of an all-agents route.
    HostDefault,
}

impl Tier {
    /// The log label.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Prefix => "prefix",
            Self::AgentDefault => "agent_default",
            Self::HostDefault => "host_default",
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
/// Only routes for all agents, or attached to `agent`, are eligible; with `system` or no
/// agent only all-agents routes are. A route that is `ask_each_time` is never eligible here: it
/// needs an open window ([`select_open`]). Among eligible routes the longest whole-segment prefix
/// match wins (attached beats all-agents on a tie); otherwise the default route (attached
/// beats all-agents). `path` is the path as sent; anything from `?` or `#` is ignored.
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
/// A route that is `ask_each_time` is eligible only when a window grants it: `attached` and the
/// route being for all agents change nothing for it (G1).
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
/// the route's handle is among the `open` handles. A route attached to agents needs `agent` on its
/// own list (the Guard's list never widens it). A route for all agents needs no window, so a window
/// grants it only when it is `ask_each_time`.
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
    let listed = if route.attached() {
        route.agents.iter().any(|a| a == agent)
    } else {
        route.ask_each_time
    };
    listed && open.contains(&route.handle)
}

/// Whether the Guard must be asked about windows for `agent`: a route of the host is
/// `ask_each_time` and could apply to the agent (for all agents, or listing it), or attached secrets
/// are withheld (`attached` false) and a route lists the agent.
#[must_use]
pub(crate) fn needs_windows(routes: &[Route], agent: &str, attached: bool) -> bool {
    let lists = |r: &Route| r.agents.iter().any(|a| a == agent);
    routes
        .iter()
        .any(|r| (r.ask_each_time && (!r.attached() || lists(r))) || (!attached && lists(r)))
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

/// The agent gate of [`select`]: an all-agents route, or one attached to `agent`
/// when the caller is not `system`.
#[must_use]
pub(crate) fn eligible(route: &Route, agent: Option<&str>, system: bool) -> bool {
    let caller = if system { None } else { agent };
    !route.attached() || caller.is_some_and(|a| route.agents.iter().any(|x| x == a))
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

/// The first attached route among `items`, else the first.
fn prefer_attached<'a>(mut items: impl Iterator<Item = &'a Route> + Clone) -> Option<&'a Route> {
    items
        .clone()
        .find(|r| r.attached())
        .or_else(|| items.next())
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
    let winners = scored.iter().filter(|(_, n)| *n == top).map(|(r, _)| *r);
    prefer_attached(winners).map(|route| Selection {
        route,
        tier: Tier::Prefix,
    })
}

fn select_default<'a>(eligible: &[&'a Route]) -> Option<Selection<'a>> {
    let route = prefer_attached(eligible.iter().copied().filter(|r| r.is_default()))?;
    let tier = if route.attached() {
        Tier::AgentDefault
    } else {
        Tier::HostDefault
    };
    Some(Selection { route, tier })
}
