use super::*;

// The AWS documentation's presigned-GET example (Signature V4, query string auth).
fn aws_example() -> Presigner {
    Presigner::new(
        "https://examplebucket.s3.amazonaws.com",
        "examplebucket",
        "us-east-1",
        "AKIAIOSFODNN7EXAMPLE",
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    )
    .unwrap()
}

#[test]
fn matches_the_aws_documentation_vector() {
    // 2013-05-24T00:00:00Z
    let url = aws_example().sign(
        "GET",
        "examplebucket.s3.amazonaws.com",
        "/test.txt",
        1_369_353_600,
        86_400,
        None,
    );
    assert_eq!(
        url,
        "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256\
         &X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request\
         &X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host\
         &X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
    );
}

#[test]
fn hmac_matches_rfc_4231_case_2() {
    assert_eq!(
        hex::encode(hmac(b"Jefe", b"what do ya want for nothing?")),
        "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
    );
}

#[test]
fn dates_format_as_amz() {
    assert_eq!(
        amz_dates(1_369_353_600),
        ("20130524".into(), "20130524T000000Z".into())
    );
    assert_eq!(
        amz_dates(1_709_251_199),
        ("20240229".into(), "20240229T235959Z".into())
    );
    assert_eq!(amz_dates(0).1, "19700101T000000Z");
}

#[test]
fn put_urls_are_path_style_five_minutes_and_scoped_to_the_key() {
    let p = Presigner::new(
        "http://minio:9000/",
        "magnet-shared",
        "us-east-1",
        "ak",
        "sk",
    )
    .unwrap();
    let (sha, other_sha) = ("ab".repeat(32), "cd".repeat(32));
    let key = object_key(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "01ARZ3NDEKTSV4RRFFQ69G5FAW",
        &sha,
    );
    let put = |key: &str, sha: &str, size: i64, now: i64| p.put_url(key, sha, size, now).unwrap();
    let url = put(&key, &sha, 10, 1_700_000_000);
    assert!(url.starts_with(&format!(
        "http://minio:9000/magnet-shared/shared/01ARZ3NDEKTSV4RRFFQ69G5FAV/\
         01ARZ3NDEKTSV4RRFFQ69G5FAW/{sha}?"
    )));
    assert!(url.contains("X-Amz-Expires=300"));
    assert!(url.contains("X-Amz-Date=20231114T221320Z"));
    assert!(url.contains("&X-Amz-SignedHeaders=content-length%3Bhost%3Bx-amz-content-sha256&"));
    assert!(!url.contains("UNSIGNED-PAYLOAD"));
    // Same inputs, same URL; another method, key, time, hash or length changes the
    // signature.
    assert_eq!(url, put(&key, &sha, 10, 1_700_000_000));
    let sig = |u: &str| u.rsplit_once("X-Amz-Signature=").unwrap().1.to_string();
    assert_eq!(sig(&url).len(), 64);
    assert_ne!(sig(&url), sig(&p.get_url(&key, 1_700_000_000)));
    assert_ne!(
        sig(&url),
        sig(&put("shared/other/x", &sha, 10, 1_700_000_000))
    );
    assert_ne!(sig(&url), sig(&put(&key, &sha, 10, 1_700_000_001)));
    assert_ne!(sig(&url), sig(&put(&key, &other_sha, 10, 1_700_000_000)));
    assert_ne!(sig(&url), sig(&put(&key, &sha, 11, 1_700_000_000)));
    // Reads stay on the unsigned payload.
    assert!(p
        .get_url(&key, 1_700_000_000)
        .contains("&X-Amz-SignedHeaders=host&"));
}

#[test]
fn signed_put_urls_match_an_independent_canonical_request() {
    let p = Presigner::new("http://minio:9000", "b", "us-east-1", "ak", "sk").unwrap();
    let sha = "ab".repeat(32);
    let url = p.put_url("k", &sha, 5, 1_700_000_000).unwrap();
    let query = "X-Amz-Algorithm=AWS4-HMAC-SHA256\
         &X-Amz-Credential=ak%2F20231114%2Fus-east-1%2Fs3%2Faws4_request\
         &X-Amz-Date=20231114T221320Z&X-Amz-Expires=300\
         &X-Amz-SignedHeaders=content-length%3Bhost%3Bx-amz-content-sha256";
    let canonical = format!(
        "PUT\n/b/k\n{query}\ncontent-length:5\nhost:minio:9000\nx-amz-content-sha256:{sha}\n\n\
         content-length;host;x-amz-content-sha256\n{sha}"
    );
    let to_sign = format!(
        "AWS4-HMAC-SHA256\n20231114T221320Z\n20231114/us-east-1/s3/aws4_request\n{}",
        hex::encode(Sha256::digest(canonical.as_bytes()))
    );
    let mut key = hmac(b"AWS4sk", b"20231114").to_vec();
    for part in ["us-east-1", "s3", "aws4_request"] {
        key = hmac(&key, part.as_bytes()).to_vec();
    }
    let signature = hex::encode(hmac(&key, to_sign.as_bytes()));
    assert_eq!(
        url,
        format!("http://minio:9000/b/k?{query}&X-Amz-Signature={signature}")
    );
}

#[test]
fn signed_put_urls_refuse_a_bad_hash_or_length() {
    let p = Presigner::new("http://minio:9000", "b", "r", "a", "s").unwrap();
    let sha = "ab".repeat(32);
    for bad in [
        "AB".repeat(32),
        "ab".repeat(31),
        "ab".repeat(33),
        format!("{}\nx", "a".repeat(62)),
        "UNSIGNED-PAYLOAD".to_string(),
    ] {
        assert_eq!(
            p.put_url("k", &bad, 1, 0),
            Err(SignError::InvalidSha256),
            "{bad}"
        );
    }
    for bad in [-1, MAX_SHARED_FILE_BYTES + 1] {
        assert_eq!(p.put_url("k", &sha, bad, 0), Err(SignError::InvalidSize));
    }
    assert!(p.put_url("k", &sha, 0, 0).is_ok());
    assert!(p.put_url("k", &sha, MAX_SHARED_FILE_BYTES, 0).is_ok());
}

#[test]
fn keys_are_percent_encoded_per_segment() {
    assert_eq!(encode("a b/ü~.-_", true), "a%20b/%C3%BC~.-_");
    assert_eq!(encode("a/b", false), "a%2Fb");
}

#[test]
fn malformed_endpoints_are_refused() {
    for bad in ["minio:9000", "ftp://minio", "http://", "http://minio/x"] {
        assert!(Presigner::new(bad, "b", "r", "a", "s").is_none(), "{bad}");
    }
}

#[test]
fn content_addressed_keys_are_told_from_the_other_shapes() {
    let sha = "ab".repeat(32);
    assert!(is_content_addressed(&object_key("u1", "a1", &sha)));
    for other in [
        "u1/01HZ".to_string(),
        "shared/u1/01HZ".to_string(),
        format!("shared/u1/a1/{}", "AB".repeat(32)),
        format!("shared/u1/a1/{}", "ab".repeat(31)),
        format!("shared/u1/a1/{sha}/x"),
        format!("other/u1/a1/{sha}"),
        format!("shared//a1/{sha}"),
    ] {
        assert!(!is_content_addressed(&other), "{other}");
    }
}

#[test]
fn the_versioning_url_signs_the_subresource_after_the_x_amz_parameters() {
    let url = aws_example().versioning_url(1_369_353_600);
    assert!(
        url.starts_with("https://examplebucket.s3.amazonaws.com/examplebucket?X-Amz-Algorithm="),
        "{url}"
    );
    assert!(
        url.contains("&X-Amz-SignedHeaders=host&versioning=&X-Amz-Signature="),
        "{url}"
    );
    // The subresource changes the signature: it is not the plain bucket URL's.
    let plain = aws_example().sign(
        "GET",
        "examplebucket.s3.amazonaws.com",
        "/examplebucket",
        1_369_353_600,
        EXPIRES_SECS,
        None,
    );
    let sig = |u: &str| u.rsplit_once("X-Amz-Signature=").unwrap().1.to_string();
    assert_ne!(sig(&url), sig(&plain));
}

#[test]
fn the_list_url_signs_its_parameters_in_name_order_after_the_x_amz_parameters() {
    let url = aws_example().list_url(None, 1000, 1_369_353_600);
    assert!(
        url.starts_with("https://examplebucket.s3.amazonaws.com/examplebucket?X-Amz-Algorithm="),
        "{url}"
    );
    assert!(
        url.contains("&X-Amz-SignedHeaders=host&list-type=2&max-keys=1000&X-Amz-Signature="),
        "{url}"
    );
    let after = aws_example().list_url(Some("shared/a b/é"), 5, 1_369_353_600);
    assert!(
        after.contains(
            "&list-type=2&max-keys=5&start-after=shared%2Fa%20b%2F%C3%A9&X-Amz-Signature="
        ),
        "{after}"
    );
    // Each parameter is part of the signature.
    let sig = |u: &str| u.rsplit_once("X-Amz-Signature=").unwrap().1.to_string();
    assert_ne!(sig(&url), sig(&after));
    assert_ne!(
        sig(&url),
        sig(&aws_example().list_url(None, 999, 1_369_353_600))
    );
}
