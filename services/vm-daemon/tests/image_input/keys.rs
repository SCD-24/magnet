//! Execution-token keys and tokens for the image tests. The daemon trusts only key sets signed by
//! the key-set root baked into the image; `scripts/agent-vm-test.sh` mounts a throwaway root's
//! public half into every VM and passes its seed as `AGENT_VM_TEST_KEYSET_ROOT_SEED`, so the tests
//! can play the Policy Guard (signing key sets) and the Computer Runtime (relaying them and sending
//! `AgentInput` with an action token).

use std::sync::OnceLock;

use action_hash::{action_hash_value, canonical_arguments, HashInput, KIND_TOOL_CALL};
use exec_token::{
    mint_action, mint_key_set, ActionClaims, KeySetClaims, PublishedKey, SigningKey,
    AUDIENCE_AGENT_COMPUTER, AUDIENCE_KEY_SET, KEY_SET_ROOT_KID,
};
use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
use guard_proto::guard::v1::{KeySet as ProtoKeySet, PublicKey};
use guard_proto::vmdaemon::v1::AgentInputRequest;
use tonic::{Code, Status};

use super::{agent_input_with, as_agent_x, channel, ensure_on, new_agent, next_display};
use super::{stop, unix_now, var, wait_until, Role, Vm, Who};

/// The throwaway key-set root of this run.
fn root() -> SigningKey {
    let hex_seed = var("AGENT_VM_TEST_KEYSET_ROOT_SEED")
        .expect("AGENT_VM_TEST_KEYSET_ROOT_SEED is not set: run scripts/agent-vm-test.sh");
    let seed: [u8; 32] = hex::decode(hex_seed)
        .expect("the root seed is hex")
        .try_into()
        .expect("the root seed is 32 bytes");
    SigningKey::from_secret_bytes(KEY_SET_ROOT_KID, &seed).expect("the root seed is a valid key")
}

/// The one throwaway Policy Guard key every test publishes and signs with, so that parallel tests
/// replacing the VM's key set never swap the key under each other.
fn guard() -> &'static SigningKey {
    static GUARD: OnceLock<SigningKey> = OnceLock::new();
    GUARD.get_or_init(|| SigningKey::generate("guard-test"))
}

fn published(key: &SigningKey, now: u64) -> PublishedKey {
    PublishedKey {
        kid: key.kid.clone(),
        ed25519: hex::encode(key.public_key_bytes()),
        nbf: 0,
        naf: now + 3600,
    }
}

/// A key set of the guard key signed by `signer`.
fn signed_set(signer: &SigningKey) -> String {
    let now = unix_now();
    let claims = KeySetClaims {
        iss: "policy-guard".into(),
        aud: AUDIENCE_KEY_SET.into(),
        iat: now,
        exp: now + 3600,
        keys: vec![published(guard(), now)],
    };
    mint_key_set(signer, &claims).expect("mint key set")
}

/// `KeyDistribution.PublishKeys` as the Computer Runtime; returns the accepted count.
async fn publish(vm: &Vm, set: ProtoKeySet) -> Result<u32, Status> {
    let mut c = KeyDistributionClient::new(channel(vm, Who::Runtime).await?);
    c.publish_keys(set).await.map(|r| r.into_inner().accepted)
}

/// Makes the VM trust the guard key through a correctly signed set.
pub async fn trust_guard(vm: &Vm) {
    let set = ProtoKeySet {
        signed_key_set: signed_set(&root()),
        ..Default::default()
    };
    let accepted = publish(vm, set)
        .await
        .unwrap_or_else(|e| panic!("PublishKeys with a signed set failed: {e}"));
    // 0 when a parallel test already published a newer set of the same guard key (older iat is a no-op).
    assert!(
        accepted <= 1,
        "the signed set carries only the guard key: {accepted}"
    );
}

/// The arguments of the tool call behind an input whose `args` are one value per name of `names`.
fn named_call(kind: &str, args: &[&str]) -> serde_json::Map<String, serde_json::Value> {
    let names: &[&str] = match kind {
        "move" => &["x", "y"],
        "click" => &["button"],
        "scroll" => &["direction"],
        "type" => &["text"],
        "key" => &["combo"],
        "exec" => &["command", "timeout_s"],
        "start_program" => &["name", "command"],
        "list_programs" => &[],
        "program_logs" => &["name", "tail_lines"],
        "stop_program" => &["name"],
        other => panic!("no tool for input kind {other}"),
    };
    assert_eq!(names.len(), args.len(), "{kind} takes {names:?}");
    names
        .iter()
        .zip(args)
        .map(|(n, a)| {
            let value = if matches!(*n, "timeout_s" | "tail_lines") {
                serde_json::Value::from(a.parse::<i64>().expect("an integer argument"))
            } else {
                serde_json::Value::String((*a).to_string())
            };
            ((*n).to_string(), value)
        })
        .collect()
}

/// Adds the optional `cwd` (`~/` + `cwd_rel`) and `net` of an `exec` or `run_job`; empty is absent.
fn add_cwd_and_net(
    object: &mut serde_json::Map<String, serde_json::Value>,
    cwd_rel: &str,
    net: &str,
) {
    if !cwd_rel.is_empty() {
        object.insert("cwd".into(), format!("~/{cwd_rel}").into());
    }
    if !net.is_empty() {
        object.insert("net".into(), net.into());
    }
}

/// The arguments of an `exec` with options: `[command, timeout_s, cwd_rel, safe, net]`.
fn exec_call(args: &[&str]) -> serde_json::Map<String, serde_json::Value> {
    let [command, timeout_s, cwd_rel, safe, net] = args else {
        panic!("exec with options takes 5 arguments: {args:?}");
    };
    let mut object = named_call("exec", &[command, timeout_s]);
    assert!(matches!(*safe, "" | "true"), "safe is \"true\" or empty");
    if *safe == "true" {
        object.insert("safe".into(), true.into());
    }
    add_cwd_and_net(&mut object, cwd_rel, net);
    object
}

/// The arguments of a `run_job`: `[name, command, minutes, cwd_rel, net]`.
fn run_job_call(args: &[&str]) -> serde_json::Map<String, serde_json::Value> {
    let [name, command, minutes, cwd_rel, net] = args else {
        panic!("run_job takes 5 arguments: {args:?}");
    };
    let minutes = minutes.parse::<i64>().expect("an integer argument");
    let mut object = serde_json::Map::new();
    object.insert("name".into(), (*name).into());
    object.insert("command".into(), (*command).into());
    object.insert("minutes".into(), minutes.into());
    add_cwd_and_net(&mut object, cwd_rel, net);
    object
}

/// The tool call and canonical arguments a desktop input is derived from (`input_of`).
fn tool_call(kind: &str, args: &[&str]) -> (String, serde_json::Value) {
    let object = match (kind, args.len()) {
        ("exec", 5) => exec_call(args),
        ("run_job", _) => run_job_call(args),
        _ => named_call(kind, args),
    };
    let bytes = serde_json::to_vec(&object).unwrap();
    (
        format!("computer@1:{kind}"),
        canonical_arguments(&bytes).expect("canonical arguments"),
    )
}

/// An `AgentInput` request with a guard action token bound to exactly this input; `did` names
/// the decision (the daemon runs each decision once).
pub fn signed_request(
    id: &str,
    display: i32,
    kind: &str,
    args: &[&str],
    did: &str,
) -> AgentInputRequest {
    let mut request = unsigned_request(id, display, kind, args);
    let (tool_ref, arguments) = tool_call(kind, args);
    let input = HashInput {
        user_id: "user",
        agent_id: id,
        task_id: "task",
        kind: KIND_TOOL_CALL,
        tool_ref: &tool_ref,
        destination: "desktop",
        credential_handle: "",
    };
    let now = unix_now();
    let claims = ActionClaims {
        jti: format!("jti-{did}"),
        iss: "policy-guard".into(),
        aud: AUDIENCE_AGENT_COMPUTER.into(),
        sub: id.into(),
        uid: "user".into(),
        tid: "task".into(),
        rid: "req".into(),
        did: did.into(),
        ah: hex::encode(action_hash_value(&input, &arguments)),
        tool: tool_ref.clone(),
        iat: now,
        exp: now + 120,
        una: false,
    };
    request.execution_token = mint_action(guard(), &claims).expect("mint action token");
    request
}

/// An `AgentInput` request carrying the tool call but no token.
pub fn unsigned_request(id: &str, display: i32, kind: &str, args: &[&str]) -> AgentInputRequest {
    let (tool_ref, arguments) = tool_call(kind, args);
    AgentInputRequest {
        agent_id: id.to_string(),
        display,
        kind: kind.to_string(),
        args: args.iter().map(ToString::to_string).collect(),
        tool_ref,
        arguments: serde_json::to_vec(&arguments).unwrap(),
        destination: "desktop".into(),
        ..Default::default()
    }
}

fn refused(result: Result<(), Status>, reason: &str) {
    let err = result.expect_err("the daemon must refuse this");
    assert_eq!(err.code(), Code::FailedPrecondition, "{reason}: {err}");
    assert_eq!(err.message(), reason);
}

#[tokio::test]
async fn an_unsigned_key_set_is_refused_even_with_valid_keys() {
    let Some(vm) = super::vm(Role::Shared) else {
        return;
    };
    let set = ProtoKeySet {
        keys: vec![PublicKey {
            kid: guard().kid.clone(),
            ed25519: guard().public_key_bytes().to_vec(),
            not_before: None,
            not_after: None,
        }],
        signed_key_set: String::new(),
    };
    let err = publish(&vm, set).await.expect_err("unsigned set accepted");
    assert_eq!(err.code(), Code::FailedPrecondition, "{err}");
    assert_eq!(err.message(), "key_set_unsigned");
}

#[tokio::test]
async fn a_key_set_signed_by_another_root_is_refused() {
    let Some(vm) = super::vm(Role::Shared) else {
        return;
    };
    let set = ProtoKeySet {
        signed_key_set: signed_set(&SigningKey::generate(KEY_SET_ROOT_KID)),
        ..Default::default()
    };
    let err = publish(&vm, set).await.expect_err("foreign root accepted");
    assert_eq!(err.code(), Code::FailedPrecondition, "{err}");
    assert_eq!(err.message(), "key_set_invalid");
}

#[tokio::test]
async fn a_key_set_signed_by_the_image_root_is_accepted() {
    let Some(vm) = super::vm(Role::Shared) else {
        return;
    };
    trust_guard(&vm).await;
}

#[tokio::test]
async fn an_input_without_a_token_is_refused_token_missing() {
    let Some(vm) = super::vm(Role::Shared) else {
        return;
    };
    trust_guard(&vm).await;
    let id = new_agent();
    let request = unsigned_request(&id, next_display(), "click", &["1"]);
    refused(agent_input_with(&vm, request).await, "token_missing");
}

#[tokio::test]
async fn the_same_decision_twice_is_refused_token_replayed() {
    let Some(vm) = super::vm(Role::Shared) else {
        return;
    };
    trust_guard(&vm).await;
    let id = new_agent();
    let display = next_display();
    ensure_on(&vm, &id, false, display).await;
    wait_until("the X server to answer", || {
        as_agent_x(&vm, &id, display, "xdotool getmouselocation").ok()
    });
    let request = signed_request(&id, display, "move", &["50", "60"], &format!("dec-{id}"));
    agent_input_with(&vm, request.clone())
        .await
        .unwrap_or_else(|e| panic!("the first use of a decision failed: {e}"));
    refused(agent_input_with(&vm, request).await, "token_replayed");
    stop(&vm, &id).await;
}
