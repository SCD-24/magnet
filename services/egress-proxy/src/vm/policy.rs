//! Host deny/allow lists and the request-shape rules for VM traffic.

use crate::decision::{
    ReasonCode, DESTINATION_DENIED, DESTINATION_NOT_ALLOWED, METHOD_NOT_ALLOWED, PORT_NOT_ALLOWED,
};

/// Port required for CONNECT tunnels and absolute-form `https` requests.
pub const HTTPS_PORT: u16 = 443;
/// Port required for absolute-form `http` requests.
pub const HTTP_PORT: u16 = 80;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Entry {
    Exact(String),
    Suffix(String),
}

/// Parsed comma list of exact hosts and `*.suffix` patterns.
///
/// `*.example.com` matches subdomains only; it does NOT match bare
/// `example.com` (list both to cover both). Matching ignores case and one
/// trailing dot.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HostList {
    entries: Vec<Entry>,
}

/// Lower-cases `host` and strips one trailing dot.
#[must_use]
pub fn normalize_host(host: &str) -> String {
    service_kit::host::normalize_host(host)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.split('.').all(|l| !l.is_empty() && !l.contains('*'))
}

fn parse_entry(raw: &str) -> Result<Entry, String> {
    let bad_char = |c: char| c.is_whitespace() || c == '/' || c == ':';
    if raw.chars().any(bad_char) {
        return Err(format!("invalid host entry {raw:?}"));
    }
    let norm = normalize_host(raw);
    if let Some(suffix) = norm.strip_prefix("*.") {
        return valid_name(suffix)
            .then(|| Entry::Suffix(format!(".{suffix}")))
            .ok_or_else(|| format!("invalid host entry {raw:?}"));
    }
    valid_name(&norm)
        .then_some(Entry::Exact(norm))
        .ok_or_else(|| format!("invalid host entry {raw:?}"))
}

impl HostList {
    /// Parses a comma-separated list; a blank string is the empty list.
    ///
    /// # Errors
    /// Any malformed entry (empty label, `/`, `:`, whitespace, stray `*`).
    pub fn parse(raw: &str) -> Result<Self, String> {
        if raw.trim().is_empty() {
            return Ok(Self::default());
        }
        let entries = raw
            .split(',')
            .map(|e| parse_entry(e.trim()))
            .collect::<Result<_, _>>()?;
        Ok(Self { entries })
    }

    /// True when no entries are configured.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// True if `host` matches any entry.
    #[must_use]
    pub fn matches(&self, host: &str) -> bool {
        let h = normalize_host(host);
        self.entries.iter().any(|e| match e {
            Entry::Exact(x) => *x == h,
            Entry::Suffix(s) => h.ends_with(s.as_str()),
        })
    }
}

/// Deny wins; a non-empty allowlist must match; otherwise allowed.
///
/// # Errors
/// `destination_denied` or `destination_not_allowed`.
pub fn check_host(deny: &HostList, allow: &HostList, host: &str) -> Result<(), ReasonCode> {
    if deny.matches(host) {
        return Err(DESTINATION_DENIED);
    }
    if !allow.is_empty() && !allow.matches(host) {
        return Err(DESTINATION_NOT_ALLOWED);
    }
    Ok(())
}

/// Plain (non-tunnel) VM request rule: GET/HEAD only, `http` on 80,
/// `https` absolute-form on 443.
///
/// # Errors
/// `method_not_allowed` or `port_not_allowed`.
pub fn check_plain(method: &str, scheme: &str, port: u16) -> Result<(), ReasonCode> {
    if !matches!(method, "GET" | "HEAD") {
        return Err(METHOD_NOT_ALLOWED);
    }
    let want = match scheme {
        "http" => HTTP_PORT,
        "https" => HTTPS_PORT,
        _ => return Err(PORT_NOT_ALLOWED),
    };
    if port == want {
        Ok(())
    } else {
        Err(PORT_NOT_ALLOWED)
    }
}

/// CONNECT is only allowed to port 443.
///
/// # Errors
/// `port_not_allowed`.
pub fn check_connect_port(port: u16) -> Result<(), ReasonCode> {
    if port == HTTPS_PORT {
        Ok(())
    } else {
        Err(PORT_NOT_ALLOWED)
    }
}

#[cfg(test)]
mod normalize_tests {
    use super::normalize_host;

    #[test]
    fn normalize_host_keeps_its_results() {
        let cases = [
            ("Example.COM", "example.com"),
            ("example.com.", "example.com"),
            ("EXAMPLE.com.", "example.com"),
            ("example.com..", "example.com."),
            ("*.Example.com.", "*.example.com"),
            ("", ""),
        ];
        for (input, want) in cases {
            assert_eq!(normalize_host(input), want, "{input}");
        }
    }
}
