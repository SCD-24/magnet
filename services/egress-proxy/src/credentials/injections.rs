use std::ops::RangeInclusive;

use http::{HeaderName, HeaderValue};
use serde::Deserialize;

use super::{is_blocked_header, CredError, Credential, CredentialRecord};

const INJECTION_COUNT: RangeInclusive<usize> = 2..=4;
const IN_HEADER: &str = "header";

#[derive(Debug)]
pub struct Injection {
    pub cred: Credential,
    pub secret: bool,
}

#[derive(Deserialize)]
pub(super) struct Secret {
    header: Option<String>,
    value: Option<String>,
    injections: Option<Vec<Entry>>,
    host: Option<String>,
}

#[derive(Deserialize)]
struct Entry {
    #[serde(rename = "in")]
    location: String,
    name: String,
    value: String,
    secret: bool,
}

impl Secret {
    pub(super) fn into_record(self) -> Result<CredentialRecord, CredError> {
        if self.host.as_deref() == Some("") {
            return Err(CredError::Unavailable);
        }
        let record = match (self.injections, self.header, self.value) {
            (None, Some(header), Some(value)) => single(header, value, self.host),
            (Some(entries), None, None) => multi(entries, self.host),
            _ => None,
        };
        record.ok_or(CredError::Unavailable)
    }
}

fn single(header: String, value: String, host: Option<String>) -> Option<CredentialRecord> {
    let bad_header = header.is_empty() || is_blocked_header(&header);
    if bad_header || value.is_empty() {
        return None;
    }
    Some(CredentialRecord::single(Credential { header, value }, host))
}

fn multi(entries: Vec<Entry>, host: Option<String>) -> Option<CredentialRecord> {
    if !INJECTION_COUNT.contains(&entries.len()) || !all_valid(&entries) {
        return None;
    }
    let mut extra: Vec<Injection> = entries.into_iter().map(Entry::into_injection).collect();
    let first_secret = extra.iter().position(|i| i.secret)?;
    let cred = extra.remove(first_secret).cred;
    Some(CredentialRecord { cred, host, extra })
}

fn all_valid(entries: &[Entry]) -> bool {
    let mut seen = Vec::with_capacity(entries.len());
    entries.iter().all(|entry| {
        let name = entry.header_name();
        let fresh = name.as_ref().is_some_and(|n| !seen.contains(n));
        seen.extend(name);
        fresh
    })
}

impl Entry {
    fn header_name(&self) -> Option<HeaderName> {
        let value_ok = !self.value.is_empty() && HeaderValue::from_str(&self.value).is_ok();
        if self.location != IN_HEADER || !value_ok || is_blocked_header(&self.name) {
            return None;
        }
        HeaderName::from_bytes(self.name.as_bytes()).ok()
    }

    fn into_injection(self) -> Injection {
        let cred = Credential {
            header: self.name,
            value: self.value,
        };
        let secret = self.secret;
        Injection { cred, secret }
    }
}
