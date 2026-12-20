use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::{timeout, Instant};

use super::Lifecycle;
use crate::store::VmRow;

pub(super) const REPLAY_PACKAGES_WAIT: Duration = Duration::from_mins(5);
const PAST_THE_WAIT: Duration = Duration::from_hours(30 * 365 * 24);

#[derive(Debug, Clone, Default)]
pub(super) struct ReplayGate(Arc<Mutex<Replays>>);

#[derive(Debug, Default)]
struct Replays {
    due: HashSet<String>,
    running: HashMap<String, watch::Receiver<()>>,
    queued: HashMap<String, VmRow>,
    interrupted: HashSet<String>,
}

impl Replays {
    fn runs(&mut self, vm_id: &str) -> bool {
        self.running.retain(|_, ended| ended.has_changed().is_ok());
        self.running.contains_key(vm_id)
    }
}

impl ReplayGate {
    fn lock(&self) -> MutexGuard<'_, Replays> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn mark_due(&self, vm_id: &str) {
        self.lock().due.insert(vm_id.to_owned());
    }

    pub(super) fn take(&self, vm: &VmRow) -> Option<watch::Sender<()>> {
        let mut replays = self.lock();
        if !replays.due.remove(&vm.id) {
            return None;
        }
        if replays.runs(&vm.id) {
            replays.queued.insert(vm.id.clone(), vm.clone());
            return None;
        }
        replays.interrupted.remove(&vm.id);
        let (done, ended) = watch::channel(());
        replays.running.insert(vm.id.clone(), ended);
        Some(done)
    }

    pub(super) fn interrupt(&self, vm_id: &str) {
        let mut replays = self.lock();
        if replays.runs(vm_id) {
            replays.interrupted.insert(vm_id.to_owned());
        }
    }

    pub(super) fn superseded(&self, vm_id: &str) -> bool {
        let replays = self.lock();
        replays.queued.contains_key(vm_id) || replays.interrupted.contains(vm_id)
    }

    pub(super) fn next(&self, vm_id: &str) -> Option<VmRow> {
        let mut replays = self.lock();
        replays.interrupted.remove(vm_id);
        let next = replays.queued.remove(vm_id);
        if next.is_none() {
            replays.running.remove(vm_id);
        }
        next
    }

    pub(super) fn running(&self, vm_id: &str) -> Option<watch::Receiver<()>> {
        self.lock().running.get(vm_id).cloned()
    }
}

impl Lifecycle {
    pub(super) async fn replay_packages_settled(&self, vm_id: &str) {
        if !self.offering.pending(vm_id) {
            return;
        }
        let began = Instant::now();
        let settled = self.wait_packages(vm_id, Instant::now() + PAST_THE_WAIT);
        let timed_out = timeout(REPLAY_PACKAGES_WAIT, settled).await.is_err();
        let waited_ms = u64::try_from(began.elapsed().as_millis()).unwrap_or(u64::MAX);
        tracing::info!(vm_id = %vm_id, waited_ms, timed_out, "replay waited for package reinstall");
        if timed_out {
            let wait_secs = REPLAY_PACKAGES_WAIT.as_secs();
            tracing::warn!(vm_id = %vm_id, wait_secs, "package reinstall still running: programs replayed anyway");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fmt::Debug;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use serde_json::json;
    use tokio::time::Instant;
    use tracing::field::{Field, Visit};
    use tracing::span;

    use super::REPLAY_PACKAGES_WAIT;
    use crate::clock::FakeClock;
    use crate::desktop::FakeDesktopDriver;
    use crate::driver::FakeDriver;
    use crate::lifecycle::replay_settle::REPLAY_SETTLE;
    use crate::lifecycle::Lifecycle;
    use crate::memory::MemStore;
    use crate::packages::{OfferStatus, PackageStore, PackagesMem};
    use crate::programs::MemPrograms;
    use crate::store::{VmKey, VmRow};
    use crate::vm_programs::{MemVmPrograms, VmProgram, VmProgramStore};

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC0";
    const START: i64 = 1_000_000;
    const WEB: &str = "python3 -m http.server";
    const REINSTALL: Duration = Duration::from_secs(60);
    const HOUR: Duration = Duration::from_secs(3600);
    const QUICK: Duration = Duration::from_secs(5);
    const GAVE_UP: &str = "package reinstall still running: programs replayed anyway";
    const WAITED: &str = "replay waited for package reinstall";

    struct Fx {
        lc: Arc<Lifecycle>,
        desktops: Arc<FakeDesktopDriver>,
        packages: Arc<PackagesMem>,
        vm_programs: Arc<MemVmPrograms>,
    }

    async fn fixture() -> Fx {
        let store = Arc::new(MemStore::new());
        store.add_agent(USER, AGENT);
        let desktops = Arc::new(FakeDesktopDriver::new());
        let packages = Arc::new(PackagesMem::new());
        packages.set_auto_reinstall(USER, true).await.unwrap();
        let vm_programs = Arc::new(MemVmPrograms::new());
        let lc = Lifecycle::new(
            store.clone(),
            Arc::new(FakeDriver::new()),
            Arc::new(FakeClock::new(START)),
            "img-1".into(),
        )
        .with_settings(store.clone())
        .with_desktops(desktops.clone())
        .with_programs(Arc::new(MemPrograms::new(store)))
        .with_vm_programs(vm_programs.clone())
        .with_packages(packages.clone());
        let lc = Arc::new(lc);
        Fx {
            lc,
            desktops,
            packages,
            vm_programs,
        }
    }

    impl Fx {
        async fn booted(&self, approved: &[String]) -> VmKey {
            let key = self.lc.place(USER, AGENT).await.unwrap().key;
            let vm = self.lc.ensure_running(&key).await.unwrap();
            self.lc.programs_replayed(&vm.id).await;
            let row = program(&vm);
            self.vm_programs.record_program(&row).await.unwrap();
            self.packages.approve(USER, AGENT, approved).await.unwrap();
            key
        }

        async fn reset(&self, key: &VmKey) -> (VmRow, Duration) {
            let vm = self.lc.reset(key).await.unwrap();
            let began = Instant::now();
            self.lc.programs_replayed(&vm.id).await;
            (vm, began.elapsed())
        }

        async fn offer_status(&self, vm: &VmRow) -> OfferStatus {
            let offer = self.packages.offer_for_vm(USER, &vm.id).await.unwrap();
            offer.unwrap().status
        }
    }

    fn program(vm: &VmRow) -> VmProgram {
        VmProgram {
            vm_id: vm.id.clone(),
            agent_id: AGENT.into(),
            user_id: USER.into(),
            name: "web".into(),
            command: WEB.into(),
            desktop: false,
            keep_awake_minutes: None,
            args: json!({ "name": "web", "command": WEB }),
            started_by_task_id: TASK.into(),
            decision_id: None,
            restart_count: 0,
            restarts_window_start: None,
        }
    }

    fn web() -> Vec<Vec<String>> {
        vec![vec!["web".to_string(), WEB.to_string()]]
    }

    #[tokio::test(start_paused = true)]
    async fn a_cold_boot_replays_only_once_the_automatic_reinstall_finished() {
        let logged = Logged::default();
        let _default = tracing::subscriber::set_default(logged.clone());
        let f = fixture().await;
        f.desktops.set_reinstall_delay(REINSTALL);
        let key = f.booted(&["htop".into()]).await;
        let (vm, took) = f.reset(&key).await;
        assert_eq!(
            f.offer_status(&vm).await,
            OfferStatus::Done,
            "replayed mid-reinstall"
        );
        assert!(
            took >= REINSTALL + REPLAY_SETTLE && took < REINSTALL + REPLAY_SETTLE + QUICK,
            "{took:?}"
        );
        assert_eq!(f.desktops.replayed_programs(), web());
        assert_waited(&logged, &vm.id, REINSTALL, false);
    }

    #[tokio::test(start_paused = true)]
    async fn past_the_wait_the_replay_runs_logs_it_and_actions_still_wait() {
        let logged = Logged::default();
        let _default = tracing::subscriber::set_default(logged.clone());
        let f = fixture().await;
        f.desktops.set_reinstall_delay(HOUR);
        let key = f.booted(&["htop".into()]).await;
        let (vm, took) = f.reset(&key).await;
        assert!(
            took >= REPLAY_PACKAGES_WAIT + REPLAY_SETTLE
                && took < REPLAY_PACKAGES_WAIT + REPLAY_SETTLE + QUICK,
            "{took:?}"
        );
        assert_eq!(f.desktops.replayed_programs(), web());
        assert_eq!(f.offer_status(&vm).await, OfferStatus::Installing);
        assert!(logged.has(GAVE_UP), "{:?}", logged.0.lock().unwrap());
        assert_waited(&logged, &vm.id, REPLAY_PACKAGES_WAIT, true);
        let began = Instant::now();
        f.lc.wait_packages(&vm.id, began + QUICK).await;
        assert!(
            began.elapsed() >= QUICK,
            "the replay gave the hold up for actions"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn with_no_reinstall_a_cold_boot_replays_at_once() {
        let logged = Logged::default();
        let _default = tracing::subscriber::set_default(logged.clone());
        let f = fixture().await;
        f.desktops.set_reinstall_delay(HOUR);
        let key = f.booted(&[]).await;
        let (_, took) = f.reset(&key).await;
        assert!(
            took >= REPLAY_SETTLE && took < REPLAY_SETTLE + QUICK,
            "{took:?}"
        );
        assert_eq!(f.desktops.replayed_programs(), web());
        assert!(!logged.has(WAITED), "{:?}", logged.0.lock().unwrap());
    }

    fn assert_waited(logged: &Logged, vm_id: &str, at_least: Duration, timed_out: bool) {
        let waits = logged.named(WAITED);
        assert_eq!(waits.len(), 1, "{waits:?}");
        let wait = &waits[0];
        assert_eq!(wait.field("vm_id"), Some(vm_id));
        assert_eq!(
            wait.field("timed_out"),
            Some(timed_out.to_string().as_str())
        );
        let waited = wait
            .field("waited_ms")
            .and_then(|ms| ms.parse::<u128>().ok())
            .unwrap_or_default();
        assert!(waited >= at_least.as_millis(), "waited {waited}ms");
    }

    #[derive(Debug, Clone, Default)]
    struct Line {
        message: String,
        fields: Vec<(String, String)>,
    }

    impl Line {
        fn field(&self, name: &str) -> Option<&str> {
            self.fields
                .iter()
                .find(|(n, _)| n == name)
                .map(|(_, v)| v.as_str())
        }
    }

    impl Visit for Line {
        fn record_debug(&mut self, field: &Field, value: &dyn Debug) {
            if field.name() == "message" {
                self.message = format!("{value:?}");
            } else {
                self.fields
                    .push((field.name().to_owned(), format!("{value:?}")));
            }
        }
    }

    #[derive(Clone, Default)]
    struct Logged(Arc<Mutex<Vec<Line>>>);

    impl Logged {
        fn named(&self, message: &str) -> Vec<Line> {
            self.0
                .lock()
                .unwrap()
                .iter()
                .filter(|l| l.message == message)
                .cloned()
                .collect()
        }

        fn has(&self, message: &str) -> bool {
            !self.named(message).is_empty()
        }
    }

    impl tracing::Subscriber for Logged {
        fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
            true
        }
        fn new_span(&self, _: &span::Attributes<'_>) -> span::Id {
            span::Id::from_u64(1)
        }
        fn record(&self, _: &span::Id, _: &span::Record<'_>) {}
        fn record_follows_from(&self, _: &span::Id, _: &span::Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            let mut line = Line::default();
            event.record(&mut line);
            self.0.lock().unwrap().push(line);
        }
        fn enter(&self, _: &span::Id) {}
        fn exit(&self, _: &span::Id) {}
    }
}
