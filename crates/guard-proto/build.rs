//! Compiles the `guard.v1` protos plus the client-only `platform.v1` registry and Temporal subset.

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let protoc_path = protoc_bin_vendored::protoc_bin_path()?;
    std::env::set_var("PROTOC", protoc_path);
    let proto_files = [
        "../../proto/guard/v1/policy_guard.proto",
        "../../proto/guard/v1/key_distribution.proto",
        "../../proto/guard/v1/delegation.proto",
        "../../proto/guard/v1/principals.proto",
        "../../proto/guard/v1/tool_risk.proto",
        "../../proto/guard/v1/executor.proto",
        "../../proto/guard/v1/intent_judge.proto",
        "../../proto/computer/v1/computer.proto",
        "../../proto/vmdaemon/v1/desktop.proto",
        "../../proto/oauth/v1/broker.proto",
    ];
    tonic_prost_build::configure().compile_protos(&proto_files, &["../../proto"])?;
    // Client-only: the guard calls UserDirectory.ResolveUser and Temporal SignalWorkflowExecution.
    // Client-only: platform-api and oauth-broker call ToolAdmin (registry.v1).
    let client_files = [
        "../../proto/platform/v1/registry.proto",
        "../../proto/registry/v1/tool_admin.proto",
        "../../proto/vendor/temporal/api/common/v1/message.proto",
        "../../proto/vendor/temporal/api/workflowservice/v1/signal.proto",
    ];
    tonic_prost_build::configure()
        .build_server(false)
        .compile_protos(&client_files, &["../../proto/vendor", "../../proto"])?;
    println!("cargo:rerun-if-changed=../../proto");
    Ok(())
}
