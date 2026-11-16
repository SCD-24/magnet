//! Tests of the registries namespace set-up; the bind is replaced, since the real one needs root.

use std::io;
use std::path::Path;

use super::*;
use crate::host::FakeHost;

const ID: &str = "01arz3ndektsv4rrffq69g5faw";
const NAME: &str = "magnet-reg-01arz3ndektsv4rrffq69g5faw";
const PATH: &str = "/run/netns/magnet-reg-01arz3ndektsv4rrffq69g5faw";

/// A bind that needs no namespace: any free loopback port.
fn loopback_bind(_netns: &Path) -> io::Result<std::net::TcpListener> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

fn failing_bind(_netns: &Path) -> io::Result<std::net::TcpListener> {
    Err(io::Error::from(io::ErrorKind::PermissionDenied))
}

fn create_lines() -> [String; 2] {
    [
        format!("ip netns add {NAME}"),
        format!("ip -n {NAME} link set lo up"),
    ]
}

#[tokio::test]
async fn the_head_is_the_agent_in_upper_case_marked_nocred() {
    let line = b"MAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAW nocred\r\n";
    assert_eq!(head_line(ID), line);
    let head = FixedHead(head_line(ID));
    assert_eq!(head.head(None).await.as_deref(), Some(&line[..]));
}

#[tokio::test]
async fn a_fresh_namespace_is_added_with_loopback_up_and_the_second_call_runs_nothing() {
    let host = FakeHost::new();
    let namespaces = Namespaces::with_bind(loopback_bind);
    assert_eq!(namespaces.ensure(&host, ID).await.unwrap(), PATH);
    assert_eq!(host.lines(), create_lines());
    assert_eq!(namespaces.ensure(&host, ID).await.unwrap(), PATH);
    assert_eq!(
        host.lines(),
        create_lines(),
        "the second call ran a command"
    );
}

#[tokio::test]
async fn an_existing_namespace_is_deleted_and_created_again() {
    let host = FakeHost::new();
    host.add_path(PATH);
    let namespaces = Namespaces::with_bind(loopback_bind);
    assert_eq!(namespaces.ensure(&host, ID).await.unwrap(), PATH);
    let [add, lo_up] = create_lines();
    assert_eq!(
        host.lines(),
        [format!("ip netns delete {NAME}"), add, lo_up]
    );
}

#[tokio::test]
async fn a_failed_bind_leaves_the_agent_not_set_up() {
    let host = FakeHost::new();
    let namespaces = Namespaces::with_bind(failing_bind);
    let err = namespaces.ensure(&host, ID).await.unwrap_err();
    assert!(matches!(err, DesktopError::Host(_)), "{err:?}");
    assert_eq!(host.lines(), create_lines());
    namespaces.ensure(&host, ID).await.unwrap_err();
    assert_eq!(host.lines(), [create_lines(), create_lines()].concat());
}

#[tokio::test]
async fn a_failed_command_leaves_the_agent_not_set_up() {
    let host = FakeHost::new();
    host.reply("ip netns add", 1, "");
    let namespaces = Namespaces::with_bind(loopback_bind);
    let err = namespaces.ensure(&host, ID).await.unwrap_err();
    assert!(matches!(err, DesktopError::CommandFailed { .. }), "{err:?}");
    host.reply("ip netns add", 0, "");
    assert_eq!(namespaces.ensure(&host, ID).await.unwrap(), PATH);
}
