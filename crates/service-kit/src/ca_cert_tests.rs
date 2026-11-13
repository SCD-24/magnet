//! Tests of `ca_cert.rs`: the CA our scripts make converts, the forms rcgen 0.13 refused do not.

use rcgen::{BasicConstraints, CertificateParams, CustomExtension, IsCa, KeyPair};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;

use crate::ca_cert::is_ca;
use crate::test_certs::{OPENSSL_VM_CA_CERT_PEM, TEST_DNS_NAME};

const OID_BASIC_CONSTRAINTS: &[u64] = &[2, 5, 29, 19];
const OID_SUBJECT_ALT_NAME: &[u64] = &[2, 5, 29, 17];
const OID_NAME_CONSTRAINTS: &[u64] = &[2, 5, 29, 30];
const OID_EXTENDED_KEY_USAGE: &[u64] = &[2, 5, 29, 37];
/// DER tags used to build extension contents.
const SEQUENCE: u8 = 0x30;
const SET: u8 = 0x31;
const OID: u8 = 0x06;
const UTF8_STRING: u8 = 0x0c;
const PRINTABLE_STRING: u8 = 0x13;
const IA5_STRING: u8 = 0x16;
const BMP_STRING: u8 = 0x1e;
const OTHER_NAME: u8 = 0xa0;
const EXPLICIT_0: u8 = 0xa0;
const PERMITTED_SUBTREES: u8 = 0xa0;
const DNS_NAME: u8 = 0x82;
const DIRECTORY_NAME: u8 = 0xa4;
const URI: u8 = 0x86;
const IP_ADDRESS: u8 = 0x87;
const REGISTERED_ID: u8 = 0x88;
/// Encoded OID bodies: 2.5.4.3 (commonName), 2.5.4.10 (organizationName), 1.2.3.4.
const CN: &[u8] = &[0x55, 0x04, 0x03];
const O: &[u8] = &[0x55, 0x04, 0x0a];
const SOME_OID: &[u8] = &[0x2a, 0x03, 0x04];

/// A DER tag-length-value with a short-form length.
fn tlv(tag: u8, parts: &[&[u8]]) -> Vec<u8> {
    let body = parts.concat();
    let mut out = vec![tag, u8::try_from(body.len()).expect("short length")];
    out.extend(body);
    out
}

fn attribute(oid: &[u8], tag: u8, value: &[u8]) -> Vec<u8> {
    tlv(SEQUENCE, &[&tlv(OID, &[oid]), &tlv(tag, &[value])])
}

/// A `Name` of one RDN holding every attribute given.
fn name(attributes: &[Vec<u8>]) -> Vec<u8> {
    let attributes: Vec<&[u8]> = attributes.iter().map(Vec::as_slice).collect();
    tlv(SEQUENCE, &[&tlv(SET, &attributes)])
}

/// An otherName of `SOME_OID` whose value is "a" with `tag`.
fn other_name(tag: u8) -> Vec<u8> {
    let value = tlv(EXPLICIT_0, &[&tlv(tag, &[b"a"])]);
    tlv(OTHER_NAME, &[&tlv(OID, &[SOME_OID]), &value])
}

fn general_names(names: &[Vec<u8>]) -> Vec<u8> {
    let names: Vec<&[u8]> = names.iter().map(Vec::as_slice).collect();
    tlv(SEQUENCE, &names)
}

/// Name constraints permitting exactly `base`.
fn permitted(base: &[u8]) -> Vec<u8> {
    let subtree = tlv(SEQUENCE, &[base]);
    tlv(SEQUENCE, &[&tlv(PERMITTED_SUBTREES, &[&subtree])])
}

fn cert_der(is_ca: IsCa, extensions: Vec<CustomExtension>) -> CertificateDer<'static> {
    let mut params = CertificateParams::new(vec![]).unwrap();
    params.is_ca = is_ca;
    params.custom_extensions = extensions;
    let key = KeyPair::generate().unwrap();
    params.self_signed(&key).unwrap().der().clone()
}

/// A CA carrying the one extension `oid` with `content`.
fn ca_with(oid: &[u64], content: Vec<u8>) -> CertificateDer<'static> {
    let ca = IsCa::Ca(BasicConstraints::Unconstrained);
    cert_der(ca, vec![CustomExtension::from_oid_content(oid, content)])
}

#[test]
fn the_vm_ca_our_scripts_make_and_the_forms_rcgen_converted_are_accepted() {
    let openssl = CertificateDer::from_pem_slice(OPENSSL_VM_CA_CERT_PEM.as_bytes()).unwrap();
    assert_eq!(is_ca(&openssl), Ok(true));
    assert_eq!(is_ca(&cert_der(IsCa::NoCa, vec![])), Ok(false));
    assert_eq!(is_ca(&cert_der(IsCa::ExplicitNoCa, vec![])), Ok(false));
    let dn = name(&[attribute(CN, UTF8_STRING, b"a")]);
    let cases = [
        (
            OID_SUBJECT_ALT_NAME,
            general_names(&[tlv(DNS_NAME, &[TEST_DNS_NAME.as_bytes()])]),
        ),
        (
            OID_SUBJECT_ALT_NAME,
            general_names(&[tlv(IP_ADDRESS, &[&[127, 0, 0, 1]])]),
        ),
        (
            OID_SUBJECT_ALT_NAME,
            general_names(&[other_name(UTF8_STRING)]),
        ),
        (
            OID_EXTENDED_KEY_USAGE,
            tlv(SEQUENCE, &[&tlv(OID, &[SOME_OID])]),
        ),
        (
            OID_NAME_CONSTRAINTS,
            permitted(&tlv(DNS_NAME, &[b"example.com"])),
        ),
        (
            OID_NAME_CONSTRAINTS,
            permitted(&tlv(DIRECTORY_NAME, &[&dn])),
        ),
        // rcgen 0.13 skipped the subtree forms it had no type for instead of refusing them.
        (OID_NAME_CONSTRAINTS, permitted(&tlv(URI, &[b"x"]))),
        (
            OID_NAME_CONSTRAINTS,
            permitted(&tlv(IP_ADDRESS, &[&[10, 0, 0]])),
        ),
    ];
    for (n, (oid, content)) in cases.into_iter().enumerate() {
        assert_eq!(is_ca(&ca_with(oid, content)), Ok(true), "case {n}");
    }
}

#[test]
fn the_forms_rcgen_0_13_could_not_convert_are_refused() {
    let utf8_a = attribute(CN, UTF8_STRING, b"a");
    let dir = |attributes: &[Vec<u8>]| permitted(&tlv(DIRECTORY_NAME, &[&name(attributes)]));
    let cases = [
        (
            OID_BASIC_CONSTRAINTS,
            tlv(SEQUENCE, &[&[0x01, 0x01, 0xff], &[0x02, 0x02, 0x01, 0x00]]),
        ),
        (
            OID_SUBJECT_ALT_NAME,
            general_names(&[tlv(REGISTERED_ID, &[SOME_OID])]),
        ),
        (
            OID_SUBJECT_ALT_NAME,
            general_names(&[tlv(DIRECTORY_NAME, &[&name(std::slice::from_ref(&utf8_a))])]),
        ),
        (
            OID_SUBJECT_ALT_NAME,
            general_names(&[tlv(IP_ADDRESS, &[&[1, 2, 3, 4, 5]])]),
        ),
        (
            OID_SUBJECT_ALT_NAME,
            general_names(&[tlv(DNS_NAME, &["é".as_bytes()])]),
        ),
        (
            OID_SUBJECT_ALT_NAME,
            general_names(&[tlv(DNS_NAME, &[&[0xff]])]),
        ),
        (
            OID_SUBJECT_ALT_NAME,
            general_names(&[other_name(IA5_STRING)]),
        ),
        (OID_EXTENDED_KEY_USAGE, vec![0x05, 0x00]),
        (
            OID_NAME_CONSTRAINTS,
            dir(&[utf8_a, attribute(O, UTF8_STRING, b"b")]),
        ),
        (
            OID_NAME_CONSTRAINTS,
            dir(&[attribute(CN, PRINTABLE_STRING, b"a@b")]),
        ),
        (
            OID_NAME_CONSTRAINTS,
            dir(&[attribute(CN, BMP_STRING, &[0x00])]),
        ),
        (OID_NAME_CONSTRAINTS, permitted(&tlv(DNS_NAME, &[&[0xff]]))),
        (OID_NAME_CONSTRAINTS, vec![0x05, 0x00]),
    ];
    for (n, (oid, content)) in cases.into_iter().enumerate() {
        let is_ca_by_extension = oid == OID_BASIC_CONSTRAINTS;
        let der = if is_ca_by_extension {
            cert_der(
                IsCa::NoCa,
                vec![CustomExtension::from_oid_content(oid, content)],
            )
        } else {
            ca_with(oid, content)
        };
        assert!(is_ca(&der).is_err(), "case {n}");
    }
    assert!(is_ca(b"not a certificate").is_err());
}
