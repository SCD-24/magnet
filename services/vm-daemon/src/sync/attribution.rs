use super::Syncer;

const AGENTS_DIR: &str = "agents/";

pub(super) fn folder_agent(rel: &str) -> Option<&str> {
    let (id, rest) = rel.strip_prefix(AGENTS_DIR)?.split_once('/')?;
    (!id.is_empty() && !rest.is_empty()).then_some(id)
}

pub(super) fn own_folder(agent: &str) -> String {
    format!("{AGENTS_DIR}{agent}/")
}

impl Syncer {
    pub(super) fn attribute(&self, uid: Option<u32>, rel: &str) -> Option<String> {
        self.writer_agent(uid)
            .or_else(|| self.folder_owner(rel))
            .or_else(|| self.default_agent())
    }

    pub(super) fn attribute_move(&self, uid: Option<u32>, from: &str, to: &str) -> Option<String> {
        self.writer_agent(uid)
            .or_else(|| self.folder_owner(to))
            .or_else(|| self.folder_owner(from))
            .or_else(|| self.default_agent())
    }

    fn writer_agent(&self, uid: Option<u32>) -> Option<String> {
        uid.and_then(|u| self.agents.agent_for_uid(u))
    }

    fn folder_owner(&self, rel: &str) -> Option<String> {
        folder_agent(rel)
            .filter(|id| self.agents.has_agent(id))
            .map(str::to_string)
    }
}
