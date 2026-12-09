//! Tests of `config.rs`: defaults, refusals and the relay targets.

use std::collections::HashMap;

use rcgen::{CertificateParams, CustomExtension, IsCa};
use service_kit::test_certs::OPENSSL_VM_CA_CERT_PEM;

use super::*;
use crate::config::{Config, DriverConfig};

/// A complete, valid unjailed environment without networking.
pub(crate) fn base_env() -> HashMap<&'static str, String> {
    HashMap::from([
        ("FIRECRACKER_BIN", "/opt/fc/bin/firecracker".into()),
        ("FIRECRACKER_STATE_DIR", "/var/lib/magnet".into()),
        ("FIRECRACKER_IMAGE_DIR", "/opt/fc/images".into()),
        ("FIRECRACKER_ARCHIVE_DIR", "/mnt/cold".into()),
        ("FIRECRACKER_NETWORK", "false".into()),
        ("VM_ISSUER_CA_CERT", "/etc/magnet/issuer/ca.pem".into()),
        ("VM_ISSUER_CA_KEY", "/etc/magnet/issuer/ca.key".into()),
        (
            "COMPUTER_TLS_BUNDLE",
            "/var/run/magnet/tls/bundle.pem".into(),
        ),
    ])
}

pub(crate) fn parse(env: &HashMap<&str, String>) -> Result<FirecrackerConfig, ConfigError> {
    FirecrackerConfig::from_lookup(|k| env.get(k).cloned())
}

fn jailed_env() -> HashMap<&'static str, String> {
    let mut env = base_env();
    env.insert("FIRECRACKER_JAILER_BIN", "/opt/fc/bin/jailer".into());
    env.insert("FIRECRACKER_JAILER_UID", "1234".into());
    env.insert("FIRECRACKER_JAILER_GID", "1235".into());
    env.remove("FIRECRACKER_NETWORK");
    env
}

#[test]
fn defaults_apply_to_a_minimal_environment() {
    let cfg = parse(&base_env()).unwrap();
    assert_eq!(cfg.vcpus, 2);
    assert_eq!(cfg.mem_mib, 2048);
    assert_eq!(cfg.workspace_gib, 100);
    assert!(!cfg.network);
    assert_eq!(cfg.jailer, None);
    assert_eq!(cfg.boot_args, DEFAULT_BOOT_ARGS);
    assert!(!cfg.boot_args.contains("root="));
    assert_eq!(cfg.exec_name(), "firecracker");
    assert_eq!(*cfg.relays, RelayTargets::default());
    assert!(cfg.relays.by_port().is_empty(), "no relay without a target");
}

#[test]
fn a_jailed_environment_gives_each_vmm_its_own_netns_by_default() {
    let cfg = parse(&jailed_env()).unwrap();
    assert!(cfg.network);
    let jailer = cfg.jailer.unwrap();
    assert_eq!((jailer.uid, jailer.gid), (1234, 1235));
    assert_eq!(jailer.bin, PathBuf::from("/opt/fc/bin/jailer"));
}

#[test]
fn invalid_environments_name_the_offending_key() {
    let cases: &[(&str, Option<&str>, &str)] = &[
        ("FIRECRACKER_BIN", None, "FIRECRACKER_BIN"),
        ("FIRECRACKER_STATE_DIR", None, "FIRECRACKER_STATE_DIR"),
        ("FIRECRACKER_IMAGE_DIR", None, "FIRECRACKER_IMAGE_DIR"),
        ("FIRECRACKER_ARCHIVE_DIR", None, "FIRECRACKER_ARCHIVE_DIR"),
        (
            "FIRECRACKER_BIN",
            Some("bin/firecracker"),
            "FIRECRACKER_BIN",
        ),
        (
            "FIRECRACKER_STATE_DIR",
            Some("state"),
            "FIRECRACKER_STATE_DIR",
        ),
        (
            "FIRECRACKER_IMAGE_DIR",
            Some("/opt/../etc"),
            "FIRECRACKER_IMAGE_DIR",
        ),
        (
            "FIRECRACKER_ARCHIVE_DIR",
            Some("/var/lib/magnet"),
            "FIRECRACKER_ARCHIVE_DIR",
        ),
        (
            "FIRECRACKER_ARCHIVE_DIR",
            Some("/var/lib/magnet/cold"),
            "FIRECRACKER_ARCHIVE_DIR",
        ),
        ("FIRECRACKER_VCPUS", Some("0"), "FIRECRACKER_VCPUS"),
        ("FIRECRACKER_VCPUS", Some("33"), "FIRECRACKER_VCPUS"),
        ("FIRECRACKER_VCPUS", Some("two"), "FIRECRACKER_VCPUS"),
        ("FIRECRACKER_MEM_MIB", Some("127"), "FIRECRACKER_MEM_MIB"),
        (
            "FIRECRACKER_WORKSPACE_GIB",
            Some("0"),
            "FIRECRACKER_WORKSPACE_GIB",
        ),
        ("FIRECRACKER_NETWORK", Some("yes"), "FIRECRACKER_NETWORK"),
        (
            "FIRECRACKER_NETWORK",
            Some("true"),
            "FIRECRACKER_JAILER_BIN",
        ),
        (
            "FIRECRACKER_JAILER_UID",
            Some("1000"),
            "FIRECRACKER_JAILER_UID",
        ),
        (
            "FIRECRACKER_JAILER_GID",
            Some("1000"),
            "FIRECRACKER_JAILER_GID",
        ),
        ("VM_ISSUER_CA_CERT", None, "VM_ISSUER_CA_CERT"),
        ("VM_ISSUER_CA_CERT", Some("ca.pem"), "VM_ISSUER_CA_CERT"),
        ("VM_ISSUER_CA_KEY", None, "VM_ISSUER_CA_KEY"),
        ("VM_ISSUER_CA_KEY", Some("keys/ca.key"), "VM_ISSUER_CA_KEY"),
        ("COMPUTER_TLS_BUNDLE", None, "COMPUTER_TLS_BUNDLE"),
        (
            "COMPUTER_TLS_BUNDLE",
            Some("bundle.pem"),
            "COMPUTER_TLS_BUNDLE",
        ),
    ];
    for &(key, value, want) in cases {
        let mut env = base_env();
        match value {
            Some(v) => env.insert(key, v.into()),
            None => env.remove(key),
        };
        let got = parse(&env).expect_err(&format!("{key}={value:?} must be rejected"));
        assert_eq!(got.0, want, "{key}={value:?}");
    }
}

#[test]
fn the_jailer_needs_both_ids_as_numbers() {
    for (key, value) in [
        ("FIRECRACKER_JAILER_UID", None),
        ("FIRECRACKER_JAILER_GID", None),
        ("FIRECRACKER_JAILER_UID", Some("-1")),
        ("FIRECRACKER_JAILER_GID", Some("root")),
    ] {
        let mut env = jailed_env();
        match value {
            Some(v) => env.insert(key, String::from(v)),
            None => env.remove(key),
        };
        assert_eq!(parse(&env).unwrap_err().0, key, "{key}={value:?}");
    }
    let mut env = jailed_env();
    env.insert("FIRECRACKER_JAILER_BIN", "jailer".into());
    assert_eq!(parse(&env).unwrap_err().0, "FIRECRACKER_JAILER_BIN");
}

#[test]
fn the_issuer_ca_paths_are_read_as_given() {
    let cfg = parse(&base_env()).unwrap();
    assert_eq!(cfg.issuer.cert, PathBuf::from("/etc/magnet/issuer/ca.pem"));
    assert_eq!(cfg.issuer.key, PathBuf::from("/etc/magnet/issuer/ca.key"));
    assert_eq!(
        cfg.issuer.bundle,
        PathBuf::from("/var/run/magnet/tls/bundle.pem")
    );
}

/// Compose sets the issuer CA paths whichever driver `VM_DRIVER` picks, so the fake ignores them.
#[test]
fn the_fake_driver_ignores_the_issuer_ca_keys() {
    for driver in [None, Some("fake")] {
        let mut env = HashMap::from([
            ("DATABASE_URL", "postgres://x".to_string()),
            ("VM_ISSUER_CA_CERT", "/etc/ca.crt".to_string()),
            ("VM_ISSUER_CA_KEY", "/etc/ca.key".to_string()),
        ]);
        if let Some(d) = driver {
            env.insert("VM_DRIVER", d.into());
        }
        let cfg = Config::from_lookup(|k| env.get(k).cloned()).unwrap();
        assert_eq!(cfg.vm_driver, DriverConfig::Fake, "driver {driver:?}");
    }
}

#[test]
fn explicit_values_override_the_defaults() {
    let mut env = base_env();
    env.insert("FIRECRACKER_VCPUS", "32".into());
    env.insert("FIRECRACKER_MEM_MIB", "128".into());
    env.insert("FIRECRACKER_WORKSPACE_GIB", "1".into());
    env.insert("FIRECRACKER_BOOT_ARGS", "console=ttyS0".into());
    env.insert("FIRECRACKER_ARCHIVE_DIR", "/var/lib/magnet-cold".into());
    let cfg = parse(&env).unwrap();
    assert_eq!((cfg.vcpus, cfg.mem_mib, cfg.workspace_gib), (32, 128, 1));
    assert_eq!(cfg.boot_args, "console=ttyS0");
    assert!(!cfg.archive_dir.starts_with(&cfg.state_dir));
}

#[test]
fn the_object_store_target_defaults_to_the_s3_endpoint() {
    for (endpoint, want) in [
        ("http://minio:9000", "minio:9000"),
        ("http://minio", "minio:80"),
        ("https://s3.example.com/", "s3.example.com:443"),
        ("https://[::1]:9443", "[::1]:9443"),
        ("http://127.0.0.1:9000", "127.0.0.1:9000"),
        // A trailing dot (an absolute DNS name) is fine, as it is for the presigner.
        ("http://minio.:9000", "minio.:9000"),
    ] {
        let mut env = base_env();
        env.insert("SHARED_FILES_S3_ENDPOINT", endpoint.into());
        let cfg = parse(&env).unwrap();
        assert_eq!(cfg.relays.object_store.as_deref(), Some(want), "{endpoint}");
    }
    // The presigner signs against `scheme://authority` only, so a path, query or fragment is
    // refused here too rather than silently dropped.
    for bad in [
        "minio:9000",
        "ftp://minio:21",
        "http://",
        "http://minio:0",
        "http://127.0.0.1:9000/bucket",
        "http://minio:9000//",
        "http://minio:9000?x=1",
        "http://minio:9000#f",
        "http://minio:9000/?",
    ] {
        let mut env = base_env();
        env.insert("SHARED_FILES_S3_ENDPOINT", bad.into());
        assert_eq!(
            parse(&env).unwrap_err().0,
            "SHARED_FILES_S3_ENDPOINT",
            "{bad}"
        );
    }
}

#[test]
fn the_object_store_target_prefers_the_explicit_addr_then_the_public_endpoint() {
    // Both endpoints set with different hosts: the guest dials the public host, so the relay
    // must reach it, not the runtime's internal one.
    let mut env = base_env();
    env.insert("SHARED_FILES_S3_ENDPOINT", "http://minio:9000".into());
    env.insert(
        "SHARED_FILES_S3_PUBLIC_ENDPOINT",
        "https://files.example.com".into(),
    );
    let cfg = parse(&env).unwrap();
    assert_eq!(
        cfg.relays.object_store.as_deref(),
        Some("files.example.com:443"),
        "public endpoint wins over the internal one"
    );
    // The explicit address wins over both.
    env.insert("FIRECRACKER_OBJECT_STORE_ADDR", "10.0.0.7:9000".into());
    let cfg = parse(&env).unwrap();
    assert_eq!(cfg.relays.object_store.as_deref(), Some("10.0.0.7:9000"));
    // The public endpoint alone is enough.
    let mut env = base_env();
    env.insert(
        "SHARED_FILES_S3_PUBLIC_ENDPOINT",
        "http://files.example.com:9000".into(),
    );
    let cfg = parse(&env).unwrap();
    assert_eq!(
        cfg.relays.object_store.as_deref(),
        Some("files.example.com:9000")
    );
    // A malformed public endpoint is named when it stands in for the address.
    env.insert(
        "SHARED_FILES_S3_PUBLIC_ENDPOINT",
        "files.example.com".into(),
    );
    assert_eq!(
        parse(&env).unwrap_err().0,
        "SHARED_FILES_S3_PUBLIC_ENDPOINT"
    );
}

#[test]
fn unspecified_hosts_are_refused_as_relay_targets() {
    for key in [
        "FIRECRACKER_EGRESS_PROXY_ADDR",
        "FIRECRACKER_OBJECT_STORE_ADDR",
    ] {
        for bad in ["0.0.0.0:80", "[::]:80", "[0:0:0:0:0:0:0:0]:4212"] {
            let mut env = base_env();
            env.insert(key, bad.into());
            assert_eq!(parse(&env).unwrap_err().0, key, "{key}={bad}");
        }
    }
    for key in [
        "SHARED_FILES_S3_ENDPOINT",
        "SHARED_FILES_S3_PUBLIC_ENDPOINT",
    ] {
        for bad in ["http://0.0.0.0:9000", "https://[::]:9443"] {
            let mut env = base_env();
            env.insert(key, bad.into());
            assert_eq!(parse(&env).unwrap_err().0, key, "{key}={bad}");
        }
    }
    assert!(!is_host_port("0.0.0.0:80"));
    assert!(!is_host_port("[::]:80"));
}

#[test]
fn malformed_relay_targets_are_refused() {
    for key in [
        "FIRECRACKER_EGRESS_PROXY_ADDR",
        "FIRECRACKER_OBJECT_STORE_ADDR",
    ] {
        for bad in [
            "egress-proxy",
            "egress-proxy:",
            "egress-proxy:0",
            "egress-proxy:65536",
            "egress-proxy:+80",
            ":4212",
            "http://egress-proxy:4212",
            "egress proxy:4212",
            "-egress:4212",
            "a..b:4212",
            "999.1.1.1:4212",
            "::1:4212",
            "[nope]:4212",
            "host/path:4212",
            ".:4212",
            "a..:4212",
        ] {
            let mut env = base_env();
            env.insert(key, bad.into());
            assert_eq!(parse(&env).unwrap_err().0, key, "{key}={bad}");
        }
    }
    for good in [
        "egress-proxy:4212",
        "10.0.0.1:1",
        "[fd00::1]:65535",
        "a.b-c.d:80",
        "minio.:9000",
    ] {
        assert!(is_host_port(good), "{good}");
    }
}

/// A throwaway CA certificate and a private key, both PEM.
fn ca_and_key() -> (String, String) {
    service_kit::test_certs::self_signed_pems()
}

#[test]
fn the_vm_ca_is_optional_and_only_a_single_pem_certificate_is_accepted() {
    assert_eq!(parse(&base_env()).unwrap().issuer.vm_ca_cert, None);

    let dir = tempfile::tempdir().unwrap();
    let (cert, key) = ca_and_key();
    let (unconvertible, _) = ca_with_registered_id_san();
    let cases = [
        (cert.clone(), true),
        (format!("junk\n{cert}"), true),
        (OPENSSL_VM_CA_CERT_PEM.to_string(), true),
        (unconvertible.clone(), false),
        (key.clone(), false),
        (format!("{cert}{key}"), false),
        (format!("{key}{cert}"), false),
        (cert.replace("CERTIFICATE", "PUBLIC KEY"), false),
        ("not pem".to_string(), false),
    ];
    for (n, (content, ok)) in cases.into_iter().enumerate() {
        let file = dir.path().join(format!("ca{n}.pem"));
        std::fs::write(&file, content).unwrap();
        let mut env = base_env();
        env.insert("COMPUTER_VM_CA_CERT", file.display().to_string());
        match parse(&env) {
            Ok(cfg) => assert!(ok && cfg.issuer.vm_ca_cert == Some(file), "case {n}"),
            Err(e) => assert!(!ok && e.0 == "COMPUTER_VM_CA_CERT", "case {n}: {e:?}"),
        }
    }
    let mut env = base_env();
    env.insert("COMPUTER_VM_CA_CERT", "/nonexistent/ca.pem".into());
    assert_eq!(parse(&env).unwrap_err().0, "COMPUTER_VM_CA_CERT");
}

/// A CA whose subject alternative name is a registeredID, a form rcgen 0.13 could not convert.
pub(crate) fn ca_with_registered_id_san() -> (String, rcgen::KeyPair) {
    const OID_SUBJECT_ALT_NAME: &[u64] = &[2, 5, 29, 17];
    // GeneralNames { registeredID 1.2.3.4 }
    let san = vec![0x30, 0x05, 0x88, 0x03, 0x2a, 0x03, 0x04];
    let key = rcgen::KeyPair::generate().unwrap();
    let mut params = CertificateParams::new(vec![]).unwrap();
    params.is_ca = IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    params.custom_extensions = vec![CustomExtension::from_oid_content(OID_SUBJECT_ALT_NAME, san)];
    (params.self_signed(&key).unwrap().pem(), key)
}

/// A self-signed PEM certificate named `cn`, a CA or a leaf, with the key that signed it.
fn pem_cert(cn: &str, is_ca: IsCa) -> (String, rcgen::KeyPair) {
    let key = rcgen::KeyPair::generate().unwrap();
    let mut params = CertificateParams::new(vec![]).unwrap();
    params.is_ca = is_ca;
    params
        .distinguished_name
        .push(rcgen::DnType::CommonName, cn);
    (params.self_signed(&key).unwrap().pem(), key)
}

#[test]
fn the_extra_cas_are_optional_and_only_pem_ca_certificates_are_accepted() {
    assert_eq!(parse(&base_env()).unwrap().issuer.extra_ca_certs, None);

    let ca = || IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    let ((first, key), (second, _)) = (pem_cert("first ca", ca()), pem_cert("second ca", ca()));
    let (leaf, _) = pem_cert("leaf", IsCa::NoCa);
    let (unconvertible, _) = ca_with_registered_id_san();
    let key = key.serialize_pem();
    let cases = [
        (first.clone(), true),
        (OPENSSL_VM_CA_CERT_PEM.to_string(), true),
        (unconvertible.clone(), false),
        (format!("{first}{unconvertible}"), false),
        (format!("{first}{second}"), true),
        (format!("junk\n{first}\nmore junk\n{second}"), true),
        (first.repeat(MAX_EXTRA_CA_CERTS), true),
        (first.repeat(MAX_EXTRA_CA_CERTS + 1), false),
        (key.clone(), false),
        (format!("{first}{key}"), false),
        (format!("{key}{first}"), false),
        (leaf.clone(), false),
        (format!("{first}{leaf}"), false),
        (first.replace("-----END CERTIFICATE-----", ""), false),
        ("not pem".to_string(), false),
        (String::new(), false),
    ];
    let dir = tempfile::tempdir().unwrap();
    for (n, (content, ok)) in cases.into_iter().enumerate() {
        let file = dir.path().join(format!("extra{n}.pem"));
        std::fs::write(&file, content).unwrap();
        let mut env = base_env();
        env.insert("COMPUTER_VM_EXTRA_CA_CERTS", file.display().to_string());
        match parse(&env) {
            Ok(cfg) => assert!(ok && cfg.issuer.extra_ca_certs == Some(file), "case {n}"),
            Err(e) => assert!(
                !ok && e.0 == "COMPUTER_VM_EXTRA_CA_CERTS",
                "case {n}: {e:?}"
            ),
        }
    }
    let mut env = base_env();
    env.insert("COMPUTER_VM_EXTRA_CA_CERTS", "/nonexistent/ca.pem".into());
    assert_eq!(parse(&env).unwrap_err().0, "COMPUTER_VM_EXTRA_CA_CERTS");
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
