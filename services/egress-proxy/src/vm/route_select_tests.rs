//! Route selection: every row of the shared contract vectors, plus named edge cases.

use serde::Deserialize;

use super::route_select::{select, Route, Tier};

const VECTORS: &str =
    include_str!("../../../../packages/api-contract/src/secret-routing.vectors.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VectorRoute {
    handle: String,
    prefixes: Vec<String>,
    agents: Vec<String>,
    unscoped_default: bool,
}

#[derive(Deserialize)]
struct Expected {
    handle: Option<String>,
    tier: String,
}

#[derive(Deserialize)]
struct Vector {
    name: String,
    host: String,
    routes: Vec<VectorRoute>,
    agent: Option<String>,
    path: String,
    expected: Expected,
}

impl From<VectorRoute> for Route {
    fn from(v: VectorRoute) -> Self {
        Self {
            handle: v.handle,
            prefixes: v.prefixes,
            agents: v.agents,
            unscoped_default: v.unscoped_default,
            respect_existing_auth: false,
        }
    }
}

/// `(handle, tier label)` as the vectors spell them; `none` for no selection.
fn pick(
    routes: &[Route],
    agent: Option<&str>,
    system: bool,
    host: &str,
    path: &str,
) -> (Option<String>, &'static str) {
    select(routes, agent, system, host, path).map_or((None, "none"), |s| {
        (Some(s.route.handle.clone()), s.tier.as_str())
    })
}

#[test]
fn every_contract_vector_matches() {
    let vectors: Vec<Vector> = serde_json::from_str(VECTORS).unwrap();
    assert!(!vectors.is_empty());
    for v in vectors {
        let routes: Vec<Route> = v.routes.into_iter().map(Route::from).collect();
        let got = pick(&routes, v.agent.as_deref(), false, &v.host, &v.path);
        let want = (v.expected.handle, v.expected.tier.as_str());
        assert_eq!((got.0, got.1), (want.0, want.1), "vector: {}", v.name);
    }
}

fn route(handle: &str, prefixes: &[&str], agents: &[&str]) -> Route {
    Route {
        handle: handle.to_owned(),
        prefixes: prefixes.iter().map(|p| (*p).to_owned()).collect(),
        agents: agents.iter().map(|a| (*a).to_owned()).collect(),
        unscoped_default: false,
        respect_existing_auth: false,
    }
}

/// A prefixed route `A` for `/repos/x/magnet` and an all-agents default `B`.
fn magnet_and_default() -> Vec<Route> {
    vec![route("A", &["/repos/x/magnet"], &[]), route("B", &[], &[])]
}

const GH: &str = "github.com";
const OTHER: &str = "example.com";
const AGENT: Option<&str> = Some("agent-1");

fn on(host: &str, path: &str) -> (Option<String>, &'static str) {
    pick(&magnet_and_default(), AGENT, false, host, path)
}

fn prefix_a() -> (Option<String>, &'static str) {
    (Some("A".to_owned()), "prefix")
}

fn default_b() -> (Option<String>, &'static str) {
    (Some("B".to_owned()), "host_default")
}

#[test]
fn whole_segments_only() {
    assert_eq!(on(OTHER, "/repos/x/magnet"), prefix_a());
    assert_eq!(on(OTHER, "/repos/x/magnet/pulls"), prefix_a());
    assert_eq!(on(OTHER, "/repos/x/magnet-evil"), default_b());
}

#[test]
fn encoded_separator_stays_in_its_segment() {
    assert_eq!(on(OTHER, "/repos/x%2Fmagnet"), default_b());
    assert_eq!(on(OTHER, "/repos%2fx/magnet"), default_b());
    assert_eq!(on(OTHER, "/repos/x%5Cmagnet"), default_b());
}

#[test]
fn dot_segments_disable_prefix_routes() {
    assert_eq!(on(OTHER, "/repos/x/magnet/%2e%2e/y"), default_b());
    assert_eq!(on(OTHER, "/repos/x/magnet/%2E/y"), default_b());
    assert_eq!(on(OTHER, "/repos/x/magnet/../y"), default_b());
    let only = [route("A", &["/repos/x/magnet"], &[])];
    assert_eq!(
        pick(&only, AGENT, false, OTHER, "/repos/x/magnet/%2e%2e"),
        (None, "none")
    );
}

#[test]
fn empty_segments_are_dropped() {
    assert_eq!(on(OTHER, "//repos//x///magnet//"), prefix_a());
}

#[test]
fn query_and_fragment_are_ignored() {
    assert_eq!(on(OTHER, "/repos/x/magnet?a=/b"), prefix_a());
    assert_eq!(on(OTHER, "/repos/x/magnet#/../z"), prefix_a());
    assert_eq!(
        on(OTHER, "/repos/x/magnet-evil?/repos/x/magnet"),
        default_b()
    );
}

#[test]
fn case_folds_only_on_github_hosts() {
    assert_eq!(on(GH, "/Repos/X/MAGNET"), prefix_a());
    assert_eq!(on("API.GitHub.com", "/repos/X/Magnet"), prefix_a());
    assert_eq!(on("uploads.github.com", "/REPOS/x/magnet"), prefix_a());
    assert_eq!(on(OTHER, "/Repos/X/MAGNET"), default_b());
    assert_eq!(on("github.com.evil", "/Repos/x/magnet"), default_b());
}

#[test]
fn unattached_agent_is_never_selected() {
    let routes = [
        route("C", &["/repos/x"], &["agent-1"]),
        route("D", &[], &["agent-1"]),
    ];
    assert_eq!(
        pick(&routes, Some("agent-2"), false, OTHER, "/repos/x"),
        (None, "none")
    );
    assert_eq!(
        pick(&routes, None, false, OTHER, "/repos/x"),
        (None, "none")
    );
    assert_eq!(
        pick(&routes, AGENT, true, OTHER, "/repos/x"),
        (None, "none")
    );
    assert_eq!(
        pick(&routes, AGENT, false, OTHER, "/repos/x"),
        (Some("C".to_owned()), "prefix")
    );
    assert_eq!(
        pick(&routes, AGENT, false, OTHER, "/y"),
        (Some("D".to_owned()), "agent_default")
    );
}

#[test]
fn malformed_percent_encoding_disables_prefix_routes() {
    for path in [
        "/repos/x/magnet/%zz",
        "/repos/x/magnet/%",
        "/repos/x/magnet/%4",
        "/repos/x/magnet/%ff",
    ] {
        assert_eq!(on(OTHER, path), default_b(), "path case {path:?}");
    }
}

#[test]
fn tier_labels() {
    assert_eq!(Tier::Prefix.as_str(), "prefix");
    assert_eq!(Tier::AgentDefault.as_str(), "agent_default");
    assert_eq!(Tier::HostDefault.as_str(), "host_default");
}
