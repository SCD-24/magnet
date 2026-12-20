#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod guard {
    pub mod v1 {
        tonic::include_proto!("guard.v1");
    }
}

#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod computer {
    pub mod v1 {
        tonic::include_proto!("computer.v1");
    }
}

#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod vmdaemon {
    pub mod v1 {
        tonic::include_proto!("vmdaemon.v1");
    }
}

#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod oauth {
    pub mod v1 {
        tonic::include_proto!("oauth.v1");
    }
}

#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod platform {
    pub mod v1 {
        tonic::include_proto!("platform.v1");
    }
}

#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod registry {
    pub mod v1 {
        tonic::include_proto!("registry.v1");
    }
}

#[allow(missing_docs, clippy::pedantic, clippy::result_large_err)]
pub mod temporal {
    pub mod api {
        pub mod common {
            pub mod v1 {
                tonic::include_proto!("temporal.api.common.v1");
            }
        }
        pub mod workflowservice {
            pub mod v1 {
                tonic::include_proto!("temporal.api.workflowservice.v1");
            }
        }
    }
}
