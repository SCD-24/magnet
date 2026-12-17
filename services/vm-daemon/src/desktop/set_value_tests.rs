//! Tests of `set_value`: its arguments, the helper it runs, its result and named errors, and
//! (with a stand-in AT-SPI) the helper's `Value`, `Selection` and `EditableText` paths.

use std::process::Command;

use serde_json::{json, Value};

use super::capture::UI_TREE_SCRIPT;
use super::capture_tests::{helper_prefix, reply_mode};
use super::session_tests::{healthy_host, running, strings, AGENT};
use super::set_value::{parse, SetValue, SET_VALUE_TIMEOUT};
use crate::error::DesktopError;

/// A stand-in `pyatspi` and a fresh desktop: an active frame "Shop" holding a slider (0..100),
/// a combo box whose popup list selects "Red" or "Blue", an entry holding "hello", a password
/// field and a label, each 10x10 along y = 0.
const FAKE_ATSPI: &str = r#"
import sys, types
SHOWING, ACTIVE, FOCUSED = 1, 2, 3
class St:
    def __init__(s, states): s.states = states
    def contains(s, x): return x in s.states
class Ext:
    def __init__(s, b): s.x, s.y, s.width, s.height = b
class Val:
    def __init__(s, lo, hi): s.currentValue, s.minimumValue, s.maximumValue = lo, lo, hi
class Box:
    def __init__(s, acc): s.acc = acc
    def getExtents(s, c): return Ext(s.acc.bounds)
    def getAccessibleAtPoint(s, x, y, c):
        return next((k for k in s.acc.kids if k.bounds[0] <= x < k.bounds[0] + k.bounds[2]
                     and k.bounds[1] <= y < k.bounds[1] + k.bounds[3]), None)
    def selectChild(s, i): s.acc.selected = i; return True
    def getSelectedChild(s, k): return s.acc.kids[s.acc.selected]
    def setTextContents(s, v): s.acc.text = v; return True
    @property
    def characterCount(s): return len(s.acc.text)
    def getText(s, a, b): return s.acc.text[a:b]
class Acc:
    def __init__(s, role, name="", kids=(), at=None, ifaces=(), text=None, states=(SHOWING,)):
        s.role, s.name, s.kids, s.ifaces, s.text, s.states = role, name, list(kids), ifaces, text, states
        s.bounds, s.parent, s.val = (at, 0, 10, 10) if at is not None else (0, 0, 0, 0), None, Val(0, 100)
        for k in s.kids: k.parent = s
    def getRoleName(s): return s.role
    def getState(s): return St(s.states)
    @property
    def childCount(s): return len(s.kids)
    def getChildAtIndex(s, i): return s.kids[i]
    def queryComponent(s): return Box(s)
    def need(s, iface):
        if iface not in s.ifaces: raise NotImplementedError(iface)
    def queryValue(s): s.need("value"); return s.val
    def querySelection(s): s.need("selection"); return Box(s)
    def queryEditableText(s): s.need("edit"); return Box(s)
    def queryText(s):
        if s.text is None: raise NotImplementedError("text")
        return Box(s)
def desktop():
    popup = Acc("list", kids=[Acc("list item", "Red"), Acc("list item", "Blue")], ifaces=("selection",))
    return Acc("frame", "Shop", states=(SHOWING, ACTIVE), kids=[
        Acc("slider", "Volume", at=0, ifaces=("value",)),
        Acc("combo box", "Colour", at=20, kids=[popup]),
        Acc("entry", "Qty", at=40, ifaces=("edit",), text="hello", states=(SHOWING, FOCUSED)),
        Acc("password text", "Pin", at=60, ifaces=("edit",), text="1234"),
        Acc("label", "Note", at=80)])
FRAMES = [desktop()]
sys.modules["pyatspi"] = types.SimpleNamespace(
    STATE_SHOWING=SHOWING, STATE_ACTIVE=ACTIVE, STATE_FOCUSED=FOCUSED, DESKTOP_COORDS=0,
    Registry=types.SimpleNamespace(getDesktop=lambda i: [FRAMES]))
"#;

/// Runs `body` with `python3` after the helper's mode definitions (not its dispatch) and the
/// stand-in AT-SPI; returns the JSON `body` prints.
pub(super) fn run_helper_defs(body: &str) -> Value {
    let defs = UI_TREE_SCRIPT.split("\nMODES = ").next().unwrap();
    let script = format!("{FAKE_ATSPI}\n{defs}\n{body}\n");
    let out = Command::new("python3")
        .args(["-I", "-c", &script])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{stderr}");
    serde_json::from_slice(&out.stdout).unwrap()
}

#[test]
fn set_value_takes_integer_coordinates_and_a_bounded_value() {
    let ok = parse(&strings(&["5", "6", ""])).unwrap();
    let expected = SetValue {
        x: "5".into(),
        y: "6".into(),
        value: String::new(),
    };
    assert_eq!(ok, expected);
    assert!(
        !format!("{ok:?}").contains("value:"),
        "the value is never printed"
    );
    assert!(parse(&strings(&["5", "6", &"v".repeat(4_096)])).is_ok());
    for bad in [
        &["5", "6"][..],
        &["5", "6", "v", "x"],
        &["-5", "6", "v"],
        &["5", "y", "v"],
        &["5", "6", &"v".repeat(4_097)],
        &["5", "6", "a\0b"],
    ] {
        let err = parse(&strings(bad));
        assert!(
            matches!(err, Err(DesktopError::InvalidArgument(_))),
            "{bad:?}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn set_value_runs_the_helper_as_the_agent_and_returns_the_element_and_observation() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let ok = json!({"ok": true, "role": "combo box", "name": "Colour", "value_after": "Blue"});
    reply_mode(&host, &m, "set_value", &ok);
    reply_mode(
        &host,
        &m,
        "observe",
        &json!({"hash": null, "focused": null}),
    );
    let args = strings(&["25", "5", "Blue"]);
    let out = m.agent_input(AGENT, 3, "set_value", &args).await.unwrap();
    let out: Value = serde_json::from_slice(&out.result).unwrap();
    let mut expected = ok.clone();
    expected["changed"] = Value::Null;
    expected["focused"] = Value::Null;
    assert_eq!(out, expected);
    let mut call = helper_prefix(&m);
    call.extend(strings(&[
        "python3",
        "-I",
        "-c",
        UI_TREE_SCRIPT,
        "set_value",
        "25",
        "5",
        "Blue",
    ]));
    assert_eq!(host.calls()[before + 1].args, call);
    assert_eq!(host.limits()[1].timeout, SET_VALUE_TIMEOUT);
}

#[tokio::test(start_paused = true)]
async fn set_value_fails_with_a_named_error_when_the_element_takes_no_value() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    let args = strings(&["85", "5", "x"]);
    for reason in [
        "unsupported",
        "no_element",
        "not_numeric",
        "no_matching_option",
    ] {
        reply_mode(
            &host,
            &m,
            "set_value",
            &json!({"ok": false, "error": reason, "role": "label"}),
        );
        let err = m
            .agent_input(AGENT, 3, "set_value", &args)
            .await
            .unwrap_err();
        let DesktopError::InvalidArgument(message) = err else {
            panic!("{reason}: {err}");
        };
        assert!(
            message.starts_with(&format!("set_value_{reason}")),
            "{message}"
        );
    }
    reply_mode(
        &host,
        &m,
        "set_value",
        &json!({"ok": false, "error": "accessibility"}),
    );
    let err = m
        .agent_input(AGENT, 3, "set_value", &args)
        .await
        .unwrap_err();
    assert!(matches!(err, DesktopError::Host(_)), "{err}");
}

#[test]
fn the_helper_sets_values_selections_and_text_and_names_what_it_cannot() {
    let out = run_helper_defs(
        "r = lambda x, v: (FRAMES.__setitem__(0, desktop()), set_value_at(x, 5, v))[1]\n\
         print(json.dumps([r(5, '30'), r(25, 'Blue'), r(45, 'bye'), r(65, '9'), r(85, 'x'),\n\
         r(5, 'abc'), r(5, '500'), r(25, 'Green'), r(500, 'x')]))",
    );
    let ok = |role: &str, name: &str, after: Value| json!({"ok": true, "role": role, "name": name, "value_after": after});
    assert_eq!(out[0], ok("slider", "Volume", json!("30.0")));
    assert_eq!(out[1], ok("combo box", "Colour", json!("Blue")));
    assert_eq!(out[2], ok("entry", "Qty", json!("bye")));
    assert_eq!(
        out[3],
        ok("password text", "Pin", Value::Null),
        "a secret is not echoed"
    );
    let failed = |reason: &str, role: &str| (json!(false), json!(reason), json!(role));
    let got = |v: &Value| (v["ok"].clone(), v["error"].clone(), v["role"].clone());
    assert_eq!(got(&out[4]), failed("unsupported", "label"));
    assert_eq!(got(&out[5]), failed("not_numeric", "slider"));
    assert_eq!(got(&out[6]), failed("out_of_range", "slider"));
    assert_eq!(got(&out[7]), failed("no_matching_option", "combo box"));
    assert_eq!(got(&out[8]), failed("unsupported", "frame"));
}

#[test]
fn the_helper_reports_the_focused_element_without_secret_values() {
    let out = run_helper_defs(
        "a = focus_record('Shop')\n\
         FRAMES[0].kids[2].states = (SHOWING,)\n\
         FRAMES[0].kids[3].states = (SHOWING, FOCUSED)\n\
         print(json.dumps([a, focus_record('Shop'), FRAMES.clear() or focus_record('')]))",
    );
    let entry = json!({"window_title": "Shop", "role": "entry", "name": "Qty", "value": "hello"});
    assert_eq!(out[0], entry);
    let pin = json!({"window_title": "Shop", "role": "password text", "name": "Pin"});
    assert_eq!(out[1], pin);
    assert_eq!(out[2], Value::Null, "no focus anywhere");
}

#[test]
fn password_fields_are_recognised_by_role_or_by_a_password_name_on_a_plain_entry() {
    let out = run_helper_defs(
        r#"
print(json.dumps([is_secret("password text", ""), is_secret("entry", "Password"),
                  is_secret("text", "Enter your passcode"), is_secret("entry", "User"),
                  is_secret("label", "Password"), is_secret("entry", None)]))
"#,
    );
    assert_eq!(out, json!([true, true, true, false, false, false]));
}

#[test]
fn an_entry_named_password_is_not_echoed_as_the_focused_value_or_the_value_after_a_set() {
    let out = run_helper_defs(
        r#"
FRAMES[0].kids[2].name = "Password"
FRAMES[0].kids[2].states = (SHOWING, FOCUSED)
focused = focus_record("Shop")
FRAMES[0] = desktop()
FRAMES[0].kids[2].name = "Enter your passcode"
after = set_value_at(45, 5, "hunter2hunter2")
print(json.dumps([focused, after]))
"#,
    );
    assert_eq!(
        out[0],
        json!({"window_title": "Shop", "role": "entry", "name": "Password"})
    );
    assert_eq!(out[1]["ok"], json!(true));
    assert_eq!(out[1]["value_after"], Value::Null);
}

#[test]
fn a_password_keyword_after_char_400_of_the_focused_name_is_still_a_secret() {
    let out = run_helper_defs(
        r#"
FRAMES[0].kids[2].name = "x" * 450 + " Password"
FRAMES[0].kids[2].states = (SHOWING, FOCUSED)
focused = focus_record("Shop")
print(json.dumps([focused, len(focused["name"])]))
"#,
    );
    assert_eq!(out[1], json!(400), "the name is still cut for the reply");
    assert!(out[0].get("value").is_none(), "{}", out[0]);
}
