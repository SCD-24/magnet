//! The shared-file RPCs of the `Computer` service, called by the VM itself.

use std::sync::Arc;

use guard_proto::computer::v1::{
    CommitSharedFileRequest, DeleteSharedFileRequest, DeleteSharedFileResponse,
    ListSharedChangesRequest, ListSharedChangesResponse, MoveSharedFileRequest,
    PutSharedFileRequest, PutSharedFileResponse, SharedFile as PbSharedFile, SharedFileChange,
    SharedFileResponse,
};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use super::auth::{check_vm_caller, is_ulid};
use super::ComputerService;
use crate::shared::{Caller, SharedError, SharedFile, SharedFiles};

impl ComputerService {
    /// Authorizes a shared-file call: the peer must be the VM named in the request.
    fn shared_for<T>(
        &self,
        request: &Request<T>,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
    ) -> Result<(&Arc<SharedFiles>, Caller), Status> {
        check_vm_caller(&peer_spiffe_id(request)?, vm_id)?;
        for (name, id) in [
            ("user_id", user_id),
            ("vm_id", vm_id),
            ("agent_id", agent_id),
        ] {
            if !is_ulid(id) {
                return Err(Status::invalid_argument(format!("{name} must be a ULID")));
            }
        }
        let shared = self
            .shared
            .as_ref()
            .ok_or_else(|| Status::from(SharedError::Unavailable))?;
        let caller = Caller {
            user_id: user_id.to_string(),
            vm_id: vm_id.to_string(),
            agent_id: agent_id.to_string(),
        };
        Ok((shared, caller))
    }

    pub(super) async fn put_shared(
        &self,
        request: Request<PutSharedFileRequest>,
    ) -> Result<Response<PutSharedFileResponse>, Status> {
        let (shared, caller) = {
            let r = request.get_ref();
            self.shared_for(&request, &r.user_id, &r.vm_id, &r.agent_id)?
        };
        let r = request.get_ref();
        let up = shared
            .put(
                &caller,
                &r.path,
                &r.sha256,
                r.size_bytes,
                &r.content_type,
                r.expected_version,
            )
            .await?;
        Ok(Response::new(PutSharedFileResponse {
            upload_url: up.url,
            object_key: up.object_key,
            expires_at: up.expires_at,
        }))
    }

    pub(super) async fn commit_shared(
        &self,
        request: Request<CommitSharedFileRequest>,
    ) -> Result<Response<SharedFileResponse>, Status> {
        let (shared, caller) = {
            let r = request.get_ref();
            self.shared_for(&request, &r.user_id, &r.vm_id, &r.agent_id)?
        };
        let r = request.get_ref();
        let file = shared
            .commit(
                &caller,
                &r.path,
                &r.sha256,
                r.size_bytes,
                &r.content_type,
                r.expected_version,
            )
            .await?;
        Ok(Response::new(SharedFileResponse {
            file: Some(pb_file(&file)),
        }))
    }

    pub(super) async fn move_shared(
        &self,
        request: Request<MoveSharedFileRequest>,
    ) -> Result<Response<SharedFileResponse>, Status> {
        let (shared, caller) = {
            let r = request.get_ref();
            self.shared_for(&request, &r.user_id, &r.vm_id, &r.agent_id)?
        };
        let r = request.get_ref();
        let file = shared
            .rename(&caller, &r.from, &r.to, r.expected_version)
            .await?;
        Ok(Response::new(SharedFileResponse {
            file: Some(pb_file(&file)),
        }))
    }

    pub(super) async fn delete_shared(
        &self,
        request: Request<DeleteSharedFileRequest>,
    ) -> Result<Response<DeleteSharedFileResponse>, Status> {
        let (shared, caller) = {
            let r = request.get_ref();
            self.shared_for(&request, &r.user_id, &r.vm_id, &r.agent_id)?
        };
        let r = request.get_ref();
        let file = shared.delete(&caller, &r.path, r.expected_version).await?;
        Ok(Response::new(DeleteSharedFileResponse {
            file: Some(pb_file(&file)),
        }))
    }

    pub(super) async fn list_shared(
        &self,
        request: Request<ListSharedChangesRequest>,
    ) -> Result<Response<ListSharedChangesResponse>, Status> {
        let (shared, caller) = {
            let r = request.get_ref();
            self.shared_for(&request, &r.user_id, &r.vm_id, &r.agent_id)?
        };
        let r = request.get_ref();
        let page = shared.changes(&caller, &r.cursor, r.limit).await?;
        Ok(Response::new(ListSharedChangesResponse {
            changes: page
                .files
                .iter()
                .map(|(c, url)| SharedFileChange {
                    file: Some(pb_file(&c.file)),
                    download_url: url.clone(),
                    deleted: c.deleted,
                })
                .collect(),
            next_cursor: page.next_cursor,
            expires_at: page.expires_at,
        }))
    }
}

fn pb_file(f: &SharedFile) -> PbSharedFile {
    PbSharedFile {
        path: f.path.clone(),
        version: f.version,
        size_bytes: f.size_bytes,
        content_type: f.content_type.clone(),
        sha256: f.sha256.clone(),
        updated_by: f.updated_by.clone(),
        updated_at_micros: f.updated_at_micros,
    }
}
