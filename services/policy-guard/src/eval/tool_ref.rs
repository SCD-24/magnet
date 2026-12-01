//! The one reader of a tool ref (`tool_id@version:action`, for example `computer@1:click`).
//!
//! Every place that needs the tool id or the action of a ref goes through [`parse_tool_ref`], so
//! no two of them can read the same string as different tools. A ref that does not parse is never
//! guessed at: callers treat it as naming no tool, so it matches no grant and the call is blocked.

/// Whether `c` is a space character, as the registry's `\s` sees it (`REF_RE` in
/// `tool-mcp-registry/src/tool-risk.ts`): Unicode white space and the byte-order mark.
fn is_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

/// `(tool_id, version, action)` of a tool ref, or `None` when it is not one.
///
/// The rule is `^[^@:\s]+@[1-9][0-9]*:[^\s:@]+$`, the language of the registry's `REF_RE`
/// (which also caps the version at int4): exactly one `@` and one `:`, no white space, a non-empty
/// tool id and action, and a version that is a positive integer without leading zeros. The cases
/// both sides share are in api-contract `tool-ref.vectors.json`.
#[must_use]
pub fn parse_tool_ref(tool_ref: &str) -> Option<(&str, &str, &str)> {
    let (tool_id, rest) = tool_ref.split_once('@')?;
    let (version, action) = rest.split_once(':')?;
    let bare =
        |s: &str, barred: &[char]| !s.is_empty() && !s.contains(barred) && !s.chars().any(is_space);
    let version_ok = version.starts_with(|c: char| ('1'..='9').contains(&c))
        && version.bytes().all(|b| b.is_ascii_digit());
    (bare(tool_id, &['@', ':']) && version_ok && bare(action, &[':', '@']))
        .then_some((tool_id, version, action))
}

#[cfg(test)]
mod tests {
    use super::parse_tool_ref;

    /// The cases the registry's `parseToolRef` reads too (#804): `guard` is what this parser must
    /// return, or null when the string is not a ref.
    const VECTORS: &str =
        include_str!("../../../../packages/api-contract/src/tool-ref.vectors.json");

    #[test]
    fn the_shared_cases_parse_as_the_vectors_say() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(VECTORS).unwrap();
        assert!(cases.len() > 20, "the vectors file lost its cases");
        for case in &cases {
            let name = case["name"].as_str().unwrap();
            let tool_ref = case["ref"].as_str().unwrap();
            let want = case["guard"].as_array().map(|parts| {
                let s = |i: usize| parts[i].as_str().unwrap();
                (s(0), s(1), s(2))
            });
            assert_eq!(parse_tool_ref(tool_ref), want, "{name}: {tool_ref:?}");
        }
    }

    #[test]
    fn a_valid_ref_is_split_into_tool_version_and_action() {
        assert_eq!(
            parse_tool_ref("computer@1:click"),
            Some(("computer", "1", "click"))
        );
        assert_eq!(
            parse_tool_ref("mcp_01HZX_github@12:create_issue"),
            Some(("mcp_01HZX_github", "12", "create_issue"))
        );
        assert_eq!(parse_tool_ref("x@90:a-b.c"), Some(("x", "90", "a-b.c")));
    }

    #[test]
    fn anything_else_is_not_a_ref() {
        for bad in [
            "",
            "x",
            "@1:read",
            "x@:read",
            "x@0:read",
            "x@01:read",
            "x@-1:read",
            "x@1a:read",
            "x@1:",
            "x@1",
            "x@1:a:b",
            "x@1:a@b",
            "x@1@2:read",
            "x:y@1:read",
            "x @1:read",
            "x@1:re ad",
            "x@1:read\n",
            " x@1:read",
            "x@1:read\u{feff}",
            "x@1:\u{a0}",
            "magnet.delegate",
        ] {
            assert_eq!(parse_tool_ref(bad), None, "{bad:?}");
        }
    }
}
