//! When the development rules are on: exactly with a Guard client, never from
//! an env switch, and the production refusal of `off` beside a Guard URL.

use std::sync::Arc;

use guard_proto::guard::v1::DevEgressMode;

use super::dev_gate::DevGate;
use super::dev_gate_tests::FakeDev;
use super::shadow::GUARD_URL_ENV;
use super::{VmConfig, NODE_ENV, VM_GATE_ALLOW_OFF_ENV, VM_GATE_MODE_ENV};

const GUARD: &str = "https://guard.example.org:4201";

/// Reads the configuration from `pairs` only.
fn config(pairs: &[(&str, &str)]) -> Result<VmConfig, String> {
    let pairs: Vec<(String, String)> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    VmConfig::from_vars(move |key| pairs.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone()))
}

/// A development gate over a fake Guard, as the binary attaches it.
fn guard() -> Arc<dyn DevGate> {
    Arc::new(FakeDev::new(Ok(DevEgressMode::None)).gate())
}

/// `pairs` read, then a Guard client attached as `main.rs` does.
fn with_guard(pairs: &[(&str, &str)]) -> VmConfig {
    let mut cfg = config(pairs).unwrap();
    cfg.attach_dev_gate(guard());
    cfg
}

#[test]
fn on_with_a_guard_client_in_shadow_and_in_enforce() {
    for mode in ["shadow", "enforce"] {
        let cfg = with_guard(&[(VM_GATE_MODE_ENV, mode), (GUARD_URL_ENV, GUARD)]);
        assert!(cfg.dev_rules, "{mode}");
        assert!(cfg.dev_gate.is_some(), "{mode}");
        assert_eq!(cfg.dev_rules_off_reason(), None);
    }
}

#[test]
fn off_with_mode_off_and_off_without_a_guard_client() {
    let cfg = with_guard(&[(VM_GATE_MODE_ENV, "off")]);
    assert!(!cfg.dev_rules);
    assert!(cfg.dev_gate.is_none(), "mode off keeps no Guard client");
    assert_eq!(cfg.dev_rules_off_reason(), Some("gate mode off"));
    let cfg = config(&[(VM_GATE_MODE_ENV, "shadow")]).unwrap();
    assert!(!cfg.dev_rules);
    assert_eq!(cfg.dev_rules_off_reason(), Some("no guard"));
}

#[test]
fn native_development_false_or_true_changes_nothing() {
    for value in ["false", "true"] {
        let switch = ("NATIVE_DEVELOPMENT", value);
        let cfg = config(&[switch]).unwrap();
        assert!(!cfg.dev_rules, "{value}: no Guard URL needed, rules off");
        let on = with_guard(&[switch, (VM_GATE_MODE_ENV, "shadow"), (GUARD_URL_ENV, GUARD)]);
        assert!(on.dev_rules, "{value}");
        let off = with_guard(&[switch, (VM_GATE_MODE_ENV, "off")]);
        assert!(!off.dev_rules, "{value}");
    }
}

#[test]
fn production_off_with_a_guard_url_refuses_to_start_even_with_the_opt_out() {
    for opt_out in [None, Some("1")] {
        let mut pairs = vec![
            (NODE_ENV, "production"),
            (VM_GATE_MODE_ENV, "off"),
            (GUARD_URL_ENV, GUARD),
        ];
        pairs.extend(opt_out.map(|v| (VM_GATE_ALLOW_OFF_ENV, v)));
        let err = config(&pairs).unwrap_err();
        assert!(err.contains("shadow or enforce"), "{err}");
        assert!(err.contains(&format!("remove {GUARD_URL_ENV}")), "{err}");
    }
}

#[test]
fn production_off_without_a_guard_url_and_the_opt_out_starts_with_rules_off() {
    for url in [None, Some(""), Some("  ")] {
        let mut pairs = vec![
            (NODE_ENV, "production"),
            (VM_GATE_MODE_ENV, "off"),
            (VM_GATE_ALLOW_OFF_ENV, "1"),
        ];
        pairs.extend(url.map(|u| (GUARD_URL_ENV, u)));
        let cfg = config(&pairs).unwrap();
        assert!(!cfg.dev_rules, "{url:?}");
        assert_eq!(cfg.dev_rules_off_reason(), Some("gate mode off"));
    }
}

#[test]
fn outside_production_off_with_a_guard_url_starts() {
    for node_env in [None, Some("development")] {
        let mut pairs = vec![(VM_GATE_MODE_ENV, "off"), (GUARD_URL_ENV, GUARD)];
        pairs.extend(node_env.map(|v| (NODE_ENV, v)));
        let cfg = with_guard(&pairs);
        assert!(!cfg.dev_rules, "{node_env:?}");
    }
}
