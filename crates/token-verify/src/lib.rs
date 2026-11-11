//! Verification of Policy Guard execution tokens and the key receiver shared by the services that check them.

pub mod action;
pub mod input;
pub mod install;
pub mod keys;

#[cfg(test)]
mod action_tests;
#[cfg(test)]
mod input_keep_awake_tests;
#[cfg(test)]
mod input_root_tests;
#[cfg(test)]
mod input_tests;
#[cfg(test)]
mod keys_tests;
