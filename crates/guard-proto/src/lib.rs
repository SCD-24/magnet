//! Generated Rust bindings for the `guard.v1` protobuf package.

/// Generated protobuf modules.
// Generated code: tonic's trait signatures return `Result<_, tonic::Status>`, which trips
// `result_large_err`; that shape is fixed by tonic, so the lint is allowed here only.
#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod guard {
    /// Version 1 of the guard API.
    pub mod v1 {
        tonic::include_proto!("guard.v1");
    }
}
