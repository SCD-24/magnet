use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use computer_runtime::metrics::{How, Metrics, Outcome, Phase, Series};
use futures_util::future::join_all;

use crate::guest::{Desktop, Guest};

const DESKTOPS: usize = 4;
const RESUME_LIMIT: Duration = Duration::from_secs(3);
const RESTORE_LIMIT: Duration = Duration::from_secs(20);
const ANIMATED_PAGE: &str = "data:text/html,<body><script>setInterval(()=>document.body.textContent=Date.now(),50)</script>";
const DRAWS_A_NEW_FRAME: &str = "frame() { import -window root -depth 8 rgb:- | sha256sum; }; \
    empty=$(printf '' | sha256sum); first=$(frame); next=$first; \
    while [ \"$next\" = \"$first\" ]; do next=$(frame); done; \
    [ \"$first\" != \"$empty\" ] && [ \"$next\" != \"$empty\" ]";

struct Took {
    awake: Duration,
    first_frames: Duration,
}

async fn all_draw(guest: &Guest, desktops: &[Desktop]) {
    join_all(desktops.iter().map(|d| guest.sh(d, DRAWS_A_NEW_FRAME))).await;
}

async fn four_animated_desktops() -> (Guest, Vec<Desktop>) {
    let guest = Guest::boot().await;
    let mut desktops = Vec::new();
    for _ in 0..DESKTOPS {
        let desktop = guest.open_desktop().await;
        guest.open_browser(&desktop, ANIMATED_PAGE).await;
        desktops.push(desktop);
    }
    all_draw(&guest, &desktops).await;
    (guest, desktops)
}

async fn timed_wake(guest: &Guest, desktops: &[Desktop]) -> Took {
    let since = Instant::now();
    guest.wake().await;
    let awake = since.elapsed();
    all_draw(guest, desktops).await;
    Took {
        awake,
        first_frames: since.elapsed(),
    }
}

fn evict_from_page_cache(path: &Path) {
    let status = Command::new("dd")
        .arg(format!("if={}", path.display()))
        .args(["iflag=nocache", "count=0", "status=none"])
        .status()
        .expect("dd runs");
    assert!(status.success(), "dd could not evict {}", path.display());
}

fn assert_every_wake_phase(metrics: &Metrics, how: How) {
    let step = |phase| Series::new(phase).how(how);
    for series in [
        step(Phase::Driver).outcome(Outcome::Ok),
        step(Phase::DaemonReady).outcome(Outcome::Ok),
        step(Phase::SetClock),
        step(Phase::Wake).outcome(Outcome::Ok).cold_boot(false),
    ] {
        assert!(
            metrics.get(&series).is_some(),
            "{series:?} is missing from\n{}",
            metrics.render()
        );
    }
}

#[tokio::test]
async fn resume_with_four_desktops_draws_within_3_s() {
    let (guest, desktops) = four_animated_desktops().await;
    guest.pause().await;
    let took = timed_wake(&guest, &desktops).await;
    eprintln!(
        "TIMING resume, {DESKTOPS} desktops: awake {:?}, all desktops drew {:?} (limit {RESUME_LIMIT:?})",
        took.awake, took.first_frames
    );
    assert!(took.first_frames < RESUME_LIMIT);
    assert_every_wake_phase(&guest.metrics, How::Resume);
    guest.stop().await;
}

#[tokio::test]
async fn restore_from_disk_with_four_desktops_draws_within_20_s() {
    let (guest, desktops) = four_animated_desktops().await;
    let layout = guest.hibernate().await;
    for file in [layout.snapshot_vmstate(), layout.snapshot_mem()] {
        evict_from_page_cache(&file);
    }
    let took = timed_wake(&guest, &desktops).await;
    eprintln!(
        "TIMING restore from local disk, page cache evicted, {DESKTOPS} desktops: awake {:?}, \
         all desktops drew {:?} (limit {RESTORE_LIMIT:?})",
        took.awake, took.first_frames
    );
    assert!(took.first_frames < RESTORE_LIMIT);
    assert_every_wake_phase(&guest.metrics, How::Restore);
    eprintln!("{}", guest.metrics.render());
    guest.stop().await;
}
