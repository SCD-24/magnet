use std::path::PathBuf;

use crate::desktop::{agent_id_of_user, MAX_AGENT_UID, MIN_AGENT_UID};

/// Maps the uid of a writer to the agent that owns it.
pub trait AgentResolver: Send + Sync {
    /// The agent (ULID) whose Linux user has `uid`.
    fn agent_for_uid(&self, uid: u32) -> Option<String>;
    /// Any agent hosted on this VM; used for pulls and for writes without an agent writer.
    fn any_agent(&self) -> Option<String>;
    /// Whether the agent `agent_id` (ULID) has a user on this VM.
    fn has_agent(&self, agent_id: &str) -> bool;
}

/// [`AgentResolver`] reading a `passwd` file: users `agent-<id>` with an agent uid.
#[derive(Debug, Clone)]
pub struct PasswdResolver {
    path: PathBuf,
}

impl PasswdResolver {
    /// Resolver over `/etc/passwd`.
    #[must_use]
    pub fn system() -> Self {
        Self::new("/etc/passwd")
    }

    /// Resolver over the passwd file at `path`.
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    fn agents(&self) -> Vec<(u32, String)> {
        let text = std::fs::read_to_string(&self.path).unwrap_or_default();
        text.lines()
            .filter_map(|line| {
                let mut f = line.split(':');
                let name = f.next()?;
                let uid: u32 = f.nth(1)?.parse().ok()?;
                if !(MIN_AGENT_UID..=MAX_AGENT_UID).contains(&uid) {
                    return None;
                }
                Some((uid, agent_id_of_user(name)?))
            })
            .collect()
    }
}

impl AgentResolver for PasswdResolver {
    fn agent_for_uid(&self, uid: u32) -> Option<String> {
        self.agents()
            .into_iter()
            .find(|(u, _)| *u == uid)
            .map(|(_, a)| a)
    }

    fn any_agent(&self) -> Option<String> {
        self.agents().into_iter().map(|(_, a)| a).next()
    }

    fn has_agent(&self, agent_id: &str) -> bool {
        self.agents().iter().any(|(_, a)| a == agent_id)
    }
}

/// Group id of `name` in the text of a `group` file.
#[must_use]
pub fn gid_of_group(group_file: &str, name: &str) -> Option<u32> {
    group_file.lines().find_map(|line| {
        let mut f = line.split(':');
        (f.next()? == name).then(|| f.nth(1)?.parse().ok())?
    })
}
