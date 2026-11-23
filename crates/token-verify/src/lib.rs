//! Verification of Policy Guard execution tokens and the key receiver shared by the services that check them.

pub mod action;
pub mod input;
mod input_exec;
mod input_home;
mod input_job;
mod input_page;
mod input_program;
mod input_wake;
pub mod install;
pub mod keys;

#[cfg(test)]
mod action_tests;
#[cfg(test)]
mod input_home_tests;
#[cfg(test)]
mod input_keep_awake_tests;
#[cfg(test)]
mod input_root_tests;
#[cfg(test)]
mod input_tests;
#[cfg(test)]
mod input_wake_tests;
#[cfg(test)]
mod keys_tests;
