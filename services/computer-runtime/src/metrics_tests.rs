use std::time::Duration;

use tonic::codegen::http::{Request, StatusCode};
use tonic::service::{AxumBody, AxumRouter};
use tower::ServiceExt;

use super::*;

fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

#[test]
fn an_observation_lands_in_the_first_bucket_that_holds_it() {
    let m = Metrics::new();
    let s = Series::new(Phase::Driver).how(How::Restore);
    m.observe(s, ms(10)); // on the bound: le="0.01"
    m.observe(s, ms(11)); // le="0.05"
    m.observe(s, Duration::from_secs(121)); // above every bound
    let h = m.get(&s).unwrap();
    assert_eq!(h.buckets[0], 1);
    assert_eq!(h.buckets[1], 1);
    assert_eq!(h.buckets[2..].iter().sum::<u64>(), 0);
    assert_eq!(h.overflow, 1);
    assert_eq!(h.count, 3);
    assert!((h.sum - 121.021).abs() < 1e-9, "{}", h.sum);
    assert!(
        m.get(&Series::new(Phase::Driver)).is_none(),
        "labels make a series"
    );
}

#[test]
fn render_is_prometheus_text_with_cumulative_buckets_in_a_fixed_order() {
    let m = Metrics::new();
    let wake = Series::new(Phase::Wake)
        .how(How::Start)
        .outcome(Outcome::Ok)
        .cold_boot(true);
    // Observed out of order: rendering follows the series order, not arrival.
    m.observe(Series::new(Phase::SetClock).how(How::Start), ms(300));
    m.observe(wake, Duration::from_secs(3));
    m.observe(wake, ms(200));
    let text = m.render();
    let lines: Vec<&str> = text.lines().collect();
    let w = r#"how="start",outcome="ok",cold_boot="true""#;
    let mut want = vec![
        "# HELP computer_runtime_wake_seconds Seconds a VM bring-up took, from its claim to the clock set.".to_string(),
        "# TYPE computer_runtime_wake_seconds histogram".to_string(),
    ];
    let wake_counts = [0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 2];
    for (le, n) in BUCKETS.iter().zip(wake_counts) {
        want.push(format!(
            "computer_runtime_wake_seconds_bucket{{{w},le=\"{le}\"}} {n}"
        ));
    }
    want.push(format!(
        "computer_runtime_wake_seconds_bucket{{{w},le=\"+Inf\"}} 2"
    ));
    want.push(format!("computer_runtime_wake_seconds_sum{{{w}}} 3.2"));
    want.push(format!("computer_runtime_wake_seconds_count{{{w}}} 2"));
    assert_eq!(lines[..want.len()], want[..]);
    let rest = &lines[want.len()..];
    assert_eq!(rest[0], "# HELP computer_runtime_phase_seconds Seconds one step of a VM bring-up or of a desktop took.");
    assert_eq!(rest[1], "# TYPE computer_runtime_phase_seconds histogram");
    let p = r#"phase="set_clock",how="start""#;
    assert_eq!(
        rest[2],
        format!("computer_runtime_phase_seconds_bucket{{{p},le=\"0.01\"}} 0")
    );
    assert_eq!(
        rest[6],
        format!("computer_runtime_phase_seconds_bucket{{{p},le=\"0.5\"}} 1")
    );
    assert_eq!(
        rest[14],
        format!("computer_runtime_phase_seconds_bucket{{{p},le=\"+Inf\"}} 1")
    );
    assert_eq!(
        rest[15],
        format!("computer_runtime_phase_seconds_sum{{{p}}} 0.3")
    );
    assert_eq!(
        rest[16],
        format!("computer_runtime_phase_seconds_count{{{p}}} 1")
    );
    assert_eq!(rest.len(), 17);
    assert_eq!(text, m.render(), "rendering is deterministic");
}

#[test]
fn an_empty_registry_renders_nothing_and_no_series_names_a_vm() {
    assert_eq!(Metrics::new().render(), "");
    let m = Metrics::new();
    m.observe(
        Series::new(Phase::EnsureDesktop).outcome(Outcome::Error),
        ms(1),
    );
    let text = m.render();
    assert!(
        text.contains(r#"{phase="ensure_desktop",outcome="error",le="0.01"} 1"#),
        "{text}"
    );
    for line in text.lines().filter(|l| !l.starts_with('#')) {
        let labels = line.split('{').nth(1).unwrap();
        for key in labels.split(',').map(|kv| kv.split('=').next().unwrap()) {
            assert!(
                ["phase", "how", "outcome", "cold_boot", "le"].contains(&key),
                "{line}"
            );
        }
    }
}

/// The whole of `body`, read frame by frame (no body-util crate in this package).
async fn body_text(body: AxumBody) -> String {
    use tonic::codegen::Body as _;
    let mut body = std::pin::pin!(body);
    let mut bytes = Vec::new();
    while let Some(frame) = std::future::poll_fn(|cx| body.as_mut().poll_frame(cx)).await {
        if let Ok(data) = frame.unwrap().into_data() {
            bytes.extend_from_slice(&data);
        }
    }
    String::from_utf8(bytes).unwrap()
}

#[tokio::test]
async fn the_metrics_route_answers_the_global_registry_beside_health() {
    global().observe(Series::new(Phase::ArchiveFetch), ms(1));
    let app = with_route(AxumRouter::new());
    let res = app
        .oneshot(Request::get(METRICS_PATH).body(AxumBody::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let text = body_text(res.into_body()).await;
    assert!(
        text.contains(r#"computer_runtime_phase_seconds_count{phase="archive_fetch"}"#),
        "{text}"
    );
}
