//! Compiles the `guard.v1` protos.

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let protoc = protoc_bin_vendored::protoc_bin_path()?;
    std::env::set_var("PROTOC", protoc);
    let protos = [
        "../../proto/guard/v1/policy_guard.proto",
        "../../proto/guard/v1/key_distribution.proto",
        "../../proto/guard/v1/delegation.proto",
    ];
    tonic_build::configure().compile_protos(&protos, &["../../proto"])?;
    println!("cargo:rerun-if-changed=../../proto");
    Ok(())
}
