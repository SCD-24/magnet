//! The launcher seam: the few steps of running a VM that belong to one hypervisor.
//!
//! [`VmLauncher`] holds what only the hypervisor can do: prepare the host for a VM, start the
//! hypervisor process, find the ones a previous runtime left, release the host resources of a
//! VM, and clean up after an abandoned operation. What it starts is a [`VmHandle`], the
//! running hypervisor process of one VM: configure and start the guest, pause and resume it,
//! snapshot it, load a snapshot, kill it. Everything else the driver does (the per-VM lock, the
//! layout of the VM's files, the volume and its growth, the shared disk, the identity and config
//! drive, the archive, the relays and the stamp they write, and the order of all of it) is shared
//! logic that calls the launcher; [`super::firecracker::launcher::FirecrackerLauncher`] is the
//! first implementation.
//!
//! Security rules every launcher keeps (see [`super::transport`] for the guest link):
//! 1. The guest has no network interface: its only way out is the vsock ports.
//! 2. One listener per VM per port: [`VmLauncher::start_relays`] is the only way a relay listens,
//!    through the launcher's [`GuestTransport`](super::transport::GuestTransport).
//! 3. The stamp comes from the host's record of the VM: [`bind_relays`] reads the owner the
//!    driver recorded ([`VmLayout::owner_file`]); a launcher and a guest never supply it.
//! 4. Listeners die with the VM: relays belong to the [`VmHandle`] and stop when it is dropped.
//! 5. No shared folders or clipboard: the guest's only host files are the attached disks.
//!
//! The host programs that copy, build, check and grow disk images (`cp --reflink`, `mkfs.ext4`,
//! `e2fsck`, `resize2fs`) are not the launcher's: the shared code calls them through
//! [`super::host_tools::HostTools`].
//!
//! What this seam does not yet cover: [`VmLayout`] and `FirecrackerConfig` are still the
//! per-VM paths and settings of every launcher.

use std::fmt::Debug;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;

use super::config::RelayTargets;
use super::firecracker::files::remove_now;
use super::firecracker::layout::{validate_owner_id, VmLayout};
use super::relay::{self, RelayRoute, Relays};
use super::transport::EGRESS_PROXY_PORT;
use super::{DriverError, VmmState};

/// The machine a guest is booted with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Machine {
    /// Guest vCPUs.
    pub vcpus: u8,
    /// Guest memory in MiB.
    pub mem_mib: u32,
}

/// Asks whether a VM's hypervisor answers its control channel.
#[async_trait]
pub trait Probe: Send + Sync + 'static {
    /// Whether the hypervisor answers now.
    async fn responds(&self) -> bool;
}

/// The running hypervisor process of one VM, owning the VM's relays. Dropping it stops the
/// relays; it does not stop the hypervisor (see [`VmHandle::kill`]).
#[async_trait]
pub trait VmHandle: Send + Sync + Debug + 'static {
    /// The hypervisor's process id, when it has one.
    fn pid(&self) -> Option<u32>;

    /// The guest-to-host relays of this VM.
    fn relays(&self) -> &Relays;

    /// Signals the hypervisor to die at once, without waiting.
    fn kill(&mut self);

    /// Kills the hypervisor and waits up to `bound` for it to be gone.
    async fn terminate(self: Box<Self>, bound: Duration) -> Result<(), DriverError>;

    /// Records the process in `layout`'s VM files and waits until its control channel answers.
    /// Called right after [`VmLauncher::spawn`], once the operation's guard holds the handle,
    /// so an abandoned wait kills it. The guest does not run yet.
    async fn ready(&mut self, layout: &VmLayout) -> Result<(), DriverError>;

    /// A cheap, owned way to ask whether the control channel answers, usable without holding
    /// the handle (the driver keeps handles in a registry it must not hold across an await).
    fn probe(&self) -> Box<dyn Probe>;

    /// Configures the machine with the VM's disks (root `vda`, workspace `vdb`, read-only
    /// config `vdc`, shared `vdd`, in this order) and the vsock device, and no network
    /// interface, then starts the guest.
    async fn boot(&self, layout: &VmLayout, machine: Machine) -> Result<(), DriverError>;

    /// Loads the snapshot at [`VmLayout::snapshot_dir`] into this fresh hypervisor, paused:
    /// the guest does not run until [`VmHandle::set_paused`] with `false`.
    async fn load_snapshot(&self, layout: &VmLayout) -> Result<(), DriverError>;

    /// Pauses or resumes the guest.
    async fn set_paused(&self, paused: bool) -> Result<(), DriverError>;

    /// Writes the paused guest's state to `vmstate` and its memory to `mem` (paths in the
    /// VM's snapshot directory).
    async fn snapshot(
        &self,
        layout: &VmLayout,
        vmstate: &Path,
        mem: &Path,
    ) -> Result<(), DriverError>;
}

/// The hypervisor-specific steps of a driver.
#[async_trait]
pub trait VmLauncher: Send + Sync + Debug + 'static {
    /// Refuses a guest of `mem_mib` MiB the host has no memory for.
    fn check_host_memory(&self, mem_mib: u32) -> Result<(), DriverError>;

    /// Hands `path` (a file or directory under the VM's files) to the user the hypervisor runs
    /// as. A no-op when it runs as the runtime's own user.
    fn own(&self, path: &Path) -> Result<(), DriverError>;

    /// Readies the host for a hypervisor of the VM: its isolation (for Firecracker: the empty
    /// network namespace) and a clean run directory, leftovers of an earlier one removed. Runs
    /// before the relays are bound, which it must not remove.
    async fn prepare(&self, layout: &VmLayout) -> Result<(), DriverError>;

    /// The targets of the guest-to-host relays this launcher's VMs get.
    fn relay_targets(&self) -> &RelayTargets;

    /// Starts one listener per route for `vm_id` through the launcher's transport, replacing
    /// what an earlier one left. `owner` is the stamp's owner for the egress relay. Must run
    /// inside a tokio runtime. On `Err` the relays already bound stop. Callers go through
    /// [`bind_relays`], which reads the owner from the host's record. An implementation hands
    /// the arguments to [`relay::bind`], which refuses an invalid `vm_id` or `owner` and any port
    /// outside [`RELAY_PORTS`](super::transport::RELAY_PORTS) before it listens on anything.
    fn start_relays(
        &self,
        vm_id: &str,
        owner: Option<&str>,
        routes: Vec<RelayRoute>,
    ) -> Result<Relays, DriverError>;

    /// Starts the hypervisor process for the VM, owning `relays`. The guest does not run, and
    /// the control channel need not answer yet ([`VmHandle::ready`]). Callers go through
    /// [`launch`].
    async fn spawn(
        &self,
        layout: &VmLayout,
        relays: Relays,
    ) -> Result<Box<dyn VmHandle>, DriverError>;

    /// Deletes what a VM without a hypervisor must not keep: the isolation [`Self::prepare`]
    /// made, the sockets, the pid record. Missing ones are not errors.
    async fn release(&self, layout: &VmLayout) -> Result<(), DriverError>;

    /// The files [`Self::release`] removes, which an [`OpGuard`] dropped before any hypervisor
    /// was held removes too.
    fn leftovers(&self, layout: &VmLayout) -> Vec<PathBuf>;

    /// The rest of [`Self::release`] for such a guard (the isolation): it runs in a destructor,
    /// so it blocks, and it logs failures instead of returning them.
    fn abandon(&self, layout: &VmLayout);

    /// Whether a hypervisor of the VM that this runtime does not hold is alive and answering:
    /// an operation in flight.
    fn in_flight(&self, layout: &VmLayout) -> bool;

    /// The ids of the VMs the host holds files for, which a previous runtime may have left a
    /// hypervisor running for.
    fn known_vms(&self) -> Result<Vec<String>, DriverError>;

    /// Finds the hypervisor a previous runtime left for the VM. `Some` adopts it, running or
    /// paused. `None` when there is none, or when it was killed and released. An `Err` leaves
    /// the VM as it was.
    async fn reconcile(
        &self,
        layout: &VmLayout,
    ) -> Result<Option<(Box<dyn VmHandle>, VmmState)>, DriverError>;
}

/// Prepares the host and starts the hypervisor of the VM into `guard`, with its relays bound
/// before it exists: [`VmLauncher::prepare`], then the relays ([`bind_relays`]), then
/// [`VmLauncher::spawn`]; the guard holds the handle from the spawn on, and the call returns
/// when the control channel answers. The guest does not run.
///
/// # Errors
/// Any step's error. The guard cleans up an abandoned or failed call.
pub async fn launch(
    launcher: &dyn VmLauncher,
    guard: &mut OpGuard,
    layout: &VmLayout,
) -> Result<(), DriverError> {
    launcher.prepare(layout).await?;
    let relays = bind_relays(launcher, layout)?;
    let vmm = launcher.spawn(layout, relays).await?;
    guard.set_vmm(vmm).ready(layout).await
}

/// Binds the relays of the VM of `layout` for each guest-to-host port with a target in
/// `targets`, through `launcher`. The owner of the stamp is read from the host's record of the
/// VM ([`VmLayout::owner_file`]), never from the guest. Boot, restore and adoption all come
/// through here, so the egress relay dials over mTLS on each of them.
///
/// # Errors
/// A relay that cannot listen. The relays already bound stop.
pub fn bind_relays(launcher: &dyn VmLauncher, layout: &VmLayout) -> Result<Relays, DriverError> {
    let targets = launcher.relay_targets();
    let routes: Vec<RelayRoute> = targets
        .by_port()
        .into_iter()
        .map(|(port, target)| RelayRoute::new(port, target, targets.egress_proxy.as_ref()))
        .collect();
    let owner = routes
        .iter()
        .any(|r| r.port == EGRESS_PROXY_PORT)
        .then(|| owner_of(layout))
        .flatten();
    launcher.start_relays(layout.vm_id(), owner.as_deref(), routes)
}

/// The owner recorded in [`VmLayout::owner_file`], for the version 2 attribution line; `None`,
/// after a warning, when it is missing, invalid, or would make the line longer than
/// [`relay::MAX_PREAMBLE_LINE`] (the relay then writes version 1: a VM is never failed over it).
fn owner_of(layout: &VmLayout) -> Option<String> {
    let owner = read_owner(layout);
    if let Err(reason) = &owner {
        tracing::warn!(
            vm_id = layout.vm_id(),
            reason,
            "owner not known; relay writes preamble v1"
        );
    }
    owner.ok()
}

fn read_owner(layout: &VmLayout) -> Result<String, String> {
    let path = layout.owner_file();
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let owner = validate_owner_id(&text).map_err(|e| e.to_string())?;
    relay::check_owner(layout.vm_id(), owner)?;
    Ok(owner.to_string())
}

/// Undoes a driver operation that did not finish. Unless [`OpGuard::disarm`]ed, dropping it
/// SIGKILLs the hypervisor it holds (without waiting), stops that VM's relays (dropping it) and
/// removes the temp files it tracks (synchronously, best effort, logged). Once it has held a
/// hypervisor, the VM's sockets (relay sockets included), pidfile and isolation are kept: that
/// hypervisor may still be exiting, and the next operation's `reconcile` kills and waits for it
/// before releasing them. Without one, the guard removes them too
/// ([`VmLauncher::leftovers`], [`VmLauncher::abandon`]).
#[derive(Debug)]
pub struct OpGuard {
    layout: VmLayout,
    launcher: Arc<dyn VmLauncher>,
    vmm: Option<Box<dyn VmHandle>>,
    held: bool,
    temp: Vec<PathBuf>,
    armed: bool,
}

impl OpGuard {
    /// An armed guard for one operation on `layout`'s VM, cleaning up through `launcher`.
    /// Dropped while armed, it drops the hypervisor it holds, stopping its relays.
    #[must_use]
    pub fn new(layout: VmLayout, launcher: Arc<dyn VmLauncher>) -> Self {
        Self {
            layout,
            launcher,
            vmm: None,
            held: false,
            temp: Vec::new(),
            armed: true,
        }
    }

    /// Takes ownership of `vmm`, killing any hypervisor held before.
    pub fn set_vmm(&mut self, vmm: Box<dyn VmHandle>) -> &mut Box<dyn VmHandle> {
        if let Some(mut old) = self.vmm.take() {
            old.kill();
        }
        self.held = true;
        self.vmm.insert(vmm)
    }

    /// The hypervisor held, if any.
    pub fn vmm_mut(&mut self) -> Option<&mut Box<dyn VmHandle>> {
        self.vmm.as_mut()
    }

    /// Hands the hypervisor back; the guard no longer kills it, and still keeps its resources
    /// if dropped.
    pub fn take_vmm(&mut self) -> Option<Box<dyn VmHandle>> {
        self.vmm.take()
    }

    /// Deletes `path` (file or directory) if the operation is abandoned.
    pub fn track_temp(&mut self, path: PathBuf) {
        self.temp.push(path);
    }

    /// The operation finished: nothing is undone. Take the hypervisor out first with
    /// [`OpGuard::take_vmm`] to keep it; one still held is dropped (a spawned one is killed).
    pub fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for OpGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let vm_id = self.layout.vm_id();
        tracing::warn!(vm_id, "driver operation abandoned; cleaning up");
        if let Some(vmm) = self.vmm.as_mut() {
            vmm.kill();
        }
        let owned = if self.held {
            tracing::warn!(
                vm_id,
                "vmm may still be exiting; reconcile releases its resources"
            );
            Vec::new()
        } else {
            self.launcher.leftovers(&self.layout)
        };
        for path in owned.iter().chain(&self.temp) {
            if let Err(e) = remove_now(path) {
                tracing::warn!(vm_id, path = %path.display(), error = %e, "cleanup failed");
            }
        }
        if !self.held {
            self.launcher.abandon(&self.layout);
        }
    }
}

#[cfg(test)]
mod owner_tests {
    use super::super::firecracker::config::tests::{base_env, parse};
    use super::super::firecracker::config::FirecrackerConfig;
    use super::super::relay::{preamble, MAX_PREAMBLE_LINE, V2};
    use super::*;

    fn cfg_in(dir: &Path) -> FirecrackerConfig {
        let mut env = base_env();
        env.insert("FIRECRACKER_STATE_DIR", dir.display().to_string());
        parse(&env).unwrap()
    }

    #[test]
    fn the_owner_file_is_read_only_when_valid_and_short_enough() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = cfg_in(dir.path());
        let layout = VmLayout::new(&cfg, "01J9ZK3Q4R5S6T7V8W9XYZABCD").unwrap();
        std::fs::create_dir_all(layout.root()).unwrap();
        assert!(read_owner(&layout).is_err(), "missing");
        let longest = "a".repeat(MAX_PREAMBLE_LINE - preamble(V2, layout.vm_id(), Some("")).len());
        for (text, ok) in [
            ("user1", true),
            (&longest, true),
            ("", false),
            ("a b", false),
            ("u\n", false),
        ] {
            std::fs::write(layout.owner_file(), text).unwrap();
            assert_eq!(read_owner(&layout).is_ok(), ok, "{text:?}");
        }
        std::fs::write(layout.owner_file(), format!("{longest}a")).unwrap();
        assert!(read_owner(&layout).is_err(), "one byte over");
    }
}

#[cfg(test)]
pub(crate) mod seam_tests {
    use std::sync::Mutex;

    use super::super::firecracker::config::tests::{base_env, parse};
    use super::super::relay_tls::tests::target;
    use super::*;

    const ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";

    /// A launcher that records what the shared code asks of it and starts nothing.
    #[derive(Debug)]
    pub(crate) struct Recorder {
        targets: RelayTargets,
        leftovers: Vec<PathBuf>,
        calls: Mutex<Vec<String>>,
    }

    impl Recorder {
        pub(crate) fn new(egress: bool) -> Self {
            let mut cfg = parse(&base_env()).unwrap();
            if egress {
                cfg.relays.egress_proxy = Some(target("127.0.0.1:9"));
            }
            Self {
                targets: *cfg.relays,
                leftovers: Vec::new(),
                calls: Mutex::default(),
            }
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }

        fn note(&self, call: String) {
            self.calls.lock().unwrap().push(call);
        }
    }

    #[async_trait]
    impl VmLauncher for Recorder {
        fn check_host_memory(&self, _: u32) -> Result<(), DriverError> {
            Ok(())
        }
        fn own(&self, _: &Path) -> Result<(), DriverError> {
            Ok(())
        }
        async fn prepare(&self, _: &VmLayout) -> Result<(), DriverError> {
            Ok(())
        }
        fn relay_targets(&self) -> &RelayTargets {
            &self.targets
        }
        fn start_relays(
            &self,
            vm_id: &str,
            owner: Option<&str>,
            routes: Vec<RelayRoute>,
        ) -> Result<Relays, DriverError> {
            let ports: Vec<u32> = routes.iter().map(|r| r.port).collect();
            self.note(format!("relays {vm_id} {owner:?} {ports:?}"));
            Ok(Relays::default())
        }
        async fn spawn(&self, _: &VmLayout, _: Relays) -> Result<Box<dyn VmHandle>, DriverError> {
            Err(DriverError::new("no hypervisor in this test"))
        }
        async fn release(&self, _: &VmLayout) -> Result<(), DriverError> {
            Ok(())
        }
        fn leftovers(&self, _: &VmLayout) -> Vec<PathBuf> {
            self.leftovers.clone()
        }
        fn abandon(&self, layout: &VmLayout) {
            self.note(format!("abandon {}", layout.vm_id()));
        }
        fn in_flight(&self, _: &VmLayout) -> bool {
            false
        }
        fn known_vms(&self) -> Result<Vec<String>, DriverError> {
            Ok(Vec::new())
        }
        async fn reconcile(
            &self,
            _: &VmLayout,
        ) -> Result<Option<(Box<dyn VmHandle>, VmmState)>, DriverError> {
            Ok(None)
        }
    }

    fn layout(dir: &Path) -> VmLayout {
        let mut env = base_env();
        env.insert("FIRECRACKER_STATE_DIR", dir.display().to_string());
        let layout = VmLayout::new(&parse(&env).unwrap(), ID).unwrap();
        std::fs::create_dir_all(layout.root()).unwrap();
        layout
    }

    /// Rule 3: the stamp's owner is the one the host recorded for the VM, and the VM id the
    /// relays are bound for is the layout's: the launcher is handed both, it supplies neither.
    #[test]
    fn the_stamp_comes_from_the_hosts_record_of_the_vm() {
        let dir = tempfile::tempdir().unwrap();
        let layout = layout(dir.path());
        std::fs::write(layout.owner_file(), "user1").unwrap();
        let launcher = Recorder::new(true);
        bind_relays(&launcher, &layout).unwrap();
        let egress = EGRESS_PROXY_PORT;
        let want = format!("relays {ID} Some(\"user1\") [{egress}]");
        assert_eq!(launcher.calls(), [want]);
    }

    /// A missing or invalid record gives no owner (preamble v1), never a guess.
    #[test]
    fn a_missing_or_invalid_owner_record_gives_no_owner() {
        let dir = tempfile::tempdir().unwrap();
        let layout = layout(dir.path());
        let launcher = Recorder::new(true);
        bind_relays(&launcher, &layout).unwrap();
        std::fs::write(layout.owner_file(), "a b").unwrap();
        bind_relays(&launcher, &layout).unwrap();
        let egress = EGRESS_PROXY_PORT;
        let want = format!("relays {ID} None [{egress}]");
        assert_eq!(launcher.calls(), [want.clone(), want]);
    }

    /// Only ports with a configured target get a listener.
    #[test]
    fn no_target_means_no_listener() {
        let dir = tempfile::tempdir().unwrap();
        let layout = layout(dir.path());
        let launcher = Recorder::new(false);
        bind_relays(&launcher, &layout).unwrap();
        assert_eq!(launcher.calls(), [format!("relays {ID} None []")]);
    }

    /// A guard dropped before any hypervisor was held removes the launcher's leftovers and
    /// temp files and calls `abandon`; a disarmed one does nothing.
    #[test]
    fn an_abandoned_guard_cleans_up_through_the_launcher() {
        let dir = tempfile::tempdir().unwrap();
        let layout = layout(dir.path());
        let (left, temp) = (dir.path().join("left"), dir.path().join("temp"));
        std::fs::write(&left, b"").unwrap();
        std::fs::write(&temp, b"").unwrap();
        let mut launcher = Recorder::new(false);
        launcher.leftovers = vec![left.clone()];
        let launcher = Arc::new(launcher);

        let mut guard = OpGuard::new(layout.clone(), launcher.clone());
        guard.track_temp(temp.clone());
        guard.disarm();
        assert!(left.exists() && temp.exists());
        assert_eq!(launcher.calls().len(), 0);

        let mut guard = OpGuard::new(layout.clone(), launcher.clone());
        guard.track_temp(temp.clone());
        drop(guard);
        assert!(!left.exists() && !temp.exists());
        assert_eq!(launcher.calls(), [format!("abandon {ID}")]);
    }

    /// A failed spawn leaves the guard without a hypervisor, with the relays already bound
    /// (they stop when dropped); the call returns the launcher's error.
    #[tokio::test]
    async fn a_failed_spawn_is_the_launchers_error() {
        let dir = tempfile::tempdir().unwrap();
        let layout = layout(dir.path());
        let launcher = Arc::new(Recorder::new(false));
        let mut guard = OpGuard::new(layout.clone(), launcher.clone());
        let err = launch(&*launcher, &mut guard, &layout).await.unwrap_err();
        assert!(err.to_string().contains("no hypervisor"), "{err}");
        assert!(guard.vmm_mut().is_none());
    }
}
