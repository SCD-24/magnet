//! Holding an agent action until the package check and automatic reinstall after a bring-up
//! have settled. Each VM has at most one hold, taken when its check starts and kept through
//! the automatic reinstall that check starts; an action waits for it to drop, never past its
//! deadline. A wait that runs out marks the hold given up, so later actions do not wait again.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::{timeout_at, Instant};

use crate::lifecycle::Lifecycle;

/// One VM's hold as the gate keeps it.
#[derive(Debug)]
struct Entry {
    /// Closes when the hold drops; nothing is ever sent on it.
    done: watch::Receiver<()>,
    /// Whether a waiter ran out of time on this hold.
    given_up: bool,
}

/// The VMs with a package check, or the automatic reinstall it started, in flight, so each VM
/// has at most one at a time and actions can wait for it.
#[derive(Debug, Clone, Default)]
pub(crate) struct OfferGate(Arc<Mutex<HashMap<String, Entry>>>);

/// The gate's hold on one VM; dropping it (also on a panic or a cancelled task) lets the VM's
/// next check in and releases every action waiting on it.
pub(crate) struct OfferHold {
    gate: OfferGate,
    vm_id: String,
    /// Dropped after the entry is removed, which closes every waiter's receiver.
    _done: watch::Sender<()>,
}

impl Drop for OfferHold {
    fn drop(&mut self) {
        if let Ok(mut vms) = self.gate.0.lock() {
            vms.remove(&self.vm_id);
        }
    }
}

impl OfferGate {
    /// Holds `vm_id`; `None` while another check holds it.
    pub(super) fn hold(&self, vm_id: &str) -> Option<OfferHold> {
        let mut vms = self.0.lock().ok()?;
        if vms.contains_key(vm_id) {
            return None;
        }
        let (done, rx) = watch::channel(());
        let entry = Entry {
            done: rx,
            given_up: false,
        };
        vms.insert(vm_id.to_owned(), entry);
        Some(OfferHold {
            gate: self.clone(),
            vm_id: vm_id.to_owned(),
            _done: done,
        })
    }

    /// Whether a wait on `vm_id` would wait for a hold: one is in flight and no waiter gave up.
    pub(crate) fn pending(&self, vm_id: &str) -> bool {
        self.waiter(vm_id).is_some()
    }

    /// Waits until the hold on `vm_id` drops or `deadline` passes; at once when there is no
    /// hold or a waiter already gave up on it. Running out of time gives the hold up.
    async fn settle(&self, vm_id: &str, deadline: Instant) {
        let Some(mut done) = self.waiter(vm_id) else {
            return;
        };
        if timeout_at(deadline, done.changed()).await.is_err() {
            tracing::warn!(vm_id = %vm_id, "package reinstall still running: action proceeds");
            self.give_up(vm_id, &done);
        }
    }

    /// A receiver on `vm_id`'s hold, unless there is none or it was given up.
    fn waiter(&self, vm_id: &str) -> Option<watch::Receiver<()>> {
        let vms = self.0.lock().ok()?;
        let entry = vms.get(vm_id).filter(|e| !e.given_up)?;
        Some(entry.done.clone())
    }

    /// Marks `vm_id`'s hold given up, if it is still the one `done` waited on.
    fn give_up(&self, vm_id: &str, done: &watch::Receiver<()>) {
        let Ok(mut vms) = self.0.lock() else {
            return;
        };
        if let Some(entry) = vms.get_mut(vm_id).filter(|e| e.done.same_channel(done)) {
            entry.given_up = true;
        }
    }
}

impl Lifecycle {
    /// When an action that arrives now stops waiting: `claim_timeout` from now, the budget its
    /// VM wait and its package wait share.
    pub(crate) fn claim_deadline(&self) -> Instant {
        let budget = Duration::from_secs(u64::try_from(self.claim_timeout).unwrap_or(0));
        Instant::now() + budget
    }

    /// Waits, until `deadline` at most, for the package check of `vm_id` and the automatic
    /// reinstall it started to end; at once when none is in flight.
    pub(crate) async fn wait_packages(&self, vm_id: &str, deadline: Instant) {
        self.offering.settle(vm_id, deadline).await;
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use serde_json::{json, Value};
    use token_verify::input::input_of;
    use tokio::time::Instant;
    use tonic::Status;

    use crate::clock::FakeClock;
    use crate::control::{Action, LockStore, MemLockStore};
    use crate::desktop::FakeDesktopDriver;
    use crate::driver::FakeDriver;
    use crate::execute::{ActionRequest, ActionStore, Decision, MemActions, Outcome};
    use crate::lifecycle::Lifecycle;
    use crate::memory::MemStore;
    use crate::packages::{OfferStatus, PackageStore, PackagesMem};
    use crate::store::VmKey;

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const FIRST: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC0";
    const SECOND: &str = "01ARZ3NDEKTSV4RRFFQ69G5FC1";
    const START: i64 = 1_000_000;
    const EXEC: &str = "computer@1:exec";
    const LIST: &str = "computer@1:list_programs";
    /// An automatic reinstall that takes a minute (virtual time).
    const REINSTALL: Duration = Duration::from_secs(60);
    /// A reinstall far longer than the claim timeout (virtual time).
    const HOUR: Duration = Duration::from_secs(3600);
    /// The default claim timeout, the action's whole wait budget.
    const BUDGET: Duration = Duration::from_secs(300);
    /// Longer than a bring-up and a quick check take (virtual time).
    const QUICK: Duration = Duration::from_secs(5);

    struct Fx {
        lc: Arc<Lifecycle>,
        desktops: Arc<FakeDesktopDriver>,
        packages: Arc<PackagesMem>,
    }

    /// A lifecycle that executes actions, with `htop` approved and the switch `auto`.
    async fn fixture(auto: bool) -> Fx {
        let store = Arc::new(MemStore::new());
        store.add_agent(USER, AGENT);
        let desktops = Arc::new(FakeDesktopDriver::new());
        let actions = Arc::new(MemActions::new());
        for id in [FIRST, SECOND] {
            actions.add_decision(
                USER,
                id,
                Decision {
                    superseded: false,
                    reason: None,
                },
            );
        }
        let locks = Arc::new(MemLockStore::new());
        locks.add_agent(USER, AGENT);
        let packages = Arc::new(PackagesMem::new());
        packages
            .approve(USER, AGENT, &["htop".into()])
            .await
            .unwrap();
        packages.set_auto_reinstall(USER, auto).await.unwrap();
        let lc = Lifecycle::new(
            store.clone(),
            Arc::new(FakeDriver::new()),
            Arc::new(FakeClock::new(START)),
            "img-1".into(),
        )
        .with_settings(store)
        .with_desktops(desktops.clone())
        .with_locks(locks as Arc<dyn LockStore>)
        .with_actions(actions as Arc<dyn ActionStore>)
        .with_packages(packages.clone());
        Fx {
            lc: Arc::new(lc),
            desktops,
            packages,
        }
    }

    fn request(decision: &str, tool_ref: &str) -> ActionRequest {
        ActionRequest {
            decision_id: decision.into(),
            request_id: String::new(),
            task_id: String::new(),
            user_id: USER.into(),
            agent_id: AGENT.into(),
            tool_ref: tool_ref.into(),
            action_hash: [0; 32],
            token_expired: false,
            execution_token: String::new(),
            arguments: Vec::new(),
            destination: String::new(),
            credential_handle: String::new(),
        }
    }

    fn arguments(tool_ref: &str) -> Value {
        if tool_ref == EXEC {
            json!({ "command": "dpkg -s htop", "timeout_s": 30 })
        } else {
            json!({})
        }
    }

    /// Runs `tool_ref` under `decision`; its outcome and how long it took.
    async fn act(lc: &Arc<Lifecycle>, decision: &str, tool_ref: &str) -> (Outcome, Duration) {
        let input = input_of(tool_ref, &arguments(tool_ref)).unwrap();
        let began = Instant::now();
        let done: Result<Outcome, Status> = lc
            .execute_action(&request(decision, tool_ref), &input)
            .await;
        (done.unwrap(), began.elapsed())
    }

    impl Fx {
        async fn key(&self) -> VmKey {
            self.lc.place(USER, AGENT).await.unwrap().key
        }

        async fn offer_status(&self) -> OfferStatus {
            let vm = self.lc.store.get(&self.key().await).await.unwrap().unwrap();
            let offer = self.packages.offer_for_vm(USER, &vm.id).await.unwrap();
            offer.unwrap().status
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_action_after_a_cold_boot_waits_for_the_automatic_reinstall() {
        let f = fixture(true).await;
        f.desktops.set_reinstall_delay(REINSTALL);
        let (_, took) = act(&f.lc, FIRST, EXEC).await;
        assert_eq!(f.desktops.reinstalls(), vec![vec!["htop".to_string()]]);
        assert!(took >= REINSTALL, "the action ran before the reinstall");
        assert!(took < BUDGET);
        assert_eq!(f.offer_status().await, OfferStatus::Done);
    }

    #[tokio::test(start_paused = true)]
    async fn with_auto_off_an_action_waits_only_for_the_check() {
        let f = fixture(false).await;
        f.desktops.set_check_delay(QUICK);
        f.desktops.set_reinstall_delay(HOUR);
        let (_, took) = act(&f.lc, FIRST, EXEC).await;
        assert!(took >= QUICK, "the action ran before the check");
        assert!(took < QUICK * 2);
        assert_eq!(f.desktops.package_checks().len(), 1);
        assert_eq!(f.offer_status().await, OfferStatus::Pending);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_automatic_reinstall_lets_the_action_run() {
        let f = fixture(true).await;
        f.desktops.set_reinstall_delay(REINSTALL);
        f.desktops.fail_on("reinstall_packages");
        let (outcome, took) = act(&f.lc, FIRST, EXEC).await;
        assert!(matches!(outcome, Outcome::Executed(_)));
        assert!(took >= REINSTALL && took < BUDGET);
        assert_eq!(f.offer_status().await, OfferStatus::Done);
    }

    #[tokio::test(start_paused = true)]
    async fn a_wait_past_the_budget_runs_the_action_and_later_ones_do_not_wait() {
        let f = fixture(true).await;
        f.desktops.set_reinstall_delay(HOUR);
        let (outcome, took) = act(&f.lc, FIRST, EXEC).await;
        assert!(matches!(outcome, Outcome::Executed(_)));
        assert!(took + QUICK >= BUDGET && took <= BUDGET + QUICK);
        let (_, took) = act(&f.lc, SECOND, EXEC).await;
        assert!(took < QUICK, "the second action waited again");
        assert_eq!(f.offer_status().await, OfferStatus::Installing);
    }

    #[tokio::test(start_paused = true)]
    async fn two_actions_arriving_together_are_released_together() {
        let f = fixture(true).await;
        f.desktops.set_reinstall_delay(REINSTALL);
        let began = Instant::now();
        let first = tokio::spawn({
            let lc = f.lc.clone();
            async move { act(&lc, FIRST, EXEC).await.1 }
        });
        let second = tokio::spawn({
            let lc = f.lc.clone();
            async move { act(&lc, SECOND, EXEC).await.1 }
        });
        let (first, second) = (first.await.unwrap(), second.await.unwrap());
        assert!(first >= REINSTALL && second >= REINSTALL);
        assert!(began.elapsed() < REINSTALL + QUICK);
        assert_eq!(f.desktops.inputs().len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn the_live_view_does_not_wait_for_the_reinstall() {
        let f = fixture(true).await;
        f.desktops.set_reinstall_delay(HOUR);
        let began = Instant::now();
        f.lc.wake_detached(f.key().await).await.unwrap();
        f.lc.open_stream(&f.key().await, AGENT).await.unwrap();
        assert!(began.elapsed() < QUICK, "the live view waited");
        assert_eq!(f.offer_status().await, OfferStatus::Installing);
    }

    #[tokio::test(start_paused = true)]
    async fn a_control_free_action_during_a_hold_does_not_wait() {
        let f = fixture(true).await;
        f.desktops.set_reinstall_delay(HOUR);
        f.lc.wake_detached(f.key().await).await.unwrap();
        let control = &f.lc.control;
        control
            .apply(USER, AGENT, Action::TakeOver, None)
            .await
            .unwrap();
        let (outcome, took) = act(&f.lc, FIRST, LIST).await;
        assert!(matches!(outcome, Outcome::Executed(_)));
        assert!(took < QUICK, "a control-free action waited during a hold");
    }
}
