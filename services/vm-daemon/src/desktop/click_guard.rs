use serde_json::{json, Map, Value};

use super::capture::{MODE_MAX_BYTES, OBSERVE_TIMEOUT};
use super::input::{InputOutput, CONTENT_TYPE_JSON};
use super::session::DesktopManager;
use crate::error::DesktopError;

pub(super) type Window = [i64; 5];
const STACK_MAX: usize = 64;
const CLICK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
const _: () = assert!(MODE_MAX_BYTES > 1024 && OBSERVE_TIMEOUT.as_secs() < CLICK_TIMEOUT.as_secs());
const NOT_STARTED_STATUSES: [i32; 2] = [126, 127];
const REFUSAL: &str = "The window at that point is not the one the last ui_tree described \
    (another window now covers it). Nothing was clicked: call ui_tree again, then retry.";

fn click_of(argv: &[String]) -> Option<(Option<(&str, &str)>, &str)> {
    let a: Vec<&str> = argv.iter().map(String::as_str).collect();
    let button = |b: &&str| matches!(*b, "1" | "2" | "3");
    match a.as_slice() {
        ["click", b] if button(b) => Some((None, b)),
        ["mousemove", x, y, "click", b] if button(b) => Some((Some((*x, *y)), b)),
        _ => None,
    }
}

fn stack_in(helper_json: &[u8]) -> Option<Vec<Window>> {
    let v: Value = serde_json::from_slice(helper_json).ok()?;
    let rows = v["stack"].as_array()?;
    let stack: Option<Vec<Window>> = rows
        .iter()
        .take(STACK_MAX)
        .map(|row| {
            let n = row.as_array()?;
            let mut w = [0; 5];
            if n.len() != w.len() {
                return None;
            }
            for (slot, v) in w.iter_mut().zip(n) {
                *slot = v.as_i64()?;
            }
            Some(w)
        })
        .collect();
    stack
}

fn refusal(covering: &Value) -> InputOutput {
    let out = json!({
        "clicked": false,
        "error": "covered_by_other_window",
        "covering": {
            "id": covering["id"].as_i64(),
            "name": super::capture::capped(&covering["name"]),
        },
        "hint": REFUSAL,
    });
    InputOutput {
        result: out.to_string().into_bytes(),
        content_type: CONTENT_TYPE_JSON,
    }
}

impl DesktopManager {
    pub(super) fn remember_stack(&self, id: &str, helper_json: &[u8]) {
        let mut stacks = self.ui_stacks.lock().unwrap();
        match stack_in(helper_json) {
            Some(stack) => stacks.insert(id.to_string(), stack),
            None => stacks.remove(id),
        };
    }

    pub(super) async fn xdotool_or_click(
        &self,
        target: (&str, i32),
        xdo_args: Vec<String>,
    ) -> Result<InputOutput, DesktopError> {
        let stack = self.ui_stacks.lock().unwrap().get(target.0).cloned();
        match (click_of(&xdo_args), stack) {
            (Some((at, button)), Some(stack)) => {
                let (at, button) = (
                    at.map(|(x, y)| (x.to_string(), y.to_string())),
                    button.to_string(),
                );
                self.guarded_click(target, xdo_args, &stack, at, &button)
                    .await
            }
            _ => self.xdotool(target, xdo_args).await,
        }
    }

    async fn guarded_click(
        &self,
        target: (&str, i32),
        xdo_args: Vec<String>,
        stack: &[Window],
        at: Option<(String, String)>,
        button: &str,
    ) -> Result<InputOutput, DesktopError> {
        let snapshot = json!(stack).to_string();
        let mut args = vec![snapshot.as_str(), button];
        if let Some((x, y)) = &at {
            args.extend([x.as_str(), y.as_str()]);
        }
        let before = self.screen_hash(target).await;
        let reply = self
            .helper_json(target, "guarded_click", &args, CLICK_TIMEOUT)
            .await;
        match reply {
            Ok(v) if v["clicked"] == Value::Bool(true) => {
                if let Some(e) = v["guard_error"].as_str() {
                    tracing::warn!(error = %super::capture::capped(&json!(e)), "click guard check failed; clicked anyway");
                }
                Ok(self.observed(target, before, Map::new()).await)
            }
            Ok(v) if v["covering"].is_object() => Ok(refusal(&v["covering"])),
            Ok(_) => Err(DesktopError::CommandFailed {
                cmd: "xdotool click".into(),
                status: 1,
            }),
            Err(DesktopError::CommandFailed { status, .. })
                if NOT_STARTED_STATUSES.contains(&status) =>
            {
                tracing::warn!("click guard helper failed to run; clicking unguarded");
                self.xdotool(target, xdo_args).await
            }
            Err(e) => Err(e),
        }
    }
}
