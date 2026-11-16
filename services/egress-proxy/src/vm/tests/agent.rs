//! Agent line after the preamble: `read_vm_head` and its replay of non-agent bytes.

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::decision;
use crate::vm::preamble::{read_vm_head, PreambleError, VmHead};

const ULID: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PRE: &str = "MAGNET-VM 2 VM01 u1\r\n";

/// Reads the head after `PRE` + `after`; returns it and the bytes left for HTTP.
async fn head_of(after: &str) -> Result<(VmHead, String), PreambleError> {
    let (mut c, s) = tokio::io::duplex(256);
    c.write_all(format!("{PRE}{after}").as_bytes())
        .await
        .unwrap();
    drop(c);
    let (head, mut rest) = read_vm_head(s, Duration::from_secs(5)).await?;
    let mut tail = String::new();
    rest.read_to_string(&mut tail).await.unwrap();
    Ok((head, tail))
}

#[tokio::test]
async fn agent_line_names_the_agent_and_leaves_http_intact() {
    let (head, tail) = head_of(&format!("MAGNET-AGENT {ULID}\r\nGET / HTTP/1.1\r\n"))
        .await
        .unwrap();
    assert_eq!(
        (head.vm_id.as_str(), head.user_id.as_deref()),
        ("VM01", Some("u1"))
    );
    assert_eq!((head.agent_id.as_deref(), head.system), (Some(ULID), false));
    assert_eq!(tail, "GET / HTTP/1.1\r\n");
}

#[tokio::test]
async fn nocred_suffix_sets_nocred_and_leaves_http_intact() {
    let (head, tail) = head_of(&format!("MAGNET-AGENT {ULID} nocred\r\nGET / HTTP/1.1\r\n"))
        .await
        .unwrap();
    assert_eq!((head.agent_id.as_deref(), head.system), (Some(ULID), false));
    assert!(head.nocred);
    assert_eq!(tail, "GET / HTTP/1.1\r\n");
    let (plain, _) = head_of(&format!("MAGNET-AGENT {ULID}\r\n")).await.unwrap();
    assert!(!plain.nocred);
    let (system, _) = head_of("MAGNET-AGENT system\r\n").await.unwrap();
    assert!(!system.nocred);
}

#[tokio::test]
async fn any_other_suffix_and_system_nocred_are_malformed() {
    for suffix in [
        " other",
        "  nocred",
        " nocred x",
        " nocred ",
        " NOCRED",
        "nocred",
    ] {
        let line = format!("MAGNET-AGENT {ULID}{suffix}\r\n");
        let err = head_of(&line).await.unwrap_err();
        assert_eq!(err, PreambleError::Malformed, "{line:?}");
    }
    let err = head_of("MAGNET-AGENT system nocred\r\n").await.unwrap_err();
    assert_eq!(err, PreambleError::Malformed);
}

#[tokio::test]
async fn system_marker_never_lands_in_agent_id() {
    let (head, tail) = head_of("MAGNET-AGENT system\r\nGET /").await.unwrap();
    assert_eq!((head.agent_id, head.system), (None, true));
    assert_eq!(tail, "GET /");
}

#[tokio::test]
async fn absent_agent_line_replays_every_byte() {
    for after in [
        "GET / HTTP/1.1\r\n",
        "MKCOL /x HTTP/1.1\r\n",
        "MAGNET-AGEN",
        "",
    ] {
        let (head, tail) = head_of(after).await.unwrap();
        assert_eq!((head.agent_id, head.system), (None, false), "{after:?}");
        assert_eq!(tail, after);
    }
}

#[tokio::test]
async fn malformed_or_long_agent_line_is_refused() {
    let long = format!("MAGNET-AGENT {}\r\n", "A".repeat(80));
    let flood = format!("MAGNET-AGENT {}", "A".repeat(80));
    let bad = [
        "MAGNET-AGENT\r\n",
        "MAGNET-AGENT \r\n",
        "MAGNET-AGENT System\r\n",
        "MAGNET-AGENT system x\r\n",
        "MAGNET-AGENTX\r\n",
        "MAGNET-AGENT 01ARZ3\r\n",
        "MAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAVV\r\n",
        "MAGNET-AGENT 01arz3ndektsv4rrffq69g5fav\r\n",
        "MAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAU\r\n",
        "MAGNET-AGENT 01ARZ",
        long.as_str(),
        flood.as_str(),
    ];
    for after in bad {
        let err = head_of(after).await.unwrap_err();
        assert_eq!(err.reason(), decision::VM_PREAMBLE_INVALID, "{after:?}");
    }
    assert_eq!(head_of(&long).await.unwrap_err(), PreambleError::Malformed);
}

#[tokio::test(start_paused = true)]
async fn silent_client_gets_silent_at_the_limit_with_nothing_written() {
    let (mut c, s) = tokio::io::duplex(256);
    c.write_all(PRE.as_bytes()).await.unwrap();
    let start = tokio::time::Instant::now();
    let got = read_vm_head(s, Duration::from_secs(5))
        .await
        .map(|(h, _)| h);
    assert_eq!(got.unwrap_err(), PreambleError::Silent);
    assert_eq!(start.elapsed(), Duration::from_secs(5));
    let mut wire = Vec::new();
    c.read_to_end(&mut wire).await.unwrap();
    assert_eq!(wire, Vec::<u8>::new());
}

#[tokio::test(start_paused = true)]
async fn late_first_byte_reports_the_wait_so_hyper_gets_only_the_rest() {
    let (mut c, s) = tokio::io::duplex(256);
    c.write_all(PRE.as_bytes()).await.unwrap();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        c.write_all(b"G").await.unwrap();
        std::future::pending::<()>().await;
    });
    let (_, rest) = read_vm_head(s, Duration::from_secs(5)).await.unwrap();
    assert_eq!(rest.waited(), Duration::from_secs(3));
}
