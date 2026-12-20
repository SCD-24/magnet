pub const FOLDED_HOSTS: [&str; 3] = ["github.com", "api.github.com", "uploads.github.com"];

const SEPARATOR: char = '/';
const PERCENT: u8 = b'%';
const HEX_RADIX: u32 = 16;
const DOT_SEGMENTS: [&str; 2] = [".", ".."];
const PATH_END: [char; 2] = ['?', '#'];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    pub handle: String,
    pub prefixes: Vec<String>,
    pub agents: Vec<String>,
    pub unscoped_default: bool,
    pub respect_existing_auth: bool,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    Prefix,
    AgentDefault,
}

impl Tier {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Prefix => "prefix",
            Self::AgentDefault => "agent_default",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Selection<'a> {
    pub route: &'a Route,
    pub tier: Tier,
}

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

#[must_use]
pub(crate) fn needs_windows(routes: &[Route], agent: &str, attached: bool) -> bool {
    routes
        .iter()
        .any(|r| r.lists(agent) && (r.ask_each_time || !attached))
}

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

#[must_use]
pub(crate) fn usable_plain(route: &Route, agent: Option<&str>, system: bool) -> bool {
    !route.ask_each_time && eligible(route, agent, system)
}

#[must_use]
pub(crate) fn eligible(route: &Route, agent: Option<&str>, system: bool) -> bool {
    let caller = if system { None } else { agent };
    caller.is_some_and(|a| route.lists(a))
}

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

fn fold_case(s: &str, fold: bool) -> String {
    if fold {
        s.to_ascii_lowercase()
    } else {
        s.to_owned()
    }
}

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
        route,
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
