//! Compiles the `guard.v1` protos.

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let protoc_path = protoc_bin_vendored::protoc_bin_path()?;
    std::env::set_var("PROTOC", protoc_path);
    let proto_files = [
        "../../proto/guard/v1/policy_guard.proto",
        "../../proto/guard/v1/key_distribution.proto",
        "../../proto/guard/v1/delegation.proto",
    ];
    tonic_build::configure().compile_protos(&proto_files, &["../../proto"])?;
    println!("cargo:rerun-if-changed=../../proto");
    Ok(())
}
