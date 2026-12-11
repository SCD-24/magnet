//! Route selection: every row of the shared contract vectors, plus named edge cases.

use serde::Deserialize;

use super::route_select::{
    needs_windows, path_within_prefixes, select, select_open, window_grants, Route, Tier,
};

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
            ask_each_time: false,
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
        ask_each_time: false,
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

fn prefixed(prefixes: &[&str]) -> Route {
    Route {
        handle: "user.gh".into(),
        prefixes: prefixes.iter().map(ToString::to_string).collect(),
        agents: vec![],
        unscoped_default: false,
        respect_existing_auth: false,
        ask_each_time: false,
    }
}

#[test]
fn a_path_is_within_a_route_on_whole_segments_only() {
    let route = prefixed(&["/repos/acme/app", "/user"]);
    for path in [
        "/repos/acme/app",
        "/repos/acme/app/",
        "/repos/acme/app/pulls?state=open",
        "/user/keys#frag",
    ] {
        assert!(
            path_within_prefixes(&route, "api.example.com", path),
            "{path}"
        );
    }
    for path in [
        "/",
        "/repos/acme",
        "/repos/acme/application",
        "/users",
        "/x/user",
        "/repos/acme/app/../other",
        "/repos/acme/app/%2e%2E/other",
        "/repos/acme/app/%zz",
    ] {
        assert!(
            !path_within_prefixes(&route, "api.example.com", path),
            "{path}"
        );
    }
}

#[test]
fn a_route_without_prefixes_covers_every_path_of_the_host() {
    let route = prefixed(&[]);
    assert!(path_within_prefixes(&route, "api.example.com", "/"));
    assert!(path_within_prefixes(&route, "api.example.com", "/a/b"));
}

#[test]
fn the_path_check_folds_case_on_github_hosts_only() {
    let route = prefixed(&["/repos/acme"]);
    assert!(path_within_prefixes(
        &route,
        "api.github.com",
        "/Repos/ACME/x"
    ));
    assert!(!path_within_prefixes(
        &route,
        "api.example.com",
        "/Repos/ACME/x"
    ));
}

/// Secret windows: what an open window grants, and what it never does.
mod windows {
    use super::super::route_select::{select, select_open, window_grants, Route, Tier};

    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const OTHER: &str = "01BX5ZZKBKACTAV9WEVGEMMVRZ";
    const HOST: &str = "api.example.test";

    fn route(handle: &str, agents: &[&str]) -> Route {
        Route {
            handle: handle.into(),
            prefixes: Vec::new(),
            agents: agents.iter().map(|a| (*a).to_owned()).collect(),
            unscoped_default: false,
            respect_existing_auth: false,
            ask_each_time: false,
        }
    }

    fn open(handles: &[&str]) -> Vec<String> {
        handles.iter().map(|h| (*h).to_owned()).collect()
    }

    #[test]
    fn a_window_grants_only_an_open_handle_attached_to_the_agent() {
        let docs = route("user.docs", &[AGENT]);
        assert!(window_grants(
            &docs,
            Some(AGENT),
            false,
            &open(&["user.docs"])
        ));
        assert!(!window_grants(
            &docs,
            Some(AGENT),
            false,
            &open(&["user.other"])
        ));
        assert!(!window_grants(&docs, Some(AGENT), false, &[]));
    }

    #[test]
    fn a_window_never_grants_system_no_agent_or_an_agent_off_the_list() {
        let docs = route("user.docs", &[OTHER]);
        let handles = open(&["user.docs"]);
        assert!(!window_grants(&docs, Some(AGENT), false, &handles));
        let mine = route("user.docs", &[AGENT]);
        assert!(!window_grants(&mine, Some(AGENT), true, &handles));
        assert!(!window_grants(&mine, None, false, &handles));
    }

    #[test]
    fn an_all_agents_route_is_never_granted_by_a_window() {
        let all = route("user.all", &[]);
        assert!(!window_grants(
            &all,
            Some(AGENT),
            false,
            &open(&["user.all"])
        ));
    }

    #[test]
    fn select_open_picks_the_windowed_route_when_attached_secrets_are_withheld() {
        let routes = [route("user.docs", &[AGENT]), route("user.all", &[])];
        let handles = open(&["user.docs"]);
        let got = select_open(&routes, Some(AGENT), false, false, HOST, "/", &handles);
        assert_eq!(got.map(|s| s.route.handle.as_str()), Some("user.docs"));
        assert_eq!(got.map(|s| s.tier), Some(Tier::AgentDefault));
        let none = select_open(&routes, Some(AGENT), false, false, HOST, "/", &[]);
        assert_eq!(none.map(|s| s.route.handle.as_str()), Some("user.all"));
    }

    #[test]
    fn select_open_without_windows_is_select() {
        let routes = [route("user.docs", &[AGENT]), route("user.all", &[])];
        for (attached, system) in [(true, false), (false, false), (true, true)] {
            let plain = select(&routes, attached.then_some(AGENT), system, HOST, "/");
            let open = select_open(&routes, Some(AGENT), system, attached, HOST, "/", &[]);
            assert_eq!(open, plain, "attached={attached} system={system}");
        }
    }

    #[test]
    fn select_open_never_lets_system_or_another_agent_use_a_window() {
        let routes = [route("user.docs", &[OTHER])];
        let handles = open(&["user.docs"]);
        assert!(select_open(&routes, Some(AGENT), false, false, HOST, "/", &handles).is_none());
        let mine = [route("user.docs", &[AGENT])];
        assert!(select_open(&mine, Some(AGENT), true, false, HOST, "/", &handles).is_none());
    }
}

// ---- "ask me each time" (#45, infosec G1) ----

const ASKED: &str = "user.asked";

fn asking(handle: &str, prefixes: &[&str], agents: &[&str]) -> Route {
    Route {
        ask_each_time: true,
        ..route(handle, prefixes, agents)
    }
}

fn open(handles: &[&str]) -> Vec<String> {
    handles.iter().map(|h| (*h).to_owned()).collect()
}

fn chosen(
    routes: &[Route],
    agent: Option<&str>,
    (system, attached): (bool, bool),
    open_handles: &[&str],
) -> Option<String> {
    let open = open(open_handles);
    select_open(
        routes,
        agent,
        system,
        attached,
        "api.example.com",
        "/",
        &open,
    )
    .map(|s| s.route.handle.clone())
}

#[test]
fn a_flagged_route_is_never_picked_without_a_window_whatever_attached_says() {
    for routes in [
        vec![asking(ASKED, &[], &[])],
        vec![asking(ASKED, &[], &["agent-1"])],
    ] {
        assert!(select(&routes, AGENT, false, "api.example.com", "/").is_none());
        for attached in [true, false] {
            assert_eq!(chosen(&routes, AGENT, (false, attached), &[]), None);
            assert_eq!(
                chosen(&routes, AGENT, (false, attached), &["user.other"]),
                None
            );
        }
    }
}

#[test]
fn a_flagged_route_is_picked_while_its_window_is_open_whatever_attached_says() {
    for routes in [
        vec![asking(ASKED, &[], &[])],
        vec![asking(ASKED, &[], &["agent-1"])],
    ] {
        for attached in [true, false] {
            assert_eq!(
                chosen(&routes, AGENT, (false, attached), &[ASKED]).as_deref(),
                Some(ASKED)
            );
        }
    }
}

#[test]
fn a_window_never_widens_a_flagged_route_past_its_agent_list_nor_to_system_or_no_agent() {
    let attached_to_other = vec![asking(ASKED, &[], &["agent-2"])];
    assert_eq!(
        chosen(&attached_to_other, AGENT, (false, true), &[ASKED]),
        None
    );
    let all_agents = vec![asking(ASKED, &[], &[])];
    assert_eq!(
        chosen(&all_agents, AGENT, (true, true), &[ASKED]),
        None,
        "system"
    );
    assert_eq!(
        chosen(&all_agents, None, (false, true), &[ASKED]),
        None,
        "no agent"
    );
}

#[test]
fn a_window_does_not_make_an_unflagged_all_agents_route_depend_on_it() {
    let routes = vec![route("user.plain", &[], &[])];
    assert_eq!(
        chosen(&routes, AGENT, (false, true), &[]).as_deref(),
        Some("user.plain")
    );
    assert!(!window_grants(
        &routes[0],
        AGENT,
        false,
        &open(&["user.plain"])
    ));
}

#[test]
fn a_flagged_route_without_a_window_leaves_the_rest_of_the_host_to_the_others() {
    let routes = vec![
        asking(ASKED, &["/repos/x/magnet"], &[]),
        route("user.plain", &[], &[]),
    ];
    let path = "/repos/x/magnet/pulls";
    let pick = |open_handles: &[&str]| {
        let open = open(open_handles);
        select_open(&routes, AGENT, false, true, "api.example.com", path, &open)
            .map(|s| s.route.handle.clone())
    };
    assert_eq!(pick(&[]).as_deref(), Some("user.plain"));
    assert_eq!(pick(&[ASKED]).as_deref(), Some(ASKED));
}

#[test]
fn windows_are_asked_about_only_when_a_route_could_need_one() {
    let plain_all = vec![route("user.plain", &[], &[])];
    let plain_attached = vec![route("user.plain", &[], &["agent-1"])];
    let ask_all = vec![asking(ASKED, &[], &[])];
    let ask_attached = vec![asking(ASKED, &[], &["agent-1"])];
    let ask_other = vec![asking(ASKED, &[], &["agent-2"])];
    let agent = "agent-1";
    assert!(!needs_windows(&plain_all, agent, true));
    assert!(
        !needs_windows(&plain_all, agent, false),
        "all-agents routes need no window"
    );
    assert!(!needs_windows(&plain_attached, agent, true));
    assert!(
        needs_windows(&plain_attached, agent, false),
        "attached secrets withheld"
    );
    assert!(needs_windows(&ask_all, agent, true));
    assert!(needs_windows(&ask_attached, agent, true));
    assert!(
        !needs_windows(&ask_other, agent, true),
        "not this agent's route"
    );
}
