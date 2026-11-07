//! Generated Rust bindings for the `guard.v1` protobuf package, plus client-only
//! `platform.v1` (registry) and a Temporal workflow-service subset.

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

/// Computer Runtime lifecycle API.
#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod computer {
    /// Version 1 of the computer API.
    pub mod v1 {
        tonic::include_proto!("computer.v1");
    }
}

/// VM daemon desktop API.
#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod vmdaemon {
    /// Version 1 of the VM daemon API.
    pub mod v1 {
        tonic::include_proto!("vmdaemon.v1");
    }
}

/// OAuth Broker connection-credential API.
#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod oauth {
    /// Version 1 of the OAuth broker API.
    pub mod v1 {
        tonic::include_proto!("oauth.v1");
    }
}

/// Client-only bindings of the platform API.
#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod platform {
    /// Version 1 of the platform API (registry: `UserDirectory`).
    pub mod v1 {
        tonic::include_proto!("platform.v1");
    }
}

/// Client-only bindings of the registry tool-admin API.
#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod registry {
    /// Version 1 of the registry API (`ToolAdmin`).
    pub mod v1 {
        tonic::include_proto!("registry.v1");
    }
}

/// Minimal hand-written subset of the Temporal API (client only).
#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod temporal {
    /// Temporal API packages.
    pub mod api {
        /// Common messages.
        pub mod common {
            /// Version 1.
            pub mod v1 {
                tonic::include_proto!("temporal.api.common.v1");
            }
        }
        /// Workflow service.
        pub mod workflowservice {
            /// Version 1.
            pub mod v1 {
                tonic::include_proto!("temporal.api.workflowservice.v1");
            }
        }
    }
}
