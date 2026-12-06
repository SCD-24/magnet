use super::*;

const NS: &str = "xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\"";

fn entry(key: &str, modified: &str, size: &str) -> String {
    format!(
        "<Contents><Key>{key}</Key><LastModified>{modified}</LastModified>\
         <ETag>&quot;abc&quot;</ETag><Size>{size}</Size><StorageClass>STANDARD</StorageClass></Contents>"
    )
}

fn page(bucket: &str, truncated: &str, token: bool, entries: &[String]) -> String {
    let token = if token {
        "<NextContinuationToken>opaque</NextContinuationToken>"
    } else {
        ""
    };
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<ListBucketResult {NS}><Name>{bucket}</Name>\
         <Prefix></Prefix><KeyCount>{}</KeyCount><MaxKeys>1000</MaxKeys>\
         <IsTruncated>{truncated}</IsTruncated>{token}{}</ListBucketResult>",
        entries.len(),
        entries.concat()
    )
}

#[test]
fn a_page_is_read_with_keys_times_and_sizes() {
    let xml = page(
        "b",
        "true",
        true,
        &[
            entry("a/1", "2026-12-05T10:20:30.123Z", "5"),
            entry("a/2", "1970-01-01T00:00:00Z", "0"),
        ],
    );
    let got = ListPage::parse(&xml, "b", None, 1000).unwrap();
    assert!(got.truncated);
    assert_eq!(
        got.objects,
        vec![
            ListedObject {
                key: "a/1".into(),
                last_modified: 1_796_466_030,
                size: 5
            },
            ListedObject {
                key: "a/2".into(),
                last_modified: 0,
                size: 0
            },
        ]
    );
}

#[test]
fn an_empty_final_page_is_complete() {
    let got = ListPage::parse(&page("b", "false", false, &[]), "b", None, 10).unwrap();
    assert!(!got.truncated && got.objects.is_empty());
}

#[test]
fn utc_times_match_known_unix_times() {
    assert_eq!(parse_utc("2000-03-01T00:00:00Z"), Some(951_868_800));
    assert_eq!(parse_utc("2024-02-29T12:00:00.5Z"), Some(1_709_208_000));
    assert_eq!(parse_utc("2026-12-06T03:32:29.000Z"), Some(1_796_527_949));
    for bad in [
        "2026-12-06T03:32:29",
        "2026-12-06T03:32:29+01:00",
        "2026-12-06 03:32:29Z",
        "2026-13-06T03:32:29Z",
        "2026-12-06T24:00:00Z",
        "2026-12-06T03:32:29.Z",
        "yesterday",
        "",
    ] {
        assert_eq!(parse_utc(bad), None, "{bad}");
    }
}

#[test]
fn a_page_that_is_not_a_listing_of_this_bucket_is_refused() {
    let ok = entry("a/1", "2026-12-05T10:20:30Z", "5");
    let cases = [
        (
            "other bucket",
            page("c", "false", false, std::slice::from_ref(&ok)),
        ),
        ("html", "<html>proxy ok</html>".to_string()),
        ("empty", String::new()),
        (
            "error document",
            "<Error><Code>AccessDenied</Code></Error>".to_string(),
        ),
        ("self-closing root", format!("<ListBucketResult {NS}/>")),
        (
            "no truncation flag",
            format!("<ListBucketResult {NS}><Name>b</Name></ListBucketResult>"),
        ),
        (
            "bad truncation flag",
            page("b", "maybe", false, std::slice::from_ref(&ok)),
        ),
        (
            "truncated without a token",
            page("b", "true", false, std::slice::from_ref(&ok)),
        ),
        ("truncated without keys", page("b", "true", true, &[])),
        (
            "common prefixes",
            format!(
                "<ListBucketResult {NS}><Name>b</Name><IsTruncated>false</IsTruncated>\
                 <CommonPrefixes><Prefix>x/</Prefix></CommonPrefixes></ListBucketResult>"
            ),
        ),
        (
            "encoding type",
            format!(
                "<ListBucketResult {NS}><Name>b</Name><EncodingType>url</EncodingType>\
                 <IsTruncated>false</IsTruncated></ListBucketResult>"
            ),
        ),
        (
            "text after the root",
            format!(
                "{} trailing",
                page("b", "false", false, std::slice::from_ref(&ok))
            ),
        ),
        (
            "unterminated entry",
            format!(
                "<ListBucketResult {NS}><Name>b</Name><IsTruncated>false</IsTruncated>\
                 <Contents><Key>a</Key></ListBucketResult>"
            ),
        ),
        (
            "entry without a time",
            page(
                "b",
                "false",
                false,
                &["<Contents><Key>a/1</Key><Size>1</Size></Contents>".into()],
            ),
        ),
        (
            "entry with a negative size",
            page(
                "b",
                "false",
                false,
                &[entry("a/1", "2026-12-05T10:20:30Z", "-1")],
            ),
        ),
        (
            "entry with an empty key",
            page(
                "b",
                "false",
                false,
                &[entry("", "2026-12-05T10:20:30Z", "1")],
            ),
        ),
        (
            "time with an offset",
            page(
                "b",
                "false",
                false,
                &[entry("a/1", "2026-12-05T10:20:30+02:00", "1")],
            ),
        ),
    ];
    for (what, xml) in cases {
        let err = ListPage::parse(&xml, "b", None, 1000).unwrap_err();
        assert!(err.starts_with("listing answer refused: "), "{what}: {err}");
        assert!(!err.contains("a/1"), "{what}: {err}");
    }
}

#[test]
fn keys_must_ascend_and_follow_the_start_key() {
    let t = "2026-12-05T10:20:30Z";
    let down = page(
        "b",
        "false",
        false,
        &[entry("b", t, "1"), entry("a", t, "1")],
    );
    assert!(ListPage::parse(&down, "b", None, 10).is_err());
    let twice = page(
        "b",
        "false",
        false,
        &[entry("a", t, "1"), entry("a", t, "1")],
    );
    assert!(ListPage::parse(&twice, "b", None, 10).is_err());
    let again = page("b", "false", false, &[entry("a", t, "1")]);
    assert!(ListPage::parse(&again, "b", Some("a"), 10).is_err());
    assert!(ListPage::parse(&again, "b", Some("0"), 10).is_ok());
}

#[test]
fn more_keys_than_asked_for_is_refused() {
    let t = "2026-12-05T10:20:30Z";
    let xml = page(
        "b",
        "false",
        false,
        &[entry("a", t, "1"), entry("b", t, "1")],
    );
    assert!(ListPage::parse(&xml, "b", None, 1).is_err());
    assert!(ListPage::parse(&xml, "b", None, 2).is_ok());
}

#[test]
fn xml_entities_in_a_key_are_decoded_and_others_refused() {
    let t = "2026-12-05T10:20:30Z";
    let one = |k: &str| {
        ListPage::parse(
            &page("b", "false", false, &[entry(k, t, "1")]),
            "b",
            None,
            9,
        )
    };
    assert_eq!(
        one("a&amp;b&lt;c&#x41;&#66;").unwrap().objects[0].key,
        "a&b<cAB"
    );
    for bad in [
        "a&b",
        "a&bogus;b",
        "a&#0;b",
        "a&#x1F;b",
        "a&#xD800;b",
        "a<b",
    ] {
        assert!(one(bad).is_err(), "{bad}");
    }
}
