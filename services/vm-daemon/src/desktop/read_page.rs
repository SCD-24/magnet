use std::io::Read;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use super::exec::EXEC_UNIT_GRACE_S;
use super::input::{bad_input, slice_name, user_name, InputOutput, CONTENT_TYPE_JSON};
use super::read_page_markdown::{page_of, Page};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::{Cmd, Host, HostError, Limited, Limits};
use crate::shared::run_ok;
use crate::transport::EGRESS_PROXY_URL;

pub(super) const READ_PAGE_MAX_CHARS: usize = 8000;
pub(super) const READ_PAGE_URL_MAX_BYTES: usize = 8192;
pub(super) const READ_PAGE_TIMEOUT: Duration = Duration::from_secs(60);
pub(super) const READ_PAGE_STEP_TIMEOUT: Duration = Duration::from_secs(60);
pub(super) const READ_PAGE_DOM_MAX_BYTES: usize = 5 * 1024 * 1024;
const STEP_STDERR_MAX_BYTES: usize = 16 * 1024;
const STEP_STDOUT_MAX_BYTES: usize = 16 * 1024;
const VIRTUAL_TIME_BUDGET_MS: u32 = 5_000;
pub(super) const AGENT_PROFILE_DIR: &str = ".config/chromium-profile";
pub(super) const READ_PAGE_DIR_PREFIX: &str = ".magnet-read-page-";
pub(super) const READ_PAGE_UNIT_PREFIX: &str = "magnet-read-page-";
pub(super) const SINGLETON_FILES: [&str; 3] =
    ["SingletonLock", "SingletonSocket", "SingletonCookie"];
const RUN_ID_BYTES: usize = 16;
const USE_LOGIN_TRUE: &str = "true";
const USE_LOGIN_FALSE: &str = "false";
const UNIT_FLAGS: [&str; 4] = ["--collect", "--quiet", "--wait", "--pipe"];
const STEP_MKDIR: &str = "mkdir";
const STEP_COPY: &str = "copy";
const STEP_UNLOCK: &str = "unlock";
pub(super) const STEP_DUMP: &str = "dump";
const STEP_CLEAN: &str = "clean";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ReadPage {
    pub(super) url: String,
    pub(super) offset: usize,
    pub(super) max_chars: usize,
    pub(super) use_login: bool,
}

pub(super) fn parse(args: &[String]) -> Result<ReadPage, DesktopError> {
    let malformed = || bad_input("malformed input arguments");
    let [url, offset, max_chars, use_login] = args else {
        return Err(malformed());
    };
    if !url_ok(url) {
        return Err(bad_input("url must be an absolute http or https URL"));
    }
    let max_chars = count(max_chars).ok_or_else(malformed)?;
    let use_login = match use_login.as_str() {
        USE_LOGIN_FALSE => false,
        USE_LOGIN_TRUE => true,
        _ => return Err(malformed()),
    };
    Ok(ReadPage {
        url: url.clone(),
        offset: count(offset).ok_or_else(malformed)?,
        max_chars: max_chars.clamp(1, READ_PAGE_MAX_CHARS),
        use_login,
    })
}

fn count(s: &str) -> Option<usize> {
    (!s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
        .then(|| s.parse::<usize>().unwrap_or(usize::MAX))
}

pub(super) fn url_ok(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    url.len() <= READ_PAGE_URL_MAX_BYTES
        && (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        && !host.is_empty()
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Window {
    pub(super) text: String,
    pub(super) total_chars: usize,
    pub(super) next_offset: Option<usize>,
}

pub(super) fn window(markdown: &str, offset: usize, max_chars: usize) -> Window {
    let total_chars = markdown.chars().count();
    let text: String = markdown.chars().skip(offset).take(max_chars).collect();
    let end = offset.saturating_add(text.chars().count());
    Window {
        text,
        total_chars,
        next_offset: (end < total_chars).then_some(end),
    }
}

fn page_result(page: &Page, req: &ReadPage) -> Vec<u8> {
    let w = window(&page.markdown, req.offset, req.max_chars);
    serde_json::json!({
        "title": page.title,
        "final_url": req.url,
        "markdown": w.text,
        "total_chars": w.total_chars,
        "next_offset": w.next_offset,
    })
    .to_string()
    .into_bytes()
}

pub(super) fn chromium_argv(dir: &str, url: &str) -> Vec<String> {
    vec![
        "chromium".into(),
        "--headless=new".into(),
        "--dump-dom".into(),
        format!("--user-data-dir={dir}"),
        "--no-first-run".into(),
        "--disable-dev-shm-usage".into(),
        "--disable-background-networking".into(),
        "--disable-component-update".into(),
        format!("--proxy-server={EGRESS_PROXY_URL}"),
        format!("--virtual-time-budget={VIRTUAL_TIME_BUDGET_MS}"),
        url.into(),
    ]
}

pub(super) struct DirGuard {
    host: Arc<dyn Host>,
    remove: Option<Cmd>,
}

impl DirGuard {
    pub(super) fn new(host: Arc<dyn Host>, remove: Cmd) -> Self {
        Self {
            host,
            remove: Some(remove),
        }
    }

    pub(super) async fn remove(mut self) {
        if let Some(cmd) = self.remove.take() {
            remove_dir(self.host.as_ref(), &cmd).await;
        }
    }
}

impl Drop for DirGuard {
    fn drop(&mut self) {
        let (Some(cmd), Ok(rt)) = (self.remove.take(), tokio::runtime::Handle::try_current())
        else {
            return;
        };
        let host = self.host.clone();
        rt.spawn(async move { remove_dir(host.as_ref(), &cmd).await });
    }
}

async fn remove_dir(host: &dyn Host, cmd: &Cmd) {
    if let Err(e) = run_ok(host, cmd).await {
        tracing::warn!(error = %e, "cannot remove a read_page profile");
    }
}

fn new_run_id() -> Result<String, DesktopError> {
    let mut random = [0_u8; RUN_ID_BYTES];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut random))
        .map_err(|e| HostError(format!("read /dev/urandom: {e}")))?;
    Ok(hex::encode(random))
}

struct PageRun<'a> {
    id: &'a str,
    dir: &'a str,
    n: u64,
}

impl DesktopManager {
    pub(super) async fn read_page(
        &self,
        id: &str,
        req: &ReadPage,
    ) -> Result<InputOutput, DesktopError> {
        let dir = format!(
            "{}/{READ_PAGE_DIR_PREFIX}{}",
            self.home(&user_name(id)),
            new_run_id()?
        );
        let n = self.exec_counter.fetch_add(1, Ordering::SeqCst) + 1;
        let run = PageRun { id, dir: &dir, n };
        let rm = ["rm", "-rf", "--one-file-system", "--", dir.as_str()].map(String::from);
        let guard = DirGuard::new(
            self.host.clone(),
            self.page_unit(&run, STEP_CLEAN, rm.to_vec()),
        );
        let dumped = self.render(&run, req).await;
        guard.remove().await;
        let page = convert(dumped?).await?;
        Ok(InputOutput {
            result: page_result(&page, req),
            content_type: CONTENT_TYPE_JSON,
        })
    }

    async fn render(&self, run: &PageRun<'_>, req: &ReadPage) -> Result<Vec<u8>, DesktopError> {
        run_ok(self.host.as_ref(), &self.agent_slice_limits(run.id)).await?;
        let mkdir = ["mkdir", "-m", "0700", "--", run.dir].map(String::from);
        self.run_step(run, STEP_MKDIR, mkdir.to_vec(), STEP_STDOUT_MAX_BYTES)
            .await?;
        if req.use_login {
            self.copy_profile(run).await?;
        }
        let argv = chromium_argv(run.dir, &req.url);
        let out = self
            .run_step(run, STEP_DUMP, argv, READ_PAGE_DOM_MAX_BYTES)
            .await?;
        Ok(out.stdout)
    }

    async fn copy_profile(&self, run: &PageRun<'_>) -> Result<(), DesktopError> {
        let profile = format!("{}/{AGENT_PROFILE_DIR}/.", self.home(&user_name(run.id)));
        let cp = ["cp", "-a", "--", profile.as_str(), run.dir].map(String::from);
        self.run_step(run, STEP_COPY, cp.to_vec(), STEP_STDOUT_MAX_BYTES)
            .await?;
        let locks = SINGLETON_FILES.iter().map(|f| format!("{}/{f}", run.dir));
        let rm: Vec<String> = ["rm", "-f", "--"]
            .map(String::from)
            .into_iter()
            .chain(locks)
            .collect();
        self.run_step(run, STEP_UNLOCK, rm, STEP_STDOUT_MAX_BYTES)
            .await?;
        Ok(())
    }

    async fn run_step(
        &self,
        run: &PageRun<'_>,
        step: &str,
        argv: Vec<String>,
        max_stdout: usize,
    ) -> Result<Limited, DesktopError> {
        let limits = Limits {
            timeout: step_timeout(step),
            max_stdout,
            max_stderr: STEP_STDERR_MAX_BYTES,
        };
        let cmd = self.page_unit(run, step, argv);
        let out = self.host.run_limited(&cmd, &limits).await?;
        if out.timed_out {
            self.stop_page_unit(run, step).await;
        }
        step_result(step, out)
    }

    async fn stop_page_unit(&self, run: &PageRun<'_>, step: &str) {
        let unit = format!("{}.service", unit_name(run, step));
        tracing::warn!(user = %user_name(run.id), unit, "read_page step timed out");
        let stop_cmd = Cmd::new("systemctl", ["stop", unit.as_str()]);
        if let Err(e) = run_ok(self.host.as_ref(), &stop_cmd).await {
            tracing::error!(unit, error = %e, "cannot stop the timed-out read_page unit");
        }
    }

    fn page_unit(&self, run: &PageRun<'_>, step: &str, argv: Vec<String>) -> Cmd {
        let user = user_name(run.id);
        let grace = EXEC_UNIT_GRACE_S.unsigned_abs();
        let runtime = format!("RuntimeMaxSec={}", step_timeout(step).as_secs() + grace);
        let mut unit_args: Vec<String> = vec![
            format!("--unit={}", unit_name(run, step)),
            format!("--slice={}", slice_name(run.id)),
            format!("--uid={user}"),
            format!("--gid={user}"),
            format!("--working-directory={}", self.home(&user)),
        ];
        unit_args.extend(UNIT_FLAGS.map(String::from));
        let props = self
            .sandbox_props(&user, false)
            .into_iter()
            .chain([runtime]);
        unit_args.extend(props.flat_map(|p| ["--property".to_string(), p]));
        unit_args.push("--".into());
        unit_args.extend(argv);
        Cmd::new("systemd-run", unit_args)
    }
}

fn step_result(step: &str, out: Limited) -> Result<Limited, DesktopError> {
    if out.timed_out {
        let timed_out = format!("read_page {step} timed out");
        return Err(DesktopError::Host(HostError(timed_out)));
    }
    match out.status {
        Some(0) => Ok(out),
        status => Err(DesktopError::CommandFailed {
            cmd: format!("read_page {step}"),
            status: status.unwrap_or(-1),
        }),
    }
}

async fn convert(dom: Vec<u8>) -> Result<Page, DesktopError> {
    let dom = String::from_utf8_lossy(&dom).into_owned();
    tokio::task::spawn_blocking(move || page_of(&dom))
        .await
        .map_err(|e| HostError(format!("read_page conversion failed: {e}")))?
}

fn step_timeout(step: &str) -> Duration {
    if step == STEP_DUMP {
        READ_PAGE_TIMEOUT
    } else {
        READ_PAGE_STEP_TIMEOUT
    }
}

fn unit_name(run: &PageRun<'_>, step: &str) -> String {
    format!("{READ_PAGE_UNIT_PREFIX}{step}-{}-{}", run.id, run.n)
}
