//! `install_default` sets a process-wide value, so it is tested alone in this binary: the unit
//! tests in `src/` rely on no default being installed.

use rustls::crypto::CryptoProvider;
use rustls::NamedGroup;
use service_kit::tls_provider::install_default;

#[test]
fn install_default_sets_the_hybrid_first_default_and_is_idempotent() {
    assert!(CryptoProvider::get_default().is_none());
    install_default().unwrap();
    // A second call neither panics nor fails.
    install_default().unwrap();
    let default = CryptoProvider::get_default().expect("a default provider is installed");
    assert_eq!(default.kx_groups[0].name(), NamedGroup::X25519MLKEM768);
}
