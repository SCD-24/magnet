//! Execution-token verification: request matching and replay protection.

mod replay;
mod verify;

#[cfg(test)]
mod tests;

pub use replay::{ReplayCache, DEFAULT_MAX_ENTRIES};
pub use verify::{verify_request, Reason, MAX_REDIRECTS, TOKEN_HEADER};
