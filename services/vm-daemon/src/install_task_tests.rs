//! Unit tests of the `install` task outliving its caller.

use std::sync::Arc;

use crate::error::DesktopError;
use crate::install::Installer;
use crate::install_tests::{names, AptHost, CLEAR_LISTS, DPKG, STRIP};

#[tokio::test(start_paused = true)]
async fn dropping_the_caller_mid_install_still_strips_and_holds_the_guard() {
    let host = AptHost::gated_through_strip();
    let installer = Arc::new(Installer::new(host.clone()));
    let caller = tokio::spawn({
        let installer = installer.clone();
        async move { installer.install(&names(&["fuse3"])).await }
    });
    let (apt_started, apt_release) = host.gate.as_ref().unwrap();
    apt_started.notified().await;
    caller.abort();
    assert!(caller.await.unwrap_err().is_cancelled());
    apt_release.notify_one();
    let (strip_started, strip_release) = host.strip_gate.as_ref().unwrap();
    strip_started.notified().await;
    let err = installer.install(&names(&["curl"])).await.unwrap_err();
    assert_eq!(err.to_string(), "install_already_running");
    strip_release.notify_one();
    installer.idle().await;
    assert_eq!(host.inner.lines()[2..], [STRIP, CLEAR_LISTS, DPKG]);
}

#[tokio::test(start_paused = true)]
async fn a_panicking_install_is_an_error_and_frees_the_guard() {
    let host = AptHost::panicking();
    let installer = Installer::new(host.clone());
    let err = installer.install(&names(&["jq"])).await.unwrap_err();
    let DesktopError::Host(e) = err else {
        panic!("{err:?}");
    };
    assert!(e.0.starts_with("install task failed"), "{e}");
    installer.idle().await;
}
