use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use computer_runtime::clock::{Clock, SystemClock};
use computer_runtime::config::DEFAULT_VM_DAEMON_TLS_DOMAIN;
use computer_runtime::desktop::{AgentInput, DesktopDriver, GrpcDesktopDriver, VsockDialer};
use computer_runtime::driver::firecracker::layout::VmLayout;
use computer_runtime::execute::input_of;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmState;
use computer_runtime::memory::MemStore;
use computer_runtime::metrics::Metrics;
use computer_runtime::store::VmRow;
use computer_runtime::vm_programs::MemVmPrograms;
use exec_token::{
    mint_key_set, KeySet, KeySetClaims, PublishedKey, SigningKey, AUDIENCE_KEY_SET,
    KEY_SET_ROOT_KID,
};
use guard_proto::guard::v1::KeySet as ProtoKeySet;
use serde_json::{json, Value};
use token_verify::keys::KeyState;

use crate::common::actions::Call;
use crate::common::{shared, USER};
use crate::{env, required, FirecrackerRig};

const GUEST_VCPUS: &str = "2";
const GUEST_MEM_MIB: &str = "4096";
const READY_TIMEOUT: Duration = Duration::from_secs(120);
const KEY_SET_TTL_SECS: u64 = 3600;
const EXEC_TIMEOUT_S: i64 = 60;
const PKCS8_ED25519_PREFIX: [u8; 16] = [
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
];

pub struct Desktop {
    pub agent_id: String,
    display: i32,
}

pub struct Guest {
    pub metrics: Arc<Metrics>,
    pub vm_programs: Arc<MemVmPrograms>,
    rig: FirecrackerRig,
    lifecycle: Lifecycle,
    desktops: Arc<GrpcDesktopDriver>,
    store: Arc<MemStore>,
    guard: SigningKey,
}

fn unix_now() -> u64 {
    u64::try_from(SystemClock.now_secs()).expect("the host clock is after 1970")
}

fn root_key() -> SigningKey {
    let path = required("FIRECRACKER_IT_KEYSET_ROOT_KEY_PEM");
    let pem = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
    let body: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
    let der = STANDARD
        .decode(body.trim())
        .unwrap_or_else(|e| panic!("{path} is not a PEM file: {e}"));
    let seed: [u8; 32] = der
        .strip_prefix(&PKCS8_ED25519_PREFIX[..])
        .and_then(|seed| seed.try_into().ok())
        .unwrap_or_else(|| panic!("{path} is not a PKCS#8 Ed25519 private key"));
    SigningKey::from_secret_bytes(KEY_SET_ROOT_KID, &seed).expect("a valid root key")
}

fn assert_image_trusts(root: &SigningKey, rig: &FirecrackerRig) {
    let manifest = Path::new(&rig.driver.config().image_dir)
        .join(&rig.image)
        .join("manifest.json");
    let text = std::fs::read_to_string(&manifest)
        .unwrap_or_else(|e| panic!("{}: {e}", manifest.display()));
    let manifest: Value = serde_json::from_str(&text).expect("manifest.json is JSON");
    let baked = manifest["keyset_root_pubkey"].as_str().unwrap_or_default();
    assert!(
        baked.eq_ignore_ascii_case(&hex::encode(root.public_key_bytes())),
        "the image was built with another key-set root than FIRECRACKER_IT_KEYSET_ROOT_KEY_PEM"
    );
}

fn trusted_keys(root: &SigningKey, guard: &SigningKey) -> Arc<KeyState> {
    let now = unix_now();
    let until = now + KEY_SET_TTL_SECS;
    let claims = KeySetClaims {
        iss: "policy-guard".into(),
        aud: AUDIENCE_KEY_SET.into(),
        iat: now,
        exp: until,
        keys: vec![PublishedKey {
            kid: guard.kid.clone(),
            ed25519: hex::encode(guard.public_key_bytes()),
            nbf: 0,
            naf: until,
        }],
    };
    let mut set = KeySet::new();
    assert!(set.insert(&guard.kid, &guard.public_key_bytes(), 0, until));
    let published = ProtoKeySet {
        signed_key_set: mint_key_set(root, &claims).expect("mint the key set"),
        ..Default::default()
    };
    let keys = KeyState::new();
    keys.replace(set, published);
    Arc::new(keys)
}

impl Guest {
    pub async fn boot() -> Self {
        let mem = env("FIRECRACKER_IT_GUEST_MEM_MIB").unwrap_or_else(|| GUEST_MEM_MIB.into());
        let rig = FirecrackerRig::with_machine(GUEST_VCPUS, &mem).await;
        let root = root_key();
        assert_image_trusts(&root, &rig);
        let guard = SigningKey::generate("guard-it");
        let dialer = VsockDialer::new(
            rig.runtime.clone(),
            DEFAULT_VM_DAEMON_TLS_DOMAIN.into(),
            rig.driver.config().clone(),
        );
        let desktops = Arc::new(
            GrpcDesktopDriver::with_dialer(Arc::new(dialer), trusted_keys(&root, &guard))
                .with_ready_timeout(READY_TIMEOUT),
        );
        let store = Arc::new(MemStore::new());
        let metrics = Arc::new(Metrics::new());
        let vm_programs = Arc::new(MemVmPrograms::new());
        let lifecycle = Lifecycle::new(
            store.clone(),
            rig.driver.clone(),
            Arc::new(SystemClock),
            rig.image.clone(),
        )
        .with_settings(store.clone())
        .with_desktops(desktops.clone())
        .with_vm_programs(vm_programs.clone())
        .with_metrics(metrics.clone());
        let guest = Self {
            metrics,
            vm_programs,
            rig,
            lifecycle,
            desktops,
            store,
            guard,
        };
        guest.wake().await;
        guest
    }

    pub async fn wake(&self) -> VmRow {
        let row = self.lifecycle.ensure_running(&shared(USER)).await.unwrap();
        assert_eq!(row.state, VmState::Running, "{row:?}");
        row
    }

    async fn sleep(&self, expected: VmState) {
        let row = self.lifecycle.sleep(&shared(USER)).await.unwrap();
        assert_eq!(row.state, expected, "{row:?}");
    }

    pub async fn pause(&self) {
        self.sleep(VmState::Paused).await;
    }

    pub async fn hibernate(&self) -> VmLayout {
        self.pause().await;
        self.sleep(VmState::Hibernated).await;
        let row = self.lifecycle.status(&shared(USER)).await.unwrap();
        VmLayout::new(self.rig.driver.config(), &row.id).unwrap()
    }

    pub async fn reset(&self) {
        let row = self.lifecycle.reset(&shared(USER)).await.unwrap();
        assert_eq!(row.state, VmState::Running, "{row:?}");
    }

    pub async fn stop(self) {
        let row = self.lifecycle.status(&shared(USER)).await.unwrap();
        computer_runtime::driver::VmDriver::stop(&*self.rig.driver, &row.spec())
            .await
            .unwrap();
    }

    pub async fn open_desktop(&self) -> Desktop {
        let agent_id = ulid::Ulid::generate().to_string();
        self.store.add_agent(USER, &agent_id);
        let desktop = self.ensure_desktop(&agent_id).await;
        self.sh(
            &desktop,
            "until xdotool getmouselocation >/dev/null 2>&1; do sleep 0.2; done",
        )
        .await;
        desktop
    }

    pub async fn ensure_desktop(&self, agent_id: &str) -> Desktop {
        let (_, handle) = self
            .lifecycle
            .ensure_desktop(&shared(USER), agent_id)
            .await
            .unwrap();
        Desktop {
            agent_id: agent_id.into(),
            display: handle.display,
        }
    }

    pub async fn sh(&self, desktop: &Desktop, command: &str) -> String {
        let arguments = json!({ "command": command, "timeout_s": EXEC_TIMEOUT_S });
        let result = self.input(desktop, "computer@1:exec", arguments).await;
        let out: Value = serde_json::from_slice(&result).expect("exec answers JSON");
        assert!(
            out["exit_code"] == 0 && out["timed_out"] == false,
            "guest command failed: {command}\n{out}"
        );
        out["stdout"].as_str().unwrap_or_default().trim().into()
    }

    pub async fn open_browser(&self, desktop: &Desktop, url: &str) {
        let command = format!("open-browser '{url}'");
        let arguments = json!({ "name": "browser", "command": command, "desktop": true });
        self.input(desktop, "computer@1:start_program", arguments)
            .await;
        self.sh(
            desktop,
            "until [ -s \"$HOME/.config/chromium-profile/Local State\" ]; do sleep 0.2; done",
        )
        .await;
    }

    async fn input(&self, desktop: &Desktop, tool_ref: &str, arguments: Value) -> Vec<u8> {
        let row = self.lifecycle.status(&shared(USER)).await.unwrap();
        let shaped = input_of(tool_ref, &arguments).expect("a valid tool call");
        let call = Call {
            decision_id: ulid::Ulid::generate().to_string(),
            agent_id: desktop.agent_id.clone(),
            tool_ref: tool_ref.into(),
            destination: "desktop".into(),
            arguments,
            iat: SystemClock.now_secs(),
            ..Call::click()
        };
        let input = AgentInput {
            agent_id: call.agent_id.clone(),
            display: desktop.display,
            kind: shaped.kind.into(),
            args: shaped.args,
            execution_token: call.token_signed_by(&self.guard),
            tool_ref: call.tool_ref.clone(),
            arguments: serde_json::to_vec(&call.arguments).unwrap(),
            destination: call.destination.clone(),
            credential_handle: String::new(),
        };
        self.desktops
            .agent_input(&row.spec(), &input)
            .await
            .unwrap_or_else(|e| panic!("{tool_ref} was refused: {e:?}"))
            .result
    }
}
