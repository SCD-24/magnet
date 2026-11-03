//! `set_value`: sets the accessible at a point through AT-SPI — its `Value` (sliders, spin
//! buttons), the `Selection` of a child named like the value (combo and list boxes, a native
//! select), or its `EditableText` — then observes like every input action.

use std::time::Duration;

use serde_json::{Map, Value};

use super::capture::capped;
use super::input::{is_int, InputOutput};
use super::session::DesktopManager;
use crate::error::DesktopError;
use crate::host::HostError;
use token_verify::input::SET_VALUE_MAX_BYTES;

/// Wall-clock limit of one `set_value` helper run.
pub(super) const SET_VALUE_TIMEOUT: Duration = Duration::from_secs(10);
/// Failures the helper names that are the element's or the value's fault, not the host's.
const ELEMENT_ERRORS: [&str; 6] = [
    "no_element",
    "unsupported",
    "not_numeric",
    "out_of_range",
    "no_matching_option",
    "rejected",
];

/// A validated `set_value`. The value is never logged.
#[derive(Clone, PartialEq, Eq)]
pub(super) struct SetValue {
    /// Screen x of the element.
    pub x: String,
    /// Screen y of the element.
    pub y: String,
    /// The value to set.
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

/// Validates `[x, y, value]` again, never trusting the token.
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

/// The result fields of a helper answer that set the value; a named error when it did not:
/// `set_value_<reason>` for the element's or value's fault, a host error otherwise.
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
    /// Sets the value of the element at the point of `s`, then observes the screen.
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
