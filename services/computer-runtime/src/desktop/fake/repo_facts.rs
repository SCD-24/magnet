//! The fake daemon's repository-facts seam.

use async_trait::async_trait;

use super::super::{RepoFacts, RepoFactsDriver, RepoFactsRequest};
use super::FakeDesktopDriver;
use crate::driver::{DriverError, VmSpec};

/// One recorded `repo_facts` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoFactsCall {
    /// The VM the call was for.
    pub vm_id: String,
    /// What it asked for.
    pub request: RepoFactsRequest,
}

/// What the fake repository-facts seam answers and what it saw.
#[derive(Debug, Default)]
pub(super) struct FakeRepoFacts {
    /// What every later call answers; empty facts when unset.
    facts: RepoFacts,
    /// The error every later call fails with, while set.
    failure: Option<String>,
    /// Every call, in order.
    calls: Vec<RepoFactsCall>,
}

impl FakeDesktopDriver {
    /// Makes every later `repo_facts` answer `facts`.
    pub fn set_repo_facts(&self, facts: RepoFacts) {
        self.repo_facts.lock().unwrap().facts = facts;
    }

    /// Makes every later `repo_facts` fail with `error` (after it is recorded), or, with `None`,
    /// answer again.
    pub fn fail_repo_facts(&self, error: Option<&str>) {
        self.repo_facts.lock().unwrap().failure = error.map(str::to_string);
    }

    /// Every `repo_facts` call so far, in order; these are not in [`FakeDesktopDriver::calls`].
    #[must_use]
    pub fn repo_facts_calls(&self) -> Vec<RepoFactsCall> {
        self.repo_facts.lock().unwrap().calls.clone()
    }
}

#[async_trait]
impl RepoFactsDriver for FakeDesktopDriver {
    /// Recorded in [`FakeDesktopDriver::repo_facts_calls`]; answers the facts set with
    /// [`FakeDesktopDriver::set_repo_facts`], or the refusal set with
    /// [`FakeDesktopDriver::fail_repo_facts`].
    async fn repo_facts(
        &self,
        vm: &VmSpec,
        req: &RepoFactsRequest,
    ) -> Result<RepoFacts, DriverError> {
        let mut state = self.repo_facts.lock().unwrap();
        state.calls.push(RepoFactsCall {
            vm_id: vm.id.clone(),
            request: req.clone(),
        });
        match state.failure.clone() {
            Some(error) => Err(DriverError::new(error)),
            None => Ok(state.facts.clone()),
        }
    }
}
