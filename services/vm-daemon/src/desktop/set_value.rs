use std::time::Duration;

use serde_json::{Map, Value};

use super::capture::capped;
use super::input::{is_int, InputOutput};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::HostError;
use token_verify::input::SET_VALUE_MAX_BYTES;

pub(super) const SET_VALUE_TIMEOUT: Duration = Duration::from_secs(10);
const ELEMENT_ERRORS: [&str; 6] = [
    "no_element",
    "unsupported",
    "not_numeric",
    "out_of_range",
    "no_matching_option",
    "rejected",
];

#[derive(Clone, PartialEq, Eq)]
pub(super) struct SetValue {
    pub x: String,
    pub y: String,
    pub value: String,
}

impl std::fmt::Debug for SetValue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SetValue")
            .field("x", &self.x)
            .field("y", &self.y)
            .field("value_bytes", &self.value.len())
            .finish()
    }
}

pub(super) fn parse(args: &[String]) -> Result<SetValue, DesktopError> {
    match args {
        [x, y, value]
            if is_int(x)
                && is_int(y)
                && value.len() <= SET_VALUE_MAX_BYTES
                && !value.contains('\0') =>
        {
            Ok(SetValue {
                x: x.clone(),
                y: y.clone(),
                value: value.clone(),
            })
        }
        _ => Err(DesktopError::InvalidArgument(
            "malformed input arguments".into(),
        )),
    }
}

fn applied(v: &Value) -> Result<Map<String, Value>, DesktopError> {
    if v["ok"] != Value::Bool(true) {
        let reason = v["error"].as_str().unwrap_or_default();
        if !ELEMENT_ERRORS.contains(&reason) {
            return Err(DesktopError::Host(HostError("set_value failed".into())));
        }
        let role = capped(&v["role"]);
        return Err(DesktopError::InvalidArgument(format!(
            "set_value_{reason}: element role {role:?}"
        )));
    }
    let mut out = Map::new();
    out.insert("ok".into(), Value::Bool(true));
    out.insert("role".into(), Value::String(capped(&v["role"])));
    out.insert("name".into(), Value::String(capped(&v["name"])));
    let after = v["value_after"].as_str().map(|_| capped(&v["value_after"]));
    out.insert(
        "value_after".into(),
        after.map_or(Value::Null, Value::String),
    );
    Ok(out)
}

impl DesktopManager {
    pub(super) async fn set_value(
        &self,
        target: (&str, i32),
        s: &SetValue,
    ) -> Result<InputOutput, DesktopError> {
        let before = self.screen_hash(target).await;
        let args = [s.x.as_str(), s.y.as_str(), s.value.as_str()];
        let v = self
            .helper_json(target, "set_value", &args, SET_VALUE_TIMEOUT)
            .await?;
        let fields = applied(&v)?;
        tracing::info!(value_bytes = s.value.len(), "set_value applied");
        Ok(self.observed(target, before, fields).await)
    }
}
