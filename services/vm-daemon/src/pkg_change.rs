use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use crate::host::{Cmd, Host};
use crate::install::{is_package_name, DENIED_PACKAGES};
use crate::local_deb::installed_at;
use guard_proto::vmdaemon::v1::{InstalledDeb, LocalDebRequest};

pub const MAX_DEBS: usize = 8;
pub const MAX_DEB_BYTES: u64 = 1 << 30;
pub const DEB_DIR: &str = "/root/.magnet-debs";
const VERSION_MAX_LEN: usize = 128;
const PATH_MAX_LEN: usize = 512;

static COPIES: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Prepared {
    pub path: PathBuf,
    pub sha256: String,
    pub package: String,
    pub version: String,
}

#[must_use]
pub fn deb_candidates(command: &str, home: &Path) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    words(command)
        .into_iter()
        .filter(|w| {
            Path::new(w)
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("deb"))
        })
        .map(|w| resolve(&w, home))
        .filter(|p| seen.insert(p.clone()))
        .take(MAX_DEBS)
        .collect()
}

fn words(command: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut word: Option<String> = None;
    let mut quote: Option<char> = None;
    let mut chars = command.chars();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (None, c) if c.is_whitespace() => out.extend(word.take()),
            (Some(q), c) if c == q => quote = None,
            (None, '\'' | '"') => quote = Some(c),
            (None | Some('"'), '\\') => word.get_or_insert_with(String::new).extend(chars.next()),
            _ => word.get_or_insert_with(String::new).push(c),
        }
        if quote.is_some() {
            word.get_or_insert_with(String::new);
        }
    }
    out.extend(word);
    out
}

fn resolve(word: &str, home: &Path) -> PathBuf {
    let rest = match word.strip_prefix('~') {
        Some(r) if r.is_empty() || r.starts_with('/') => r.trim_start_matches('/'),
        _ => word,
    };
    let joined = home.join(rest);
    joined
        .components()
        .filter(|c| *c != Component::CurDir)
        .collect()
}

pub async fn prepare(host: &Arc<dyn Host>, candidates: &[PathBuf], home: &Path) -> Vec<Prepared> {
    if candidates.is_empty() {
        return Vec::new();
    }
    let home = match ready(host.as_ref(), home).await {
        Ok(home) => home,
        Err(reason) => {
            tracing::warn!(reason, "deb_not_recorded: no deb dir or agent home");
            return Vec::new();
        }
    };
    let mut out = Vec::new();
    for path in candidates {
        match prepare_one(host.as_ref(), path, &home).await {
            Ok(p) => out.push(p),
            Err(reason) => tracing::warn!(path = %path.display(), reason, "deb_not_recorded"),
        }
    }
    out
}

async fn ready(host: &dyn Host, home: &Path) -> Result<PathBuf, String> {
    output(host, Cmd::new("install", ["-d", "-m", "0700", DEB_DIR])).await?;
    real_path(host, home).await
}

async fn prepare_one(host: &dyn Host, path: &Path, home: &Path) -> Result<Prepared, String> {
    check_regular(host, path).await?;
    let real = real_path(host, path).await?;
    if !real.starts_with(home) {
        return Err("outside the agent's home".into());
    }
    check_recordable(&real)?;
    let n = COPIES.fetch_add(1, Ordering::SeqCst);
    let copy = Path::new(DEB_DIR).join(format!("{}-{n}.deb", std::process::id()));
    let staged = stage(host, &real, &copy).await;
    remove(host, &copy).await;
    let (sha256, package, version) = staged?;
    Ok(Prepared {
        path: real,
        sha256,
        package,
        version,
    })
}

fn check_recordable(real: &Path) -> Result<(), String> {
    if real.to_string_lossy().chars().count() > PATH_MAX_LEN {
        return Err("path longer than 512 characters".into());
    }
    Ok(())
}

async fn stage(
    host: &dyn Host,
    real: &Path,
    copy: &Path,
) -> Result<(String, String, String), String> {
    let (src, dst) = (real.to_string_lossy(), copy.to_string_lossy());
    let dd = [
        format!("if={src}"),
        format!("of={dst}"),
        "bs=1M".into(),
        format!("count={}", (MAX_DEB_BYTES >> 20) + 1),
        "iflag=nofollow,nonblock".into(),
        "oflag=nofollow".into(),
        "conv=excl".into(),
        "status=none".into(),
    ];
    output(host, Cmd::new("dd", dd)).await?;
    output(host, Cmd::new("chmod", ["0600", "--", &dst])).await?;
    check_regular(host, copy).await?;
    let sha256 = sha256_of(host, copy).await?;
    let (package, version) = read_fields(host, copy).await?;
    Ok((sha256, package, version))
}

async fn check_regular(host: &dyn Host, path: &Path) -> Result<(), String> {
    let p = path.to_string_lossy();
    let out = output(host, Cmd::new("stat", ["-c", "%F:%s", "--", &p])).await?;
    let (kind, size) = out.trim().rsplit_once(':').unwrap_or_default();
    if kind != "regular file" {
        return Err(format!("not a regular file: {kind}"));
    }
    match size.parse::<u64>() {
        Ok(n) if n <= MAX_DEB_BYTES => Ok(()),
        _ => Err("larger than 1 GiB".into()),
    }
}

async fn real_path(host: &dyn Host, path: &Path) -> Result<PathBuf, String> {
    let p = path.to_string_lossy();
    let out = output(host, Cmd::new("readlink", ["-e", "--", &p])).await?;
    let real = out.trim_end_matches('\n');
    if real.is_empty() {
        return Err("no real path".into());
    }
    Ok(PathBuf::from(real))
}

async fn sha256_of(host: &dyn Host, copy: &Path) -> Result<String, String> {
    let c = copy.to_string_lossy();
    let out = output(host, Cmd::new("sha256sum", ["--", &c])).await?;
    let hash = out.split_whitespace().next().unwrap_or_default();
    if hash.len() != 64 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("malformed sha256sum output".into());
    }
    Ok(hash.to_ascii_lowercase())
}

async fn output(host: &dyn Host, cmd: Cmd) -> Result<String, String> {
    let out = host.run(&cmd).await.map_err(|e| e.to_string())?;
    if !out.ok() {
        return Err(format!("{} exit {}", cmd.program, out.status));
    }
    Ok(out.stdout)
}

async fn read_fields(host: &dyn Host, copy: &Path) -> Result<(String, String), String> {
    let c = copy.to_string_lossy();
    let cmd = Cmd::new("dpkg-deb", ["-f", &c, "Package", "Version"]);
    let out = output(host, cmd).await?;
    let field = |k: &str| out.lines().find_map(|l| l.strip_prefix(k)).map(str::trim);
    let package = field("Package:").unwrap_or_default().to_string();
    let version = field("Version:").unwrap_or_default().to_string();
    if !is_package_name(&package) || DENIED_PACKAGES.contains(&package.as_str()) {
        return Err(format!("package name {package:?} is malformed or denied"));
    }
    if !is_version(&version) {
        return Err("malformed version".into());
    }
    Ok((package, version))
}

fn is_version(v: &str) -> bool {
    !v.is_empty() && v.len() <= VERSION_MAX_LEN && v.chars().all(|c| c.is_ascii_graphic())
}

pub async fn finish(
    host: &Arc<dyn Host>,
    prepared: Vec<Prepared>,
    clean: bool,
) -> Vec<InstalledDeb> {
    if !clean {
        return Vec::new();
    }
    let mut out = Vec::new();
    for p in prepared {
        let req = LocalDebRequest {
            package: p.package.clone(),
            path: p.path.to_string_lossy().into_owned(),
            sha256: p.sha256.clone(),
            version: p.version.clone(),
        };
        if installed_at(host.as_ref(), &req).await {
            out.push(InstalledDeb {
                package: req.package,
                version: req.version,
                path: req.path,
                sha256: req.sha256,
            });
        }
    }
    out
}

async fn remove(host: &dyn Host, copy: &Path) {
    let c = copy.to_string_lossy();
    if let Err(e) = output(host, Cmd::new("rm", ["-f", "--", &c])).await {
        tracing::warn!(copy = %copy.display(), error = %e, "cannot remove a deb copy");
    }
}
