//! Injecting every header of a credential record and the secret values
//! scrubbed from response headers.

use http::header::{HeaderMap, HeaderName, HeaderValue};

use crate::credentials::{Credential, CredentialRecord};

/// Every header of `record` with whether its value is a secret: the
/// credential (always secret), then the others in stored order.
pub(crate) fn record_headers(
    record: &CredentialRecord,
) -> impl Iterator<Item = (&Credential, bool)> {
    let rest = record.extra.iter().map(|i| (&i.cred, i.secret));
    std::iter::once((&record.cred, true)).chain(rest)
}

/// The secret values of `record`; a response header holding any of them is dropped.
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

/// Injects every header of `record`, each replacing what `headers` held under its name.
pub(crate) fn inject_record(headers: &mut HeaderMap, record: &CredentialRecord) -> Result<(), ()> {
    record_headers(record).try_for_each(|(cred, _)| inject(headers, cred))
}

/// True if `value` contains any of `needles` (see [`super::scrub::needles`]).
pub(super) fn leaks(value: &HeaderValue, needles: &[Vec<u8>]) -> bool {
    let bytes = value.as_bytes();
    needles
        .iter()
        .any(|n| !n.is_empty() && bytes.windows(n.len()).any(|w| w == n.as_slice()))
}
