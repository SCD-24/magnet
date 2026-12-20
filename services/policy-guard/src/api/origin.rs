use serde_json::{json, Value};

pub const MAX_ORIGIN_ENTRIES: usize = 16;
pub const MAX_ORIGIN_FIELD_CHARS: usize = 253;
pub const MAX_ORIGIN_JSON_BYTES: usize = 64 * 1024;

fn field(entry: &Value, key: &str) -> Option<String> {
    let text = entry.get(key)?.as_str()?;
    Some(text.chars().take(MAX_ORIGIN_FIELD_CHARS).collect())
}

fn entry(raw: &Value) -> Option<Value> {
    let host = field(raw, "host")?;
    let (first_seen, via) = (field(raw, "firstSeen")?, field(raw, "via")?);
    Some(json!({"host": host, "firstSeen": first_seen, "via": via}))
}

pub fn normalize(raw: Option<&str>) -> Option<Value> {
    let raw = raw.filter(|r| r.len() <= MAX_ORIGIN_JSON_BYTES)?;
    let Value::Array(items) = serde_json::from_str::<Value>(raw).ok()? else {
        return None;
    };
    let kept: Vec<Value> = items
        .iter()
        .filter_map(entry)
        .take(MAX_ORIGIN_ENTRIES)
        .collect();
    Some(Value::Array(kept))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ONE: &str =
        r#"[{"host":"a.example","firstSeen":"2026-01-01T00:00:00Z","via":"web__fetch"}]"#;

    #[test]
    fn a_valid_list_is_kept_and_an_empty_one_stays_empty() {
        assert_eq!(normalize(Some(ONE)).unwrap().as_array().unwrap().len(), 1);
        assert_eq!(normalize(Some("[]")), Some(json!([])));
    }

    #[test]
    fn absent_oversized_or_malformed_reads_as_unknown() {
        assert_eq!(normalize(None), None);
        assert_eq!(normalize(Some("not json")), None);
        assert_eq!(normalize(Some(r#"{"host":"a"}"#)), None);
        let big = format!("[\"{}\"]", "x".repeat(MAX_ORIGIN_JSON_BYTES));
        assert_eq!(normalize(Some(&big)), None);
    }

    #[test]
    fn entries_and_fields_are_capped_and_stray_keys_dropped() {
        let host = "h".repeat(MAX_ORIGIN_FIELD_CHARS + 50);
        let one = json!({"host": host, "firstSeen": "t", "via": "v", "extra": 1});
        let many = Value::Array(vec![one; MAX_ORIGIN_ENTRIES + 4]).to_string();
        let kept = normalize(Some(&many)).unwrap();
        let kept = kept.as_array().unwrap();
        assert_eq!(kept.len(), MAX_ORIGIN_ENTRIES);
        assert_eq!(
            kept[0]["host"].as_str().unwrap().len(),
            MAX_ORIGIN_FIELD_CHARS
        );
        assert!(kept[0].get("extra").is_none());
    }

    #[test]
    fn malformed_entries_are_skipped_not_fatal() {
        let raw = format!(r#"[1, {{"host":"a"}}, {}]"#, &ONE[1..ONE.len() - 1]);
        assert_eq!(normalize(Some(&raw)).unwrap().as_array().unwrap().len(), 1);
    }
}
