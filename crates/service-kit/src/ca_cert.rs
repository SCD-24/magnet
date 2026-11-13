//! Whether a configured CA certificate is one we accept: it must be one rcgen 0.13's
//! `CertificateParams::from_ca_cert_der` could convert. rcgen 0.14 dropped that conversion, so
//! the refusals it made are kept here: a subject or directory name it had no type for, a
//! `pathLenConstraint` above 255, a subject alternative name it could not represent, and a key
//! usage, extended key usage or name-constraints extension that does not parse.

use std::fmt;

use x509_parser::certificate::X509Certificate;
use x509_parser::der_parser::asn1_rs::{self, Any, FromDer, Tag, TaggedExplicit};
use x509_parser::extensions::{GeneralName, GeneralSubtree};
use x509_parser::x509::{AttributeTypeAndValue, X509Name};

/// Octets of an IPv4 and an IPv6 address in a subject alternative name.
const IPV4_LEN: usize = 4;
const IPV6_LEN: usize = 16;
/// Bytes of one code unit of a `BMPString` (UTF-16BE) and a `UniversalString` (UTF-32BE).
const BMP_UNIT: usize = 2;
const UNIVERSAL_UNIT: usize = 4;
/// The bytes rcgen 0.13 allowed in a `TeletexString`.
const TELETEX: std::ops::RangeInclusive<u8> = 0x20..=0x7f;

/// Why a CA certificate is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused(&'static str);

impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for Refused {}

/// Whether the DER certificate is a CA by its basicConstraints, or [`Refused`] when it does not
/// parse or holds a field rcgen 0.13 could not convert.
pub fn is_ca(der: &[u8]) -> Result<bool, Refused> {
    let (_, cert) =
        x509_parser::parse_x509_certificate(der).map_err(|_| Refused("does not parse"))?;
    check_name(cert.subject())?;
    let ca = basic_constraints_ca(&cert)?;
    check_subject_alt_names(&cert)?;
    cert.key_usage().map_err(|_| Refused("invalid key usage"))?;
    cert.extended_key_usage()
        .map_err(|_| Refused("invalid extended key usage"))?;
    check_name_constraints(&cert)?;
    Ok(ca)
}

fn basic_constraints_ca(cert: &X509Certificate<'_>) -> Result<bool, Refused> {
    let constraints = cert
        .basic_constraints()
        .map_err(|_| Refused("invalid basic constraints"))?;
    match constraints.map(|ext| ext.value) {
        Some(bc) if bc.ca && bc.path_len_constraint > Some(u32::from(u8::MAX)) => {
            Err(Refused("path length constraint above 255"))
        }
        Some(bc) => Ok(bc.ca),
        None => Ok(false),
    }
}

fn check_subject_alt_names(cert: &X509Certificate<'_>) -> Result<(), Refused> {
    let sans = cert
        .subject_alternative_name()
        .map_err(|_| Refused("invalid subject alternative name"))?;
    let names = sans.map_or(&[][..], |ext| ext.value.general_names.as_slice());
    let all = names.iter().all(subject_alt_name_converts);
    all.then_some(())
        .ok_or(Refused("unsupported subject alternative name"))
}

/// rcgen 0.13's `SanType`: IA5 email, DNS and URI names, IPv4/IPv6 addresses, and otherNames
/// holding a `UTF8String`. Every other form, x509-parser's `Invalid` included, it refused.
fn subject_alt_name_converts(name: &GeneralName<'_>) -> bool {
    match name {
        GeneralName::RFC822Name(s) | GeneralName::DNSName(s) | GeneralName::URI(s) => s.is_ascii(),
        GeneralName::IPAddress(octets) => matches!(octets.len(), IPV4_LEN | IPV6_LEN),
        GeneralName::OtherName(oid, value) => oid.iter().is_some() && other_name_is_utf8(value),
        _ => false,
    }
}

fn other_name_is_utf8(value: &[u8]) -> bool {
    let Ok((_, tagged)) = TaggedExplicit::<Any, asn1_rs::Error, 0>::from_der(value) else {
        return false;
    };
    let inner = tagged.into_inner();
    inner.tag() == Tag::Utf8String && std::str::from_utf8(inner.data).is_ok()
}

fn check_name_constraints(cert: &X509Certificate<'_>) -> Result<(), Refused> {
    let constraints = cert
        .name_constraints()
        .map_err(|_| Refused("invalid name constraints"))?;
    let Some(constraints) = constraints.map(|ext| ext.value) else {
        return Ok(());
    };
    let subtrees = [
        &constraints.permitted_subtrees,
        &constraints.excluded_subtrees,
    ];
    subtrees
        .into_iter()
        .flatten()
        .flatten()
        .try_for_each(check_subtree)
}

/// rcgen 0.13 skipped the subtree forms it had no type for but converted directory names. An
/// `Invalid` entry is what x509-parser 0.18 yields where 0.16 (rcgen 0.13's) failed to parse
/// the whole extension.
fn check_subtree(subtree: &GeneralSubtree<'_>) -> Result<(), Refused> {
    match &subtree.base {
        GeneralName::DirectoryName(name) => check_name(name),
        GeneralName::Invalid(..) => Err(Refused("invalid name constraint")),
        _ => Ok(()),
    }
}

/// rcgen 0.13's `DistinguishedName`: one attribute per RDN, each of a string type it knows.
fn check_name(name: &X509Name<'_>) -> Result<(), Refused> {
    name.iter().try_for_each(|rdn| {
        let mut attributes = rdn.iter();
        match (attributes.next(), attributes.next()) {
            (Some(attribute), None) => check_attribute(attribute),
            _ => Err(Refused("multi-valued or empty relative distinguished name")),
        }
    })
}

fn check_attribute(attribute: &AttributeTypeAndValue<'_>) -> Result<(), Refused> {
    let value = attribute.attr_value();
    let converts = attribute.attr_type().iter().is_some() && string_converts(value);
    converts
        .then_some(())
        .ok_or(Refused("unsupported distinguished name value"))
}

fn string_converts(value: &Any<'_>) -> bool {
    let text = std::str::from_utf8(value.data);
    match value.tag() {
        Tag::BmpString => bmp_converts(value.data),
        Tag::UniversalString => universal_converts(value.data),
        Tag::Ia5String => text.is_ok_and(str::is_ascii),
        Tag::PrintableString => text.is_ok_and(|s| s.bytes().all(is_printable)),
        Tag::T61String => text.is_ok_and(|s| s.bytes().all(|b| TELETEX.contains(&b))),
        Tag::Utf8String => text.is_ok(),
        _ => false,
    }
}

fn is_printable(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b" '()+,-./:=?".contains(&b)
}

/// UTF-16BE of Basic Multilingual Plane characters only, U+FFFF excluded as rcgen 0.13 did.
fn bmp_converts(data: &[u8]) -> bool {
    let (units, rest) = data.as_chunks::<BMP_UNIT>();
    let units = units.iter().map(|c| u16::from_be_bytes(*c));
    let in_bmp = |c: char| u32::from(c) < u32::from(u16::MAX);
    rest.is_empty() && char::decode_utf16(units).all(|c| c.is_ok_and(in_bmp))
}

fn universal_converts(data: &[u8]) -> bool {
    let (units, rest) = data.as_chunks::<UNIVERSAL_UNIT>();
    let mut chars = units.iter().map(|c| u32::from_be_bytes(*c));
    rest.is_empty() && chars.all(|c| char::from_u32(c).is_some())
}
