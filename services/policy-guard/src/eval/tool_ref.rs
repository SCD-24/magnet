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
/// The rule is `^[^@:\s]+@[1-9][0-9]*:[^\s:@]+$`, the registry's `REF_RE` with `@` also barred
/// from the action: exactly one `@` and one `:`, no white space, a non-empty tool id and action,
/// and a version that is a positive integer without leading zeros.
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
