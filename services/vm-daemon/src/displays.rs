//! The display each agent's running desktop was started on. `AgentInput` must name it, so a token
//! for one agent cannot drive another agent's desktop.

use std::collections::HashMap;
use std::sync::Mutex;

use crate::desktop::is_ulid;
use crate::error::DesktopError;
use crate::host::{Cmd, Host};

/// Name prefix of the agents' Linux users (`agent-<lowercase id>`).
pub(crate) const USER_PREFIX: &str = "agent-";
/// Name prefix of the agents' desktop units (`magnet-desktop-<lowercase id>.service`).
pub(crate) const UNIT_PREFIX: &str = "magnet-desktop-";
/// Name suffix of the agents' desktop units.
pub(crate) const UNIT_SUFFIX: &str = ".service";

/// Displays of running desktops, by agent (lowercase id).
#[derive(Debug, Default)]
pub struct Displays(Mutex<HashMap<String, i32>>);

impl Displays {
    /// The display recorded for the agent's desktop.
    ///
    /// # Panics
    /// If the mutex is poisoned.
    pub fn of(&self, id: &str) -> Option<i32> {
        self.0.lock().unwrap().get(id).copied()
    }

    /// The agent whose desktop runs on `display`.
    ///
    /// # Panics
    /// If the mutex is poisoned.
    pub fn owner(&self, display: i32) -> Option<String> {
        let displays = self.0.lock().unwrap();
        displays
            .iter()
            .find(|(_, d)| **d == display)
            .map(|(id, _)| id.clone())
    }

    /// Whether an agent other than `id` has a desktop on `display`.
    ///
    /// # Panics
    /// If the mutex is poisoned.
    pub fn taken_by_other(&self, display: i32, id: &str) -> bool {
        let displays = self.0.lock().unwrap();
        displays.iter().any(|(o, d)| *d == display && o != id)
    }

    /// Records that the agent's desktop runs on `display`.
    ///
    /// # Panics
    /// If the mutex is poisoned.
    pub fn record(&self, id: &str, display: i32) {
        self.0.lock().unwrap().insert(id.to_string(), display);
    }

    /// Forgets the agent's desktop.
    ///
    /// # Panics
    /// If the mutex is poisoned.
    pub fn forget(&self, id: &str) {
        self.0.lock().unwrap().remove(id);
    }
}

/// The agent (lowercase id) a desktop unit belongs to; `None` for any other unit name.
fn agent_of_unit(unit: &str) -> Option<&str> {
    let id = unit.strip_prefix(UNIT_PREFIX)?.strip_suffix(UNIT_SUFFIX)?;
    let lower = id.bytes().all(|b| !b.is_ascii_uppercase());
    (lower && is_ulid(&id.to_ascii_uppercase())).then_some(id)
}

/// The display of every loaded desktop unit, by agent (lowercase id), read from systemd: the
/// record a restarted daemon starts from, since the units outlive the daemon.
///
/// # Errors
/// When the units cannot be listed, a unit's name or display cannot be read, or two units name
/// the same display (fail closed: a display that cannot be attributed to one agent must not be
/// handed out).
pub async fn running(
    host: &dyn Host,
    session_bin: &str,
) -> Result<Vec<(String, i32)>, DesktopError> {
    let unread =
        |what: &str| DesktopError::Policy(format!("cannot read the running desktops: {what}"));
    let pattern = format!("{UNIT_PREFIX}*{UNIT_SUFFIX}");
    let list = [
        "list-units",
        "--state=active,activating,reloading",
        "--plain",
        "--no-legend",
        &pattern,
    ];
    let out = host.run(&Cmd::new("systemctl", list)).await?;
    if !out.ok() {
        return Err(unread("list-units failed"));
    }
    let mut found = Vec::new();
    for line in out.stdout.lines().filter(|l| !l.trim().is_empty()) {
        let unit = line.split_whitespace().next().unwrap_or_default();
        let id = agent_of_unit(unit).ok_or_else(|| unread("unexpected unit name"))?;
        let show = ["show", "--property=ExecStart", "--value", unit];
        let shown = host.run(&Cmd::new("systemctl", show)).await?;
        match from_exec_start(&shown.stdout, session_bin) {
            Some(display) if found.iter().any(|(_, d)| *d == display) => {
                return Err(unread("two units on one display"));
            }
            Some(display) if shown.ok() => found.push((id.to_string(), display)),
            _ => return Err(unread("no display in a unit's command line")),
        }
    }
    Ok(found)
}

/// The display a desktop unit was started on, read from its `ExecStart` as printed by
/// `systemctl show --property=ExecStart --value` (`{ path=… ; argv[]=<bin> <display> <socket> ; … }`).
/// `None` unless the command is `session_bin` with a display number.
#[must_use]
pub fn from_exec_start(exec_start: &str, session_bin: &str) -> Option<i32> {
    let argv = exec_start.split("argv[]=").nth(1)?.split(" ;").next()?;
    let mut words = argv.split_whitespace();
    if words.next()? != session_bin {
        return None;
    }
    words.next()?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const BIN: &str = "/usr/local/libexec/magnet/desktop-session";

    #[test]
    fn the_display_is_read_from_the_units_exec_start() {
        let shown = format!(
            "{{ path={BIN} ; argv[]={BIN} 7 /run/magnet/agent-x/vnc.sock ; ignore_errors=no ; \
             start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }}\n"
        );
        assert_eq!(from_exec_start(&shown, BIN), Some(7));
    }

    #[test]
    fn another_command_or_no_display_gives_none() {
        for shown in [
            "",
            "{ path=/bin/sh ; argv[]=/bin/sh 7 /s ; }",
            &format!("{{ path={BIN} ; argv[]={BIN} ; }}"),
            &format!("{{ path={BIN} ; argv[]={BIN} x /s ; }}"),
        ] {
            assert_eq!(from_exec_start(shown, BIN), None, "{shown}");
        }
    }

    #[test]
    fn a_display_has_one_owner_until_forgotten() {
        let d = Displays::default();
        d.record("a", 3);
        assert_eq!((d.of("a"), d.owner(3)), (Some(3), Some("a".into())));
        d.forget("a");
        assert_eq!((d.of("a"), d.owner(3)), (None, None));
    }

    #[tokio::test]
    async fn running_filters_to_active_units_only() {
        use crate::host::{HostError, Limited, Limits, Output};
        use std::sync::Mutex;

        struct CaptureHost(Mutex<Vec<Vec<String>>>);
        #[async_trait::async_trait]
        impl Host for CaptureHost {
            async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
                self.0.lock().unwrap().push(cmd.args.clone());
                Ok(Output {
                    status: 0,
                    stdout: String::new(),
                })
            }
            async fn run_limited(
                &self,
                _cmd: &Cmd,
                _limits: &Limits,
            ) -> Result<Limited, HostError> {
                unreachable!()
            }
            fn exists(&self, _path: &str) -> bool {
                false
            }
        }

        let host = CaptureHost(Mutex::default());
        assert_eq!(running(&host, BIN).await.unwrap(), vec![]);
        let args = &host.0.lock().unwrap()[0];
        assert!(args
            .iter()
            .any(|a| a == "--state=active,activating,reloading"));
        assert!(!args.iter().any(|a| a == "--all"));
    }
}
