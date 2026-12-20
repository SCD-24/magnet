use async_trait::async_trait;

use super::super::{RepoFacts, RepoFactsDriver, RepoFactsRequest};
use super::FakeDesktopDriver;
use crate::driver::{DriverError, VmSpec};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoFactsCall {
    pub vm_id: String,
    pub request: RepoFactsRequest,
}

#[derive(Debug, Default)]
pub(super) struct FakeRepoFacts {
    facts: RepoFacts,
    failure: Option<String>,
    calls: Vec<RepoFactsCall>,
}

impl FakeDesktopDriver {
    pub fn set_repo_facts(&self, facts: RepoFacts) {
        self.repo_facts.lock().unwrap().facts = facts;
    }

    pub fn fail_repo_facts(&self, error: Option<&str>) {
        self.repo_facts.lock().unwrap().failure = error.map(str::to_string);
    }

    #[must_use]
    pub fn repo_facts_calls(&self) -> Vec<RepoFactsCall> {
        self.repo_facts.lock().unwrap().calls.clone()
    }
}

#[async_trait]
impl RepoFactsDriver for FakeDesktopDriver {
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
