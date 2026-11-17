//! The `memory` tool: the agent worker executes its one action (search) against the memory engine.
//! A search of the agent's own memory and skills is not outside content; any other search is.

use serde_json::Value;

/// Tool-ref prefix of the memory tool: its action searches what the agent can recall.
pub const MEMORY_PREFIX: &str = "memory@";

/// The only `internal:` destination of the memory tool: the agent worker's memory search.
pub const MEMORY_DESTINATION: &str = "internal:memory";

/// The search action, version pinned: a later version or action needs its own rules.
pub const MEMORY_SEARCH_REF: &str = "memory@1:search";

/// The `sources` values whose results are not outside content: the agent's own memory and skills.
const OWN_SOURCES: [&str; 2] = ["memory", "skills"];

/// Whether `tool_ref` names a memory action.
#[must_use]
pub fn is_memory_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(MEMORY_PREFIX)
}

/// Whether the agent worker executes `tool_ref` itself after an ALLOW (exactly the search action):
/// the guard dispatches nothing for it and mints no token.
#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    tool_ref == MEMORY_SEARCH_REF
}

/// Whether a search with these `arguments` brings outside content: `false` only when `sources` is
/// a non-empty array whose every element is the string `memory` or `skills`. A missing, null,
/// malformed or empty `sources`, or any other element (history, files, an unknown value), is
/// outside content.
#[must_use]
pub fn search_brings_outside_content(arguments: &Value) -> bool {
    let Some(sources) = arguments.get("sources").and_then(Value::as_array) else {
        return true;
    };
    let own = |source: &Value| source.as_str().is_some_and(|s| OWN_SOURCES.contains(&s));
    sources.is_empty() || !sources.iter().all(own)
}
