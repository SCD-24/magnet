//! What the Computer Runtime asks of an agent's program logs without an action token: only their
//! file metadata (size and modification time), so it can tell whether a program wrote output since
//! it last looked. The content of a log is never read here and never leaves the VM.

use std::time::Duration;

use super::input::{bad_input, user_name, validate_agent};
use super::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, HostError, Limits};
use token_verify::input::program_name_ok;

/// Most names one request may carry: an agent has at most
/// [`super::MAX_PROGRAMS_PER_AGENT`] programs, so this leaves room.
pub const LOG_MARKS_MAX_NAMES: usize = 16;

const LOG_MARKS_LIMITS: Limits = Limits {
    timeout: Duration::from_secs(5),
    max_stdout: 4 * 1024,
    max_stderr: 1024,
};

/// Prints `<type>|<size>|<mtime>` of each log path in `"$@"` with `stat` and no `-L`, so a symlink
/// is reported as itself (`symbolic link`) and never followed at the log's own path; `-` for a path
/// `stat` cannot read. Runs as the agent. One line per path, in order.
pub(super) const MARKS_READER: &str =
    r#"for f; do stat -c '%F|%s|%.9Y' -- "$f" 2>/dev/null || echo -; done"#;

/// The size and modification time of one program's log file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramLogMark {
    /// The program's name.
    pub name: String,
    /// Size in bytes.
    pub size: i64,
    /// Modification time in nanoseconds since the Unix epoch.
    pub mtime_ns: i64,
}

/// `seconds.nanoseconds` (as `stat -c %.9Y` prints it) in nanoseconds.
fn nanos_of(mtime: &str) -> Option<i64> {
    let (secs, frac) = mtime.split_once('.')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(secs) || frac.len() != 9 || !digits(frac) {
        return None;
    }
    secs.parse::<i64>()
        .ok()?
        .checked_mul(1_000_000_000)?
        .checked_add(frac.parse::<i64>().ok()?)
}

/// The mark of one `stat` output line; `None` for anything but a regular file.
pub(super) fn parse_line(name: &str, line: &str) -> Option<ProgramLogMark> {
    let mut parts = line.split('|');
    let (kind, size, mtime) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || !kind.starts_with("regular") {
        return None;
    }
    let digits = !size.is_empty() && size.bytes().all(|b| b.is_ascii_digit());
    Some(ProgramLogMark {
        name: name.to_owned(),
        size: digits.then(|| size.parse().ok()).flatten()?,
        mtime_ns: nanos_of(mtime)?,
    })
}

impl DesktopManager {
    /// The size and modification time of the log of each of the agent's programs in `names`, read
    /// with the agent's own uid (the one that owns its home, as for `program_logs`) and without
    /// following a symlink at the log's own path. A program whose log is missing, is not a regular
    /// file or cannot be read is left out; so is every program when the agent has no home.
    ///
    /// # Errors
    /// On an invalid agent, more than [`LOG_MARKS_MAX_NAMES`] names or an invalid name, when the
    /// home's owner is not an agent uid, or when `stat` cannot run or does not finish in time.
    pub async fn program_log_marks(
        &self,
        agent_id: &str,
        names: &[String],
    ) -> Result<Vec<ProgramLogMark>, DesktopError> {
        let id = validate_agent(agent_id)?;
        if names.len() > LOG_MARKS_MAX_NAMES || !names.iter().all(|n| program_name_ok(n)) {
            return Err(bad_input("malformed log mark names"));
        }
        if names.is_empty() {
            return Ok(Vec::new());
        }
        let user = user_name(&id);
        let Some(uid) = self.home_owner(&user).await? else {
            return Ok(Vec::new());
        };
        let out = self
            .host
            .run_limited(&self.marks_cmd(uid, &user, names), &LOG_MARKS_LIMITS)
            .await?;
        if out.timed_out || out.status != Some(0) {
            return Err(DesktopError::Host(HostError(
                "program log marks unavailable".into(),
            )));
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        let lines = stdout.lines().chain(std::iter::repeat(""));
        let marks = names.iter().zip(lines);
        Ok(marks
            .filter_map(|(name, line)| parse_line(name, line))
            .collect())
    }

    fn marks_cmd(&self, uid: u32, user: &str, names: &[String]) -> Cmd {
        let (set_uid, set_gid) = (format!("--reuid={uid}"), format!("--regid={uid}"));
        let mut args = vec![
            set_uid,
            set_gid,
            "--clear-groups".into(),
            "--no-new-privs".into(),
            "--".into(),
            "env".into(),
            "-i".into(),
            "/bin/sh".into(),
            "-c".into(),
            MARKS_READER.into(),
            "program".into(),
        ];
        args.extend(names.iter().map(|n| self.log_file(user, n)));
        Cmd::new("setpriv", args)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nanoseconds_are_read_only_from_the_exact_stat_format() {
        assert_eq!(
            nanos_of("1795214849.000000001"),
            Some(1_795_214_849_000_000_001)
        );
        for bad in [
            "",
            "1.5",
            "1795214849",
            "a.000000000",
            "1.00000000x",
            "-1.000000000",
        ] {
            assert_eq!(nanos_of(bad), None, "{bad}");
        }
    }

    #[test]
    fn only_a_regular_file_line_is_a_mark() {
        let line = "regular file|120|1795214849.000000001";
        let mark = parse_line("web", line).unwrap();
        assert_eq!((mark.size, mark.mtime_ns), (120, 1_795_214_849_000_000_001));
        assert!(parse_line("web", "regular empty file|0|1.000000000").is_some());
        for bad in [
            "symbolic link|7|1795214849.000000001",
            "directory|4096|1795214849.000000001",
            "fifo|0|1795214849.000000001",
            "-",
            "",
            "regular file|x|1795214849.000000001",
            "regular file|1|2|3",
        ] {
            assert_eq!(parse_line("web", bad), None, "{bad}");
        }
    }
}
