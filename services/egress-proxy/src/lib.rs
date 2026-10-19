//! Egress Proxy: verifies execution tokens, injects credentials and forwards requests.

pub mod addr;
pub mod credentials;
pub mod forward;
pub mod keys;
pub mod proxy;
pub mod token;

#[cfg(test)]
mod addr_tests;
#[cfg(test)]
mod credentials_tests;
#[cfg(test)]
mod keys_tests;
#[cfg(test)]
mod proxy_tests;
#[cfg(test)]
mod test_util;
