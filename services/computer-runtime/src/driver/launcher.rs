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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Machine {
    pub vcpus: u8,
    pub mem_mib: u32,
}

#[async_trait]
pub trait Probe: Send + Sync + 'static {
    async fn responds(&self) -> bool;
}

#[async_trait]
pub trait VmHandle: Send + Sync + Debug + 'static {
    fn pid(&self) -> Option<u32>;

    fn is_alive(&mut self) -> bool;

    fn relays(&self) -> &Relays;

    fn kill(&mut self);

    async fn terminate(self: Box<Self>, bound: Duration) -> Result<(), DriverError>;

    async fn ready(&mut self, layout: &VmLayout) -> Result<(), DriverError>;

    fn probe(&self) -> Box<dyn Probe>;

    async fn boot(&self, layout: &VmLayout, machine: Machine) -> Result<(), DriverError>;

    async fn load_snapshot(&self, layout: &VmLayout) -> Result<(), DriverError>;

    async fn set_paused(&self, paused: bool) -> Result<(), DriverError>;

    async fn snapshot(
        &self,
        layout: &VmLayout,
        vmstate: &Path,
        mem: &Path,
    ) -> Result<(), DriverError>;
}

#[async_trait]
pub trait VmLauncher: Send + Sync + Debug + 'static {
    fn check_host_memory(&self, mem_mib: u32) -> Result<(), DriverError>;

    fn own(&self, path: &Path) -> Result<(), DriverError>;

    async fn prepare(&self, layout: &VmLayout) -> Result<(), DriverError>;

    fn relay_targets(&self) -> &RelayTargets;

    fn start_relays(
        &self,
        vm_id: &str,
        owner: Option<&str>,
        routes: Vec<RelayRoute>,
    ) -> Result<Relays, DriverError>;

    async fn spawn(
        &self,
        layout: &VmLayout,
        relays: Relays,
    ) -> Result<Box<dyn VmHandle>, DriverError>;

    async fn release(&self, layout: &VmLayout) -> Result<(), DriverError>;

    fn leftovers(&self, layout: &VmLayout) -> Vec<PathBuf>;

    fn abandon(&self, layout: &VmLayout);

    fn in_flight(&self, layout: &VmLayout) -> bool;

    fn known_vms(&self) -> Result<Vec<String>, DriverError>;

    async fn reconcile(
        &self,
        layout: &VmLayout,
    ) -> Result<Option<(Box<dyn VmHandle>, VmmState)>, DriverError>;
}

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

    pub fn set_vmm(&mut self, vmm: Box<dyn VmHandle>) -> &mut Box<dyn VmHandle> {
        if let Some(mut old) = self.vmm.take() {
            old.kill();
        }
        self.held = true;
        self.vmm.insert(vmm)
    }

    pub fn vmm_mut(&mut self) -> Option<&mut Box<dyn VmHandle>> {
        self.vmm.as_mut()
    }

    pub fn take_vmm(&mut self) -> Option<Box<dyn VmHandle>> {
        self.vmm.take()
    }

    pub fn track_temp(&mut self, path: PathBuf) {
        self.temp.push(path);
    }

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

    #[test]
    fn no_target_means_no_listener() {
        let dir = tempfile::tempdir().unwrap();
        let layout = layout(dir.path());
        let launcher = Recorder::new(false);
        bind_relays(&launcher, &layout).unwrap();
        assert_eq!(launcher.calls(), [format!("relays {ID} None []")]);
    }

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
