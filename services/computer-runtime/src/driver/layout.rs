use super::DriverError;

const MAX_ID_LEN: usize = 64;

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

pub fn validate_owner_id(id: &str) -> Result<&str, DriverError> {
    if !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()) {
        Ok(id)
    } else {
        Err(DriverError::new(format!("invalid owner id {id:?}")))
    }
}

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
