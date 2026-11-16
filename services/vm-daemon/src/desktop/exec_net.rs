//! Registry access: units that may reach only the package registries, through a per-agent
//! network namespace and its relay.

use std::path::Path;

use super::input::{bad_input, user_name};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::Cmd;
use crate::registry_net::Namespaces;
use crate::sync::safe_fs;
use crate::transport::Transport;

/// The package cache folders a registries unit may write, relative to the agent's home.
const CACHE_DIRS: [&str; 8] = [
    ".npm",
    ".cache",
    ".cargo/registry",
    ".cargo/git",
    ".local/share/pnpm",
    "go/pkg/mod",
    ".m2",
    ".gradle/caches",
];
/// Makes each positional argument a folder (mode 0700, parents included) when it is missing. A
/// folder that cannot be made is left to the check that follows.
const MAKE_DIRS_SCRIPT: &str =
    "umask 077; for d do /bin/mkdir -p -- \"$d\" 2>/dev/null; done; exit 0";
/// The `setpriv` flags after the uid and gid, up to the script: no supplementary groups, no new
/// privileges and an empty environment.
const MAKE_DIRS_FLAGS: [&str; 7] = [
    "--clear-groups",
    "--no-new-privs",
    "--",
    "env",
    "-i",
    "/bin/sh",
    "-c",
];
/// Keeps npm from the audit and funding requests, which the registries path does not allow.
const NPM_QUIET_ENV: &str = "Environment=npm_config_audit=false npm_config_fund=false";

/// State of the per-agent registry namespaces.
#[derive(Debug, Default)]
pub(super) struct Registries {
    /// Which agents' namespaces and relays are set up.
    namespaces: Namespaces,
}

/// Whether `cwd_rel` can stand inside a systemd property value: no whitespace, control
/// character, `:`, `,` or backslash.
fn fits_a_property(cwd_rel: &str) -> bool {
    !cwd_rel
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, ':' | ',' | '\\'))
}

/// Whether `rel` under `home` is a directory owned by `uid` with no symlink anywhere in its path.
fn is_agent_dir(home: &str, rel: &str, uid: u32) -> bool {
    matches!(
        safe_fs::open_read(Path::new(home), rel),
        Ok(Some(opened)) if opened.is_dir && opened.uid == uid
    )
}

/// `setpriv` of [`MAKE_DIRS_SCRIPT`] as `uid` over `paths`, which are positional arguments.
fn make_dirs_cmd(uid: u32, paths: impl IntoIterator<Item = String>) -> Cmd {
    let mut argv = vec![format!("--reuid={uid}"), format!("--regid={uid}")];
    argv.extend(MAKE_DIRS_FLAGS.map(String::from));
    argv.extend([MAKE_DIRS_SCRIPT, "sh"].map(String::from));
    argv.extend(paths);
    Cmd::new("setpriv", argv)
}

impl DesktopManager {
    /// The systemd properties of a unit that may reach only the package registries from the
    /// agent's folder `cwd_rel`.
    pub(super) async fn registries_props(
        &self,
        id: &str,
        cwd_rel: &str,
    ) -> Result<Vec<String>, DesktopError> {
        if !fits_a_property(cwd_rel) {
            return Err(bad_input("malformed input arguments"));
        }
        self.require_vsock()?;
        let Some(uid) = self.home_owner(&user_name(id)).await? else {
            return Err(bad_input("the agent has no home"));
        };
        self.registries_props_as(id, cwd_rel, uid).await
    }

    /// [`Self::registries_props`] for the agent whose home `uid` owns, once `cwd_rel` fits a
    /// property: checks the folder, makes and checks the cache folders, then sets up the
    /// namespace.
    async fn registries_props_as(
        &self,
        id: &str,
        cwd_rel: &str,
        uid: u32,
    ) -> Result<Vec<String>, DesktopError> {
        let home = self.home(&user_name(id));
        if !is_agent_dir(&home, cwd_rel, uid) {
            return Err(bad_input("the folder is not a directory of the agent"));
        }
        let caches = self.agent_caches(&home, uid).await?;
        let netns = self.registries_netns(id).await?;
        // Exactly the path that was checked, never a re-derived one.
        let folder = format!("{home}/{cwd_rel}");
        let mut props = vec![
            format!("NetworkNamespacePath={netns}"),
            format!("ReadOnlyPaths={home}"),
            format!("ReadWritePaths={folder}"),
        ];
        props.extend(
            caches
                .iter()
                .map(|cache| format!("ReadWritePaths=-{cache}")),
        );
        props.push(format!("ReadOnlyPaths=-{folder}/.git"));
        props.push(NPM_QUIET_ENV.to_string());
        Ok(props)
    }

    /// The absolute package cache folders under `home` a unit of `uid` may write: the missing
    /// ones are made as the agent, and one that is then not the agent's own directory, or has a
    /// symlink in its path, is left out.
    async fn agent_caches(&self, home: &str, uid: u32) -> Result<Vec<String>, DesktopError> {
        let paths = CACHE_DIRS.map(|rel| format!("{home}/{rel}"));
        let out = self.host.run(&make_dirs_cmd(uid, paths.clone())).await?;
        if !out.ok() {
            tracing::warn!(status = out.status, "cannot make the package cache folders");
        }
        let checked = CACHE_DIRS.iter().zip(paths);
        Ok(checked
            .filter(|(rel, _)| is_agent_dir(home, rel, uid))
            .map(|(_, path)| path)
            .collect())
    }

    /// Makes sure the agent's registry namespace and its relay exist and returns the namespace
    /// path `/run/netns/magnet-reg-<id>`.
    pub(super) async fn registries_netns(&self, id: &str) -> Result<String, DesktopError> {
        self.require_vsock()?;
        let namespaces = &self.registries.namespaces;
        namespaces.ensure(self.host.as_ref(), id).await
    }

    /// Refuses registries on any transport but vsock: only it has the egress relay.
    fn require_vsock(&self) -> Result<(), DesktopError> {
        if self.cfg.transport == Transport::Vsock {
            Ok(())
        } else {
            Err(DesktopError::Policy(
                "registries need the vsock transport".into(),
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io;
    use std::os::unix::fs::symlink;
    use std::sync::Arc;

    use super::super::session::DesktopConfig;
    use super::super::session_tests::{strings, AGENT, USER};
    use super::*;
    use crate::host::FakeHost;

    const ID: &str = "01arz3ndektsv4rrffq69g5faw";
    const NETNS: &str = "NetworkNamespacePath=/run/netns/magnet-reg-01arz3ndektsv4rrffq69g5faw";

    /// A bind that needs no namespace: any free loopback port.
    fn loopback_bind(_netns: &Path) -> io::Result<std::net::TcpListener> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        listener.set_nonblocking(true)?;
        Ok(listener)
    }

    /// A manager on `transport` over a temp home root, the agent's home path in it (holding the
    /// folder `proj`) and the uid that owns what the test creates.
    struct Setup {
        manager: DesktopManager,
        host: Arc<FakeHost>,
        home: String,
        uid: u32,
        _root: tempfile::TempDir,
    }

    fn setup(transport: Transport) -> Setup {
        let root = tempfile::tempdir().unwrap();
        let cfg = DesktopConfig {
            home_root: root.path().to_str().unwrap().into(),
            transport,
            ..DesktopConfig::default()
        };
        let host = Arc::new(FakeHost::new());
        let mut manager = DesktopManager::new(host.clone(), cfg);
        manager.registries.namespaces = Namespaces::with_bind(loopback_bind);
        let home = manager.home(USER);
        fs::create_dir_all(format!("{home}/proj")).unwrap();
        // SAFETY: geteuid has no preconditions and cannot fail.
        let uid = unsafe { libc::geteuid() };
        Setup {
            manager,
            host,
            home,
            uid,
            _root: root,
        }
    }

    fn invalid(message: &str) -> DesktopError {
        DesktopError::InvalidArgument(message.into())
    }

    #[test]
    fn the_test_agent_is_the_shared_one() {
        assert_eq!(ID, AGENT.to_ascii_lowercase());
    }

    #[tokio::test]
    async fn the_properties_come_in_order_with_dashed_caches_and_git() {
        let s = setup(Transport::Vsock);
        let home = &s.home;
        fs::create_dir_all(format!("{home}/.npm")).unwrap();
        fs::create_dir_all(format!("{home}/.cargo/registry")).unwrap();
        let props = s.manager.registries_props_as(ID, "proj", s.uid).await;
        let expected = [
            NETNS.to_string(),
            format!("ReadOnlyPaths={home}"),
            format!("ReadWritePaths={home}/proj"),
            format!("ReadWritePaths=-{home}/.npm"),
            format!("ReadWritePaths=-{home}/.cargo/registry"),
            format!("ReadOnlyPaths=-{home}/proj/.git"),
            "Environment=npm_config_audit=false npm_config_fund=false".to_string(),
        ];
        assert_eq!(props.unwrap(), expected);
    }

    #[tokio::test]
    async fn the_caches_are_made_as_the_agent_before_the_namespace_is_set_up() {
        let s = setup(Transport::Vsock);
        s.manager
            .registries_props_as(ID, "proj", s.uid)
            .await
            .unwrap();
        let calls = s.host.calls();
        assert_eq!(calls[0].program, "setpriv");
        let uid = s.uid;
        let head = strings(&[
            &format!("--reuid={uid}"),
            &format!("--regid={uid}"),
            "--clear-groups",
            "--no-new-privs",
            "--",
            "env",
            "-i",
            "/bin/sh",
            "-c",
            MAKE_DIRS_SCRIPT,
            "sh",
        ]);
        let paths = CACHE_DIRS.map(|rel| format!("{}/{rel}", s.home));
        assert_eq!(calls[0].args, [head, paths.to_vec()].concat());
        assert!(!MAKE_DIRS_SCRIPT.contains(&s.home));
        assert!(calls[1].line().starts_with("ip netns add "), "{calls:?}");
    }

    #[tokio::test]
    async fn a_folder_that_cannot_stand_in_a_property_is_refused_before_the_host() {
        let s = setup(Transport::Vsock);
        for cwd in ["a b", "a\tb", "a\u{7}b", "a:b", "a,b", "a\\b"] {
            let err = s.manager.registries_props(ID, cwd).await.unwrap_err();
            assert_eq!(err, invalid("malformed input arguments"), "{cwd:?}");
        }
        assert!(s.host.lines().is_empty(), "{:?}", s.host.lines());
    }

    #[tokio::test]
    async fn a_missing_foreign_owned_or_symlinked_folder_is_refused() {
        let s = setup(Transport::Vsock);
        let home = &s.home;
        fs::write(format!("{home}/file"), "x").unwrap();
        symlink(format!("{home}/proj"), format!("{home}/link")).unwrap();
        fs::create_dir_all(format!("{home}/link/sub")).unwrap();
        let refused = invalid("the folder is not a directory of the agent");
        let other = s.uid + 1;
        let cases = [
            ("none", s.uid),
            ("file", s.uid),
            ("link", s.uid),
            ("link/sub", s.uid),
            ("proj", other),
        ];
        for (cwd, uid) in cases {
            let err = s.manager.registries_props_as(ID, cwd, uid).await;
            assert_eq!(err.unwrap_err(), refused, "{cwd}");
        }
        assert!(s.host.lines().is_empty(), "{:?}", s.host.lines());
    }

    #[tokio::test]
    async fn the_owner_of_the_home_is_the_one_the_folder_is_checked_against() {
        let s = setup(Transport::Vsock);
        // The host names an agent uid that owns the home; the test's own uid owns the folder.
        s.host.reply("stat -c %u", 0, "20001\n");
        let err = s.manager.registries_props(ID, "proj").await.unwrap_err();
        assert_eq!(err, invalid("the folder is not a directory of the agent"));
        s.host.reply("stat -c %u", 1, "");
        let err = s.manager.registries_props(ID, "proj").await.unwrap_err();
        assert_eq!(err, invalid("the agent has no home"));
    }

    #[tokio::test]
    async fn a_symlinked_or_foreign_cache_folder_is_left_out() {
        let s = setup(Transport::Vsock);
        let home = &s.home;
        fs::create_dir_all(format!("{home}/elsewhere/registry")).unwrap();
        symlink(format!("{home}/elsewhere"), format!("{home}/.npm")).unwrap();
        symlink(format!("{home}/elsewhere"), format!("{home}/.cargo")).unwrap();
        fs::write(format!("{home}/.m2"), "x").unwrap();
        fs::create_dir_all(format!("{home}/.cache")).unwrap();
        let caches = s.manager.agent_caches(home, s.uid).await.unwrap();
        assert_eq!(caches, [format!("{home}/.cache")]);
        let caches = s.manager.agent_caches(home, s.uid + 1).await.unwrap();
        assert!(caches.is_empty(), "{caches:?}");
    }

    #[tokio::test]
    async fn registries_on_the_tcp_transport_are_refused_before_the_host() {
        let s = setup(Transport::Tcp);
        let refused = DesktopError::Policy("registries need the vsock transport".into());
        let err = s.manager.registries_props(ID, "proj").await.unwrap_err();
        assert_eq!(err, refused);
        let err = s.manager.registries_netns(ID).await.unwrap_err();
        assert_eq!(err, refused);
        assert!(s.host.lines().is_empty(), "{:?}", s.host.lines());
    }
}
