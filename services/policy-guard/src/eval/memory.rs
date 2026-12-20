use serde_json::Value;

pub const MEMORY_PREFIX: &str = "memory@";

pub const MEMORY_DESTINATION: &str = "internal:memory";

pub const MEMORY_SEARCH_REF: &str = "memory@1:search";

const OWN_SOURCES: [&str; 2] = ["memory", "skills"];

#[must_use]
pub fn is_memory_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(MEMORY_PREFIX)
}

#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    tool_ref == MEMORY_SEARCH_REF
}

#[must_use]
pub fn search_brings_outside_content(arguments: &Value) -> bool {
    let Some(sources) = arguments.get("sources").and_then(Value::as_array) else {
        return true;
    };
    let own = |source: &Value| source.as_str().is_some_and(|s| OWN_SOURCES.contains(&s));
    sources.is_empty() || !sources.iter().all(own)
}
