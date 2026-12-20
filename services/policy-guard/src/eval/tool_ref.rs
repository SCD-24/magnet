fn is_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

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
