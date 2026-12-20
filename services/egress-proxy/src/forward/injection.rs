use http::header::{HeaderMap, HeaderName, HeaderValue};

use super::scrub::Matcher;
use crate::credentials::{Credential, CredentialRecord};

pub(crate) fn record_headers(
    record: &CredentialRecord,
) -> impl Iterator<Item = (&Credential, bool)> {
    let rest = record.extra.iter().map(|i| (&i.cred, i.secret));
    std::iter::once((&record.cred, true)).chain(rest)
}

pub(crate) fn secret_values(record: &CredentialRecord) -> Vec<&str> {
    let secret = record_headers(record).filter(|(_, secret)| *secret);
    secret.map(|(cred, _)| cred.value.as_str()).collect()
}

fn inject(headers: &mut HeaderMap, cred: &Credential) -> Result<(), ()> {
    let name = HeaderName::from_bytes(cred.header.as_bytes()).map_err(|_| ())?;
    let mut value = HeaderValue::from_str(&cred.value).map_err(|_| ())?;
    value.set_sensitive(true);
    headers.insert(name, value);
    Ok(())
}

pub(crate) fn inject_record(headers: &mut HeaderMap, record: &CredentialRecord) -> Result<(), ()> {
    record_headers(record).try_for_each(|(cred, _)| inject(headers, cred))
}

pub(super) fn leaks(value: &HeaderValue, matcher: &Matcher) -> bool {
    matcher.is_match(value.as_bytes())
}
