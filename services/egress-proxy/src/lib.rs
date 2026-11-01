//! Egress Proxy: verifies execution tokens, injects credentials and forwards requests.

pub mod addr;
pub mod credentials;
pub mod decision;
pub mod forward;
pub mod proxy;
pub mod token;
pub mod vm;

#[cfg(test)]
mod addr_tests;
#[cfg(test)]
mod credentials_tests;
#[cfg(test)]
mod proxy_redirect_tests;
#[cfg(test)]
mod proxy_tests;
#[cfg(test)]
mod test_util;
