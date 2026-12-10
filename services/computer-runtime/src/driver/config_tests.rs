//! Tests of `config.rs`: the certificate filters that guard a guest's config drive, and the
//! relay and issuer readers.

use rcgen::{CertificateParams, IsCa};

use super::*;

/// A self-signed PEM certificate named `cn`, a CA or a leaf, with the key that signed it.
pub(crate) fn pem_cert(cn: &str, is_ca: IsCa) -> (String, rcgen::KeyPair) {
    let key = rcgen::KeyPair::generate().unwrap();
    let mut params = CertificateParams::new(vec![]).unwrap();
    params.is_ca = is_ca;
    params
        .distinguished_name
        .push(rcgen::DnType::CommonName, cn);
    (params.self_signed(&key).unwrap().pem(), key)
}

#[test]
fn certificates_pem_keeps_only_certificate_blocks_and_refuses_anything_else() {
    let (first, key) = pem_cert("first", IsCa::NoCa);
    let (second, _) = pem_cert("second", IsCa::Ca(rcgen::BasicConstraints::Unconstrained));
    let key = key.serialize_pem();
    let both = format!("{}\n{}\n", first.trim_end(), second.trim_end());
    let cases = [
        (first.clone(), Some(first.clone())),
        (format!("{first}{second}"), Some(both.clone())),
        (
            format!("junk\n{first}\nmore junk\n{second}\ntrailer"),
            Some(both),
        ),
        (key.clone(), None),
        (format!("{first}{key}"), None),
        (format!("{key}{first}"), None),
        (format!("{first}-----BEGIN EC PRIVATE KEY-----\nAAAA"), None),
        (first.replace("-----END CERTIFICATE-----", ""), None),
        (first.replace("MII", "AAA"), None),
        ("not pem".to_string(), None),
        (String::new(), None),
    ];
    for (n, (pem, want)) in cases.into_iter().enumerate() {
        assert_eq!(certificates_pem(&pem), want, "case {n}");
    }
}

/// Inputs that pass the "block parses as a certificate" test yet carry more than the
/// certificate, each as `(name, text)`, built from the CA certificate `cert` and the private key
/// `key` that must never reach a guest's drive.
fn key_smuggling_blocks(
    cert: &rcgen::Certificate,
    key: &rcgen::KeyPair,
) -> Vec<(&'static str, String)> {
    use base64::Engine;
    let b64 = |der: &[u8]| base64::engine::general_purpose::STANDARD.encode(der);
    let (cert_der, key_der) = (cert.der().to_vec(), key.serialize_der());
    let cert_and_key = [cert_der.clone(), key_der.clone()].concat();
    let (cert_b64, key_b64) = (b64(&cert_der), b64(&key_der));
    vec![
        // (a) DER bytes after the certificate inside one CERTIFICATE block.
        (
            "extra DER after the certificate",
            format!(
                "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n",
                b64(&cert_and_key)
            ),
        ),
        // (b) An early `END` line of another type, then key bytes, then the real `END` line.
        (
            "early END line",
            format!(
                "-----BEGIN CERTIFICATE-----\n{cert_b64}\n-----END X-----\n{key_b64}\n-----END CERTIFICATE-----\n"
            ),
        ),
        // (c) Key bytes on the `BEGIN` line.
        (
            "key on the BEGIN line",
            format!("-----BEGIN CERTIFICATE-----{key_b64}\n{cert_b64}\n-----END CERTIFICATE-----\n"),
        ),
        (
            "key on the BEGIN line after a space",
            format!("-----BEGIN CERTIFICATE----- {key_b64}\n{cert_b64}\n-----END CERTIFICATE-----\n"),
        ),
    ]
}

/// A CA certificate and its key, for the smuggling cases.
fn ca_cert_and_key() -> (rcgen::Certificate, rcgen::KeyPair) {
    let key = rcgen::KeyPair::generate().unwrap();
    let mut params = CertificateParams::new(vec![]).unwrap();
    params.is_ca = IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    (params.self_signed(&key).unwrap(), key)
}

#[test]
fn certificates_pem_refuses_a_block_that_holds_more_than_the_certificate() {
    let (cert, key) = ca_cert_and_key();
    for (name, text) in key_smuggling_blocks(&cert, &key) {
        assert_eq!(certificates_pem(&text), None, "{name}");
        // Behind a good certificate the whole file is refused, not just the bad block.
        let with_good = format!("{}{text}", cert.pem());
        assert_eq!(
            certificates_pem(&with_good),
            None,
            "{name}, after a good block"
        );
    }
}

#[test]
fn ca_certificates_pem_refuses_a_block_that_holds_more_than_the_certificate() {
    let (cert, key) = ca_cert_and_key();
    for (name, text) in key_smuggling_blocks(&cert, &key) {
        assert_eq!(ca_certificates_pem(&text), None, "{name}");
        let with_good = format!("{}{text}", cert.pem());
        assert_eq!(
            ca_certificates_pem(&with_good),
            None,
            "{name}, after a good block"
        );
    }
}

#[test]
fn ca_certificate_pem_refuses_a_block_that_holds_more_than_the_certificate() {
    let (cert, key) = ca_cert_and_key();
    for (name, text) in key_smuggling_blocks(&cert, &key) {
        assert_eq!(ca_certificate_pem(&text), None, "{name}");
    }
}

/// The three functions re-emit a certificate from its parsed bytes: a file that wraps the base64
/// at 76 columns, uses CRLF line ends and has text around the block comes out as the standard
/// 64-column block, and the output parses back to the same DER.
#[test]
fn the_certificate_filters_rebuild_the_block_instead_of_copying_the_input() {
    use base64::Engine;
    let (cert, _) = ca_cert_and_key();
    let want = cert.pem();
    let b64 = base64::engine::general_purpose::STANDARD.encode(cert.der().as_ref());
    let lines: Vec<&str> = b64
        .as_bytes()
        .chunks(76)
        .map(|c| std::str::from_utf8(c).unwrap())
        .collect();
    let crlf = format!(
        "# a comment with key-like text AAAAAAAA\r\n-----BEGIN CERTIFICATE-----\r\n{}\r\n-----END CERTIFICATE-----\r\ntrailing junk\r\n",
        lines.join("\r\n")
    );
    let wide = format!(
        "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----",
        lines.join("\n")
    );
    for (name, input) in [("crlf", crlf), ("76 columns", wide)] {
        assert_eq!(
            certificates_pem(&input).as_deref(),
            Some(want.as_str()),
            "{name}"
        );
        assert_eq!(
            ca_certificates_pem(&input).as_deref(),
            Some(want.as_str()),
            "{name}"
        );
        assert_eq!(
            ca_certificate_pem(&input).as_deref(),
            Some(want.as_str()),
            "{name}"
        );
    }
    let out = certificates_pem(&want).unwrap();
    assert!(out.lines().all(|l| l.len() <= 64), "{out}");
    let (_, parsed) = x509_parser::pem::parse_x509_pem(out.as_bytes()).unwrap();
    assert_eq!(parsed.contents, cert.der().as_ref());
}
