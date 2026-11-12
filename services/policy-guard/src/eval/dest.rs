//! Destination URL parsing.

use exec_token::Destination;
use service_kit::host::normalize_host;

/// Default port for `https`.
const HTTPS_PORT: u16 = 443;
/// Default port for `http`.
const HTTP_PORT: u16 = 80;

/// Parses `scheme://host[:port][/path]` into a token destination for `method`. The host is
/// normalized once here (`normalize_host`), so every stage and the token see the same form.
///
/// Returns `None` for anything that is not a plain http(s) URL without userinfo, and for a host
/// that still ends in a dot after normalization (an empty DNS label, e.g. `evil.com..`).
#[must_use]
pub fn parse_destination(url: &str, method: &str) -> Option<Destination> {
    let (scheme, rest) = url.split_once("://")?;
    let default_port = match scheme {
        "https" => HTTPS_PORT,
        "http" => HTTP_PORT,
        _ => return None,
    };
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(end);
    if authority.contains(['@', '[']) {
        return None;
    }
    let (host, port) = match authority.split_once(':') {
        Some((h, p)) => (h, p.parse().ok()?),
        None => (authority, default_port),
    };
    let host = normalize_host(host);
    if host.is_empty() || host.ends_with('.') {
        return None;
    }
    let path = tail.split(['?', '#']).next().unwrap_or("");
    Some(Destination {
        scheme: scheme.to_string(),
        host,
        port,
        method: method.to_string(),
        path_prefix: if path.is_empty() { "/" } else { path }.to_string(),
    })
}

/// Prefix of an agent destination.
const AGENT_PREFIX: &str = "agent:";

/// The agent id of an `agent:<id>` destination; `None` without the prefix or with an empty id.
#[must_use]
pub fn parse_agent_destination(dest: &str) -> Option<&str> {
    dest.strip_prefix(AGENT_PREFIX).filter(|id| !id.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_agent_destination() {
        assert_eq!(parse_agent_destination("agent:01ABC"), Some("01ABC"));
        for d in ["", "agent:", "agent", "https://a.b", "Agent:x"] {
            assert!(parse_agent_destination(d).is_none(), "{d}");
        }
    }

    #[test]
    fn parses_url() {
        let d = parse_destination("https://API.example.com:8443/v1/x?q=1", "POST").unwrap();
        assert_eq!((d.host.as_str(), d.port), ("api.example.com", 8443));
        assert_eq!(d.path_prefix, "/v1/x");
        assert_eq!(parse_destination("http://a.b", "GET").unwrap().port, 80);
    }

    #[test]
    fn rejects_bad() {
        for u in ["", "ftp://a", "https://u@a/", "https://", "https://a:x/"] {
            assert!(parse_destination(u, "GET").is_none(), "{u}");
        }
    }
}
