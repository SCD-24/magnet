use service_kit::host::normalize_host;

use crate::decision::{
    ReasonCode, DESTINATION_DENIED, DESTINATION_NOT_ALLOWED, METHOD_NOT_ALLOWED, PORT_NOT_ALLOWED,
};

pub const HTTPS_PORT: u16 = 443;
pub const HTTP_PORT: u16 = 80;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Entry {
    Exact(String),
    Suffix(String),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HostList {
    entries: Vec<Entry>,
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

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    #[must_use]
    pub fn matches(&self, host: &str) -> bool {
        let h = normalize_host(host);
        self.entries.iter().any(|e| match e {
            Entry::Exact(x) => *x == h,
            Entry::Suffix(s) => h.ends_with(s.as_str()),
        })
    }
}

pub fn check_host(deny: &HostList, allow: &HostList, host: &str) -> Result<(), ReasonCode> {
    if deny.matches(host) {
        return Err(DESTINATION_DENIED);
    }
    if !allow.is_empty() && !allow.matches(host) {
        return Err(DESTINATION_NOT_ALLOWED);
    }
    Ok(())
}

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

pub fn check_connect_port(port: u16) -> Result<(), ReasonCode> {
    if port == HTTPS_PORT {
        Ok(())
    } else {
        Err(PORT_NOT_ALLOWED)
    }
}
