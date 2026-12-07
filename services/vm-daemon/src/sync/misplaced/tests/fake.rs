//! A server in memory that refuses every path outside `agents/<writer>/` as the Computer
//! Runtime's write scope does.

use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;

use async_trait::async_trait;
use guard_proto::computer::v1::{
    CommitSharedFileRequest, DeleteSharedFileRequest, ListSharedChangesRequest,
    ListSharedChangesResponse, MoveSharedFileRequest, PutSharedFileRequest, PutSharedFileResponse,
    SharedFile, SharedFileChange,
};
use tonic::Code;

use super::super::super::{sha_hex, ObjectStore, SharedApi, SyncError};

#[derive(Default)]
struct State {
    /// path -> (version, feed sequence, bytes)
    files: BTreeMap<String, (i32, u64, Vec<u8>)>,
    objects: HashMap<String, Vec<u8>>,
    seq: u64,
    puts: usize,
    at_commit: bool,
    everything: bool,
    message: Option<&'static str>,
}

impl State {
    fn check(&self, agent: &str, path: &str) -> Result<(), SyncError> {
        if !self.everything && path.starts_with(&format!("agents/{agent}/")) {
            return Ok(());
        }
        Err(SyncError::Rpc {
            code: Code::PermissionDenied,
            message: self.message.unwrap_or("path_outside_agent_folder").into(),
        })
    }

    fn insert(&mut self, path: &str, bytes: Vec<u8>) -> SharedFile {
        self.seq += 1;
        let version = self.files.get(path).map_or(1, |f| f.0 + 1);
        let file = meta(path, version, &bytes);
        self.objects.insert(url(&bytes), bytes.clone());
        self.files.insert(path.into(), (version, self.seq, bytes));
        file
    }
}

fn url(bytes: &[u8]) -> String {
    format!("mem://{}", sha_hex(bytes))
}

fn meta(path: &str, version: i32, bytes: &[u8]) -> SharedFile {
    SharedFile {
        path: path.into(),
        version,
        sha256: sha_hex(bytes),
        ..SharedFile::default()
    }
}

#[derive(Default)]
pub(super) struct Server(Mutex<State>);

impl Server {
    pub(super) fn write(&self, path: &str, content: &str) {
        self.0.lock().unwrap().insert(path, content.into());
    }

    pub(super) fn refuse_at_commit(&self, on: bool) {
        self.0.lock().unwrap().at_commit = on;
    }

    pub(super) fn refuse_everything(&self) {
        self.0.lock().unwrap().everything = true;
    }

    pub(super) fn refuse_with(&self, message: &'static str) {
        self.0.lock().unwrap().message = Some(message);
    }

    pub(super) fn puts(&self) -> usize {
        self.0.lock().unwrap().puts
    }

    pub(super) fn files(&self) -> BTreeMap<String, String> {
        let st = self.0.lock().unwrap();
        st.files
            .iter()
            .map(|(p, f)| (p.clone(), String::from_utf8_lossy(&f.2).into_owned()))
            .collect()
    }
}

#[async_trait]
impl SharedApi for Server {
    async fn put(&self, req: PutSharedFileRequest) -> Result<PutSharedFileResponse, SyncError> {
        let mut st = self.0.lock().unwrap();
        st.puts += 1;
        if !st.at_commit {
            st.check(&req.agent_id, &req.path)?;
        }
        Ok(PutSharedFileResponse {
            upload_url: format!("mem://{}", req.sha256),
            ..PutSharedFileResponse::default()
        })
    }

    async fn commit(&self, req: CommitSharedFileRequest) -> Result<SharedFile, SyncError> {
        let mut st = self.0.lock().unwrap();
        st.check(&req.agent_id, &req.path)?;
        let bytes = st.objects[&format!("mem://{}", req.sha256)].clone();
        Ok(st.insert(&req.path, bytes))
    }

    async fn move_file(&self, req: MoveSharedFileRequest) -> Result<SharedFile, SyncError> {
        let mut st = self.0.lock().unwrap();
        st.check(&req.agent_id, &req.from)?;
        st.check(&req.agent_id, &req.to)?;
        let (_, _, bytes) = st.files.remove(&req.from).unwrap();
        Ok(st.insert(&req.to, bytes))
    }

    async fn delete(&self, req: DeleteSharedFileRequest) -> Result<(), SyncError> {
        let mut st = self.0.lock().unwrap();
        st.check(&req.agent_id, &req.path)?;
        st.files.remove(&req.path);
        Ok(())
    }

    async fn list(
        &self,
        req: ListSharedChangesRequest,
    ) -> Result<ListSharedChangesResponse, SyncError> {
        let st = self.0.lock().unwrap();
        let after: u64 = req.cursor.parse().unwrap_or(0);
        let changes = st
            .files
            .iter()
            .filter(|(_, f)| f.1 > after)
            .map(|(path, f)| SharedFileChange {
                file: Some(meta(path, f.0, &f.2)),
                download_url: url(&f.2),
                ..SharedFileChange::default()
            })
            .collect();
        Ok(ListSharedChangesResponse {
            changes,
            next_cursor: st.seq.to_string(),
            expires_at: 0,
        })
    }
}

#[async_trait]
impl ObjectStore for Server {
    async fn upload(
        &self,
        url: &str,
        body: Vec<u8>,
        _sha256: &str,
        _content_type: &str,
    ) -> Result<(), SyncError> {
        self.0.lock().unwrap().objects.insert(url.into(), body);
        Ok(())
    }

    async fn download(&self, url: &str) -> Result<Vec<u8>, SyncError> {
        let st = self.0.lock().unwrap();
        st.objects
            .get(url)
            .cloned()
            .ok_or(SyncError::Store { status: 404 })
    }
}
