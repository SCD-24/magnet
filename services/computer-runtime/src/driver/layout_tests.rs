//! Tests of `layout.rs`: id, owner and image-version validation.

use super::*;

const ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";

#[test]
fn vm_ids_are_restricted_to_the_ulid_alphabet() {
    assert!(validate_vm_id(ID).is_ok());
    assert!(validate_vm_id(&"Z".repeat(64)).is_ok());
    for bad in [
        "",
        "../etc",
        "a/b",
        "01j9zk3q4r5s6t7v8w9xyzabcd",
        "01J9ZK3Q4R5S6T7V8W9XYZABCI",
        "01J9 ZK",
        "01J9-ZK",
        "01J9ZK\0",
        &"Z".repeat(65),
    ] {
        assert!(validate_vm_id(bad).is_err(), "{bad:?}");
    }
}

#[test]
fn image_versions_are_single_path_components() {
    for good in ["base-1", "v1.17.0", "img_2"] {
        assert!(validate_image_version(good).is_ok(), "{good:?}");
    }
    for bad in [
        "",
        ".",
        "..",
        ".hidden",
        "a/b",
        "../x",
        "a b",
        &"a".repeat(65),
    ] {
        assert!(validate_image_version(bad).is_err(), "{bad:?}");
    }
}

#[test]
fn owner_ids_are_non_empty_ascii_alphanumerics() {
    assert_eq!(validate_owner_id("User42").unwrap(), "User42");
    for bad in ["", "a b", "a\n", "a-b", "é"] {
        assert!(validate_owner_id(bad).is_err(), "{bad:?}");
    }
}
