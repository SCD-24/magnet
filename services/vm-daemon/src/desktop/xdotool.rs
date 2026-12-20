use serde_json::Map;

use super::input::{bad_input, is_int, user_name, InputOutput};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::Cmd;
use crate::shared::run_ok;
use token_verify::input::{SCROLL_AMOUNT_MAX, SCROLL_AMOUNT_MIN};

const TYPE_DELAY_MS: &str = "5";
const SCROLL_DELAY_MS: &str = "50";

fn is_button(s: &str) -> bool {
    matches!(s, "1" | "2" | "3")
}

fn is_key_combo(combo: &str) -> bool {
    !combo.is_empty()
        && combo.len() <= 64
        && combo
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '+')
}

fn click_args(b: &str, at: &[&str]) -> Result<Vec<String>, DesktopError> {
    let argv: &[&str] = match at {
        [] => &["click", b],
        [x, y] if is_int(x) && is_int(y) => &["mousemove", x, y, "click", b],
        _ => return Err(bad_input("malformed input arguments")),
    };
    Ok(argv.iter().map(|s| (*s).to_string()).collect())
}

fn scroll_extent<'a>(rest: &[&'a str]) -> Option<(i64, Option<(&'a str, &'a str)>)> {
    let amount = |s: &str| {
        let n = s.parse::<i64>().ok().filter(|_| is_int(s))?;
        (SCROLL_AMOUNT_MIN..=SCROLL_AMOUNT_MAX)
            .contains(&n)
            .then_some(n)
    };
    match rest {
        [] => Some((SCROLL_AMOUNT_MIN, None)),
        [n] => Some((amount(n)?, None)),
        [n, x, y] if is_int(x) && is_int(y) => Some((amount(n)?, Some((x, y)))),
        _ => None,
    }
}

fn scroll_args(dir: &str, rest: &[&str]) -> Result<Vec<String>, DesktopError> {
    let button = match dir {
        "up" => "4",
        "down" => "5",
        "left" => "6",
        "right" => "7",
        _ => return Err(bad_input("malformed input arguments")),
    };
    let (amount, at) = scroll_extent(rest).ok_or_else(|| bad_input("malformed input arguments"))?;
    let mut argv: Vec<String> = Vec::new();
    if let Some((x, y)) = at {
        argv.extend(["mousemove".into(), x.into(), y.into()]);
    }
    argv.push("click".into());
    if amount > SCROLL_AMOUNT_MIN {
        let repeat = amount.to_string();
        argv.extend(["--repeat", &repeat, "--delay", SCROLL_DELAY_MS].map(String::from));
    }
    argv.push(button.into());
    Ok(argv)
}

fn typed_text_len(cmd_args: &[String]) -> Option<usize> {
    let at = cmd_args.iter().position(|a| a == "xdotool")?;
    match &cmd_args[at + 1..] {
        [kind, .., text] if kind == "type" => Some(text.len()),
        _ => None,
    }
}

fn redact_typed_text(err: DesktopError, cmd: &Cmd, typed: Option<usize>) -> DesktopError {
    let (Some(len), DesktopError::CommandFailed { status, .. }) = (typed, &err) else {
        return err;
    };
    let mut shown = cmd.clone();
    if let Some(text) = shown.args.last_mut() {
        *text = format!("<{len} bytes>");
    }
    DesktopError::CommandFailed {
        cmd: shown.line(),
        status: *status,
    }
}

pub(super) fn xdotool_args(kind: &str, args: &[String]) -> Result<Vec<String>, DesktopError> {
    let a: Vec<&str> = args.iter().map(String::as_str).collect();
    let words = |v: &[&str]| v.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
    match (kind, a.as_slice()) {
        ("move", [x, y]) if is_int(x) && is_int(y) => Ok(words(&["mousemove", x, y])),
        ("click", [b, rest @ ..]) if is_button(b) => click_args(b, rest),
        ("scroll", [dir, rest @ ..]) => scroll_args(dir, rest),
        ("type", [text]) if !text.is_empty() && text.len() <= 4_096 => {
            Ok(words(&["type", "--delay", TYPE_DELAY_MS, "--", text]))
        }
        ("key", [combo]) if is_key_combo(combo) => Ok(words(&["key", "--", combo])),
        ("move" | "click" | "scroll" | "type" | "key", _) => {
            Err(bad_input("malformed input arguments"))
        }
        _ => Err(bad_input(
            "kind must be move, click, scroll, type, key, set_value, wait_for, exec, exec_root, \
             ui_tree, screenshot, install, start_program, list_programs, program_logs, \
             stop_program or keep_program_awake",
        )),
    }
}

impl DesktopManager {
    pub(super) async fn xdotool(
        &self,
        target: (&str, i32),
        xdo_args: Vec<String>,
    ) -> Result<InputOutput, DesktopError> {
        let user = user_name(target.0);
        let mut cmd_args: Vec<String> = vec![
            "-u".into(),
            user.clone(),
            "--".into(),
            "env".into(),
            format!("DISPLAY=:{}", target.1),
            format!("XAUTHORITY={}", self.xauthority(&user)),
            "xdotool".into(),
        ];
        cmd_args.extend(xdo_args);
        let before = self.screen_hash(target).await;
        let typed = typed_text_len(&cmd_args);
        let cmd = Cmd::new("runuser", cmd_args);
        run_ok(self.host.as_ref(), &cmd)
            .await
            .map_err(|e| redact_typed_text(e, &cmd, typed))?;
        Ok(self.observed(target, before, Map::new()).await)
    }
}
