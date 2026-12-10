//! Launcher-independent identifiers: the rules a VM id, an owner id and an image version must
//! meet before they become a path component or a line in a guest file. The per-VM paths
//! themselves belong to the launcher ([`firecracker::layout`](super::firecracker::layout)).

use super::DriverError;

/// Longest accepted VM id (the jailer's `--id` limit).
const MAX_ID_LEN: usize = 64;

/// Accepts a VM id made of the ULID (Crockford base32, upper case) alphabet, 1 to 64 long.
pub fn validate_vm_id(id: &str) -> Result<&str, DriverError> {
    let ok = !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b)));
    if ok {
        Ok(id)
    } else {
        Err(DriverError::new(format!("invalid vm id {id:?}")))
    }
}

/// Accepts an owner (user) id safe to write on the egress proxy's attribution line: non-empty,
/// ASCII letters and digits only (the rule `identity` applies to ids in the guest's env file).
pub fn validate_owner_id(id: &str) -> Result<&str, DriverError> {
    if !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()) {
        Ok(id)
    } else {
        Err(DriverError::new(format!("invalid owner id {id:?}")))
    }
}

/// Accepts an image version usable as one path component: `[A-Za-z0-9._-]`, 1 to 64 long,
/// not starting with a dot.
pub fn validate_image_version(version: &str) -> Result<&str, DriverError> {
    let ok = !version.is_empty()
        && version.len() <= MAX_ID_LEN
        && !version.starts_with('.')
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    if ok {
        Ok(version)
    } else {
        Err(DriverError::new(format!(
            "invalid image version {version:?}"
        )))
    }
}

#[cfg(test)]
#[path = "layout_tests.rs"]
mod tests;
