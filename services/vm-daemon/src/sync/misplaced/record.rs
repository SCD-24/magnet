use std::sync::{Arc, Mutex, PoisonError};

use async_trait::async_trait;
use guard_proto::computer::v1::{
    CommitSharedFileRequest, DeleteSharedFileRequest, ListSharedChangesRequest,
    ListSharedChangesResponse, MoveSharedFileRequest, PutSharedFileRequest, PutSharedFileResponse,
    SharedFile,
};
use tonic::Code;

use super::super::{SharedApi, SyncError};

const SCOPE_REFUSAL: &str = "path_outside_agent_folder";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Op {
    Write { path: String },
    Move { from: String, to: String },
    Delete { path: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Refusal {
    pub(super) agent: String,
    pub(super) op: Op,
}

#[derive(Debug, Clone, Default)]
pub(in crate::sync) struct Refusals(Arc<Mutex<Vec<Refusal>>>);

impl Refusals {
    pub(super) fn take(&self) -> Vec<Refusal> {
        std::mem::take(&mut *self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }

    fn note<T>(&self, agent: String, op: Op, result: Result<T, SyncError>) -> Result<T, SyncError> {
        if let Err(SyncError::Rpc { code, message }) = &result {
            if *code == Code::PermissionDenied && message == SCOPE_REFUSAL {
                let mut waiting = self.0.lock().unwrap_or_else(PoisonError::into_inner);
                waiting.push(Refusal { agent, op });
            }
        }
        result
    }
}

struct Recording {
    inner: Arc<dyn SharedApi>,
    refusals: Refusals,
}

pub(in crate::sync) fn recording(inner: Arc<dyn SharedApi>) -> (Arc<dyn SharedApi>, Refusals) {
    let refusals = Refusals::default();
    let api = Recording {
        inner,
        refusals: refusals.clone(),
    };
    (Arc::new(api), refusals)
}

#[async_trait]
impl SharedApi for Recording {
    async fn put(&self, req: PutSharedFileRequest) -> Result<PutSharedFileResponse, SyncError> {
        let (agent, path) = (req.agent_id.clone(), req.path.clone());
        let result = self.inner.put(req).await;
        self.refusals.note(agent, Op::Write { path }, result)
    }

    async fn commit(&self, req: CommitSharedFileRequest) -> Result<SharedFile, SyncError> {
        let (agent, path) = (req.agent_id.clone(), req.path.clone());
        let result = self.inner.commit(req).await;
        self.refusals.note(agent, Op::Write { path }, result)
    }

    async fn move_file(&self, req: MoveSharedFileRequest) -> Result<SharedFile, SyncError> {
        let agent = req.agent_id.clone();
        let (from, to) = (req.from.clone(), req.to.clone());
        let result = self.inner.move_file(req).await;
        self.refusals.note(agent, Op::Move { from, to }, result)
    }

    async fn delete(&self, req: DeleteSharedFileRequest) -> Result<(), SyncError> {
        let (agent, path) = (req.agent_id.clone(), req.path.clone());
        let result = self.inner.delete(req).await;
        self.refusals.note(agent, Op::Delete { path }, result)
    }

    async fn list(
        &self,
        req: ListSharedChangesRequest,
    ) -> Result<ListSharedChangesResponse, SyncError> {
        self.inner.list(req).await
    }
}
