//! Redaction of secrets in `ui_tree` text. The accessibility tree shows whatever is on screen,
//! and the model (and the transcript) must not receive a password a page holds or a token a page
//! prints. Password-field values are dropped by role; token-like strings are replaced wherever
//! they occur in a name, value, title or text line.

use std::sync::LazyLock;

use regex::{Captures, Regex};

/// What a redacted value or token is replaced with.
pub const REDACTED: &str = "[redacted]";
/// Roles whose value is never shown.
const SECRET_ROLES: &[&str] = &["password text"];
/// Shortest run of base64-like characters treated as a secret when it mixes cases and digits.
const OPAQUE_MIN_CHARS: usize = 40;

/// Patterns with a fixed token shape: a vendor prefix, a bearer header, a JWT, a key block.
const TOKEN_PATTERNS: &[&str] = &[
    r"\bgh[pousr]_[A-Za-z0-9]{20,}",
    r"\bgithub_pat_[A-Za-z0-9_]{20,}",
    r"\bsk-proj-[A-Za-z0-9_-]{6,}",
    r"\bsk-[A-Za-z0-9_-]{16,}",
    r"\bhf_[A-Za-z0-9]{30,}",
    r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
    r"\bxox[abposr]-[0-9A-Za-z-]{10,}",
    r"\b[sr]k_live_[0-9A-Za-z]{16,}",
    r"\bAIza[0-9A-Za-z_-]{35}",
    r"\bglpat-[0-9A-Za-z_-]{20,}",
    r"\bnpm_[A-Za-z0-9]{36}",
    r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.?[A-Za-z0-9_-]*",
    r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----",
    r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}",
];
/// `scheme://user:password@host`: group 1 (the scheme) is kept, the credentials are replaced.
/// The user may be empty (`redis://:password@host`).
const URL_CREDENTIALS_PATTERN: &str = r"\b([A-Za-z][A-Za-z0-9+.-]*://)[^\s/@:]*:[^\s/@]+@";
/// `NAME = value` or `NAME: value` where NAME holds a secret keyword (so `DB_PASSWORD`,
/// `AWS_SECRET_ACCESS_KEY`, `client_secret` and `?access_token` count). Group 1 is the name. The
/// name may be quoted (`"api_key": "..."`, `'token': '...'`, JSON-escaped too). Group 2 or 3 is a
/// double- or single-quoted value, group 4 a bare one. A closing quote counts only when a
/// delimiter (white space, `,;&)]}`) or the end of the line follows it; that delimiter is part
/// of the match and the replacement puts it back. Any other shape (an inner quote, an
/// unterminated quote, `'a'+'b'`) falls to the bare branch, which takes the rest of the
/// word (white space ends it, `,` and `;` do not, as a password may hold them), so no fragment of
/// the secret is left. Only a value that [`looks_random`] is replaced, so a label like
/// `Token: expired` stays; [`redact_keywords`] then looks for a key hidden behind such a label
/// (`{"token": null,password: abc12345}`).
const KEYWORD_PATTERN: &str = concat!(
    r#"(?im)([A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key)[A-Za-z0-9_]*)"#,
    r#"(?:\\?["'])?\s*[:=]\s*"#,
    r#"(?:\\?"([^"'\s\\]{8,})\\?"(?:[\s,;&)\]}]|$)"#,
    r#"|\\?'([^"'\s\\]{8,})\\?'(?:[\s,;&)\]}]|$)"#,
    r#"|(\S{8,}))"#,
);
/// Long base64-like runs (a `/` is allowed for AWS secret keys); a match is redacted only if
/// [`looks_opaque`].
const OPAQUE_PATTERN: &str = r"[A-Za-z0-9+/_-]{40,}={0,2}";
/// Most `/` an opaque run may hold: a file path or a URL path has more, a random key has few.
const OPAQUE_MAX_SLASHES: usize = 4;

static TOKENS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    TOKEN_PATTERNS
        .iter()
        .map(|p| Regex::new(p).expect("token pattern is valid"))
        .collect()
});
static URL_CREDENTIALS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(URL_CREDENTIALS_PATTERN).expect("url pattern is valid"));
static KEYWORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(KEYWORD_PATTERN).expect("keyword pattern is valid"));
static OPAQUE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(OPAQUE_PATTERN).expect("opaque pattern is valid"));

/// Whether `run` mixes lower case, upper case and digits, as a random token does and a long word
/// or a slug does not.
fn looks_opaque(run: &str) -> bool {
    run.chars().count() >= OPAQUE_MIN_CHARS
        && run.matches('/').count() <= OPAQUE_MAX_SLASHES
        && run.chars().any(|c| c.is_ascii_lowercase())
        && run.chars().any(|c| c.is_ascii_uppercase())
        && run.chars().any(|c| c.is_ascii_digit())
}

/// Whether `value` (no spaces, at least 8 characters, by the pattern) has a digit, as a secret
/// does and a word such as `required` or `Settings` does not.
fn looks_random(value: &str) -> bool {
    value.chars().any(|c| c.is_ascii_digit())
}

/// Whether `name` / `value` is a count such as `"prompt_tokens": 12345678,`: the name ends in
/// `tokens` (plural) and the value, less trailing punctuation, is all digits. A singular
/// `token` or any other name keeps main's rule, so a digit-only secret is still redacted.
fn is_token_count(name: &str, value: &str) -> bool {
    let digits = value.trim_end_matches(|c: char| !c.is_ascii_alphanumeric());
    name.to_ascii_lowercase().ends_with("tokens")
        && !digits.is_empty()
        && digits.chars().all(|c| c.is_ascii_digit())
}

/// What a [`KEYWORD`] match is replaced with, or `None` to leave it as it is.
fn keyword_replacement(c: &Captures) -> Option<String> {
    let whole = c.get(0).expect("group 0 always matches");
    let quoted = c.get(2).or_else(|| c.get(3));
    let value = quoted
        .or_else(|| c.get(4))
        .expect("one value group matches");
    if !looks_random(value.as_str()) || is_token_count(&c[1], value.as_str()) {
        return None;
    }
    Some(match quoted {
        // Keep the name and the quotes of `"api_key": "..."`; only the value goes.
        Some(q) => format!(
            "{}{REDACTED}{}",
            &whole.as_str()[..q.start() - whole.start()],
            &whole.as_str()[q.end() - whole.start()..]
        ),
        None => REDACTED.to_string(),
    })
}

/// The word after a replaced bare value that ends in `:` or `=`, as `(start, end)` byte offsets,
/// or `None` for any other match. Such a value may have swallowed the label of the next assignment
/// (`tokens: 12345678,password: abc12345` is one bare value `12345678,password:`), which would
/// leave that assignment's own value in the text, so the word that follows on the line is hidden.
fn dangling_label_word(text: &str, c: &Captures) -> Option<(usize, usize)> {
    let end = c.get(0).expect("group 0 always matches").end();
    let dangling = c.get(2).is_none()
        && c.get(3).is_none()
        && c.get(4).is_some_and(|v| v.as_str().ends_with([':', '=']));
    if !dangling {
        return None;
    }
    let rest = &text[end..];
    let word = rest.trim_start_matches([' ', '\t']);
    let word_len = word.find(char::is_whitespace).unwrap_or(word.len());
    let start = end + (rest.len() - word.len());
    Some((start, start + word_len))
}

/// `text` with the value of every `NAME = value` secret assignment replaced (see
/// [`KEYWORD_PATTERN`]). A bare value that is left alone (a label such as `null`, `expired`, or a
/// token count) may have run across `,` or `;` into the next assignment
/// (`{"token": null,password: abc12345}`), so the search resumes just after its first
/// separator, which finds that next key. A bare value that is replaced is replaced whole, even
/// when it holds a separator, because a password may contain one (`password: abc,12345`).
///
/// The word hidden after a dangling label (see [`dangling_label_word`]) can itself be the next
/// label (`secret=ab12cd34: token: abc12345`), so the search restarts at the start of that word;
/// a match found inside it replaces the part of the word it covers and pushes the end further.
fn redact_keywords(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut copied = 0; // `text[..copied]` is already in `out`, or hidden
    let mut from = 0; // where the next search starts
    let mut gap = (0, 0); // the blanks before the hidden word, shown only if a match follows it
    while let Some(c) = KEYWORD.captures_at(text, from) {
        let whole = c.get(0).expect("group 0 always matches");
        if let Some(replacement) = keyword_replacement(&c) {
            let blanks = std::mem::take(&mut gap);
            if whole.start() >= copied {
                out.push_str(&text[copied..whole.start()]);
            } else {
                out.push_str(&text[blanks.0..blanks.1]);
            }
            out.push_str(&replacement);
            copied = copied.max(whole.end());
            // Search from the end of the match, not of the hidden word: a label later in
            // that word must still hide its value.
            from = whole.end();
            if let Some((start, end)) = dangling_label_word(text, &c) {
                gap = (whole.end(), start);
                copied = copied.max(end);
                from = start;
            }
            continue;
        }
        // Left alone: resume just after the first `,` or `;` of a bare value, if it has one.
        let bare = c
            .get(4)
            .filter(|_| c.get(2).is_none() && c.get(3).is_none());
        from = bare
            .and_then(|v| v.as_str().find([',', ';']).map(|i| v.start() + i + 1))
            .unwrap_or(whole.end());
    }
    out.push_str(&text[copied..]);
    out
}

/// `text` with every token-like string replaced by [`REDACTED`].
#[must_use]
pub fn redact(text: &str) -> String {
    let creds = |c: &Captures| format!("{}{REDACTED}@", &c[1]);
    let mut out = URL_CREDENTIALS.replace_all(text, creds).into_owned();
    for re in TOKENS.iter() {
        if re.is_match(&out) {
            out = re.replace_all(&out, REDACTED).into_owned();
        }
    }
    out = redact_keywords(&out);
    let opaque = |c: &Captures| {
        if looks_opaque(&c[0]) {
            REDACTED.to_string()
        } else {
            c[0].to_string()
        }
    };
    OPAQUE.replace_all(&out, opaque).into_owned()
}

/// How many times the longest text a caller shows may be before [`redact_capped`] cuts it. The
/// keyword search is superlinear on a long run such as `token=x,token=x,...`, so the text is
/// bounded before it is scanned; this leaves room for redaction to shrink the text.
const INPUT_FACTOR: usize = 4;

/// [`redact`] for text of which the caller keeps at most `max` chars. Text longer than
/// `max * INPUT_FACTOR` chars is cut to that before redaction, so the time is bounded.
///
/// The cut can fall inside a secret, and the fragment left may be too short to match any
/// pattern. So when the cut is not at white space, the word it split is replaced whole by
/// [`REDACTED`] (a URL password or a bare value has no fixed length, so no part of that word is
/// safe), and the text before it is redacted as usual. Returns the result and whether the input
/// was cut, so the caller can show that.
#[must_use]
pub fn redact_capped(text: &str, max: usize) -> (String, bool) {
    let Some((end, _)) = text.char_indices().nth(max.saturating_mul(INPUT_FACTOR)) else {
        return (redact(text), false);
    };
    let (head, tail) = text.split_at(end);
    let clean_cut = head.ends_with(char::is_whitespace) || tail.starts_with(char::is_whitespace);
    if clean_cut {
        return (redact(head), true);
    }
    let word_start = head.rfind(char::is_whitespace).map_or(0, |i| {
        i + head[i..].chars().next().map_or(1, char::len_utf8)
    });
    let mut out = redact(&head[..word_start]);
    out.push_str(REDACTED);
    (out, true)
}

/// Whether the values of nodes of `role` are never shown.
#[must_use]
pub fn is_secret_role(role: &str) -> bool {
    SECRET_ROLES.contains(&role)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vendor_tokens_are_replaced_inside_their_sentence() {
        for secret in [
            "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
            "github_pat_11ABCDEFG0abcdefghijklmnop_qrstuvwxyz",
            "sk-abcdefghijklmnopqrstuvwxyz123456",
            "sk-ant-api03-abcdefghijklmnop",
            "AKIAABCDEFGHIJKLMNOP",
            "xoxb-1234567890-abcdef",
            "glpat-abcdefghijklmnopqrstu",
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig_nature-1",
        ] {
            let out = redact(&format!("copy {secret} now"));
            assert_eq!(out, format!("copy {REDACTED} now"), "{secret}");
        }
    }

    #[test]
    fn bearer_headers_and_assignments_lose_their_value_only() {
        assert_eq!(
            redact("Authorization: Bearer abc123DEF456ghi"),
            format!("Authorization: {REDACTED}")
        );
        assert_eq!(redact("api_key = s3cr3tvalue"), REDACTED);
        assert_eq!(redact("password: hunter2hunter2"), REDACTED);
    }

    #[test]
    fn mixed_case_base64_is_replaced_but_a_hex_digest_is_not() {
        let b64 = "dGhpcyBpcyBhIHZlcnkgbG9uZyBCYXNlNjQgc2VjcmV0MTIz";
        assert_eq!(redact(b64), REDACTED);
        let aws = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
        assert_eq!(redact(&format!("key {aws}")), format!("key {REDACTED}"));
    }

    #[test]
    fn keywords_inside_longer_names_are_caught() {
        for (text, want) in [
            (
                "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
                REDACTED,
            ),
            ("DB_PASSWORD=hunter2hunter2", REDACTED),
            ("client_secret: abcd1234efgh5678", REDACTED),
            ("MY_API-KEY = zz9yy8xx7", REDACTED),
            (
                "GET /cb?access_token=abc123def456 HTTP",
                "GET /cb?[redacted] HTTP",
            ),
        ] {
            assert_eq!(redact(text), want, "{text}");
        }
    }

    #[test]
    fn credentials_in_a_url_are_replaced_and_the_rest_stays() {
        assert_eq!(
            redact("clone postgres://admin:s3cretpw@db.example.com:5432/app now"),
            format!("clone postgres://{REDACTED}@db.example.com:5432/app now")
        );
        assert_eq!(
            redact("https://user:p%40ss@example.com/x"),
            format!("https://{REDACTED}@example.com/x")
        );
    }

    #[test]
    fn quoted_keys_and_values_lose_the_value_and_keep_the_quotes() {
        for (text, want) in [
            (
                r#"{"api_key": "abc123def456ghi"}"#,
                r#"{"api_key": "[redacted]"}"#,
            ),
            (
                r#""password": "hunter2hunter2","#,
                r#""password": "[redacted]","#,
            ),
            ("'token': 'abc123def456'", "'token': '[redacted]'"),
            (
                r#"{"client_secret":"abcd1234efgh5678"}"#,
                r#"{"client_secret":"[redacted]"}"#,
            ),
            (
                r#""DB_PASSWORD" = "hunter2hunter2""#,
                r#""DB_PASSWORD" = "[redacted]""#,
            ),
            (
                r#"{\"api_key\": \"abc123def456ghi\"}"#,
                r#"{\"api_key\": \"[redacted]\"}"#,
            ),
            // A quoted name with a bare value is still caught (the name goes with it).
            (r#""token": abc123def456"#, r#""[redacted]"#),
        ] {
            assert_eq!(redact(text), want, "{text}");
        }
    }

    #[test]
    fn unterminated_or_odd_quoted_values_lose_the_whole_secret() {
        for text in [
            r#"DB_PASSWORD="hunter2hunter2"#,
            "API_KEY='abc123def456",
            r#"password: "ab'c12345xyz""#,
            r#"api_key: "abc123def456"#,
        ] {
            let out = redact(text);
            assert!(out.contains(REDACTED), "{text} -> {out}");
            for part in ["hunter2", "abc123", "c12345", "xyz", "def456"] {
                assert!(!out.contains(part), "{text} -> {out}");
            }
        }
    }

    #[test]
    fn token_counts_are_left_alone() {
        for text in [
            r#""prompt_tokens": 12345678,"#,
            "max_tokens=1234567890",
            r#"{"total_tokens": 123456789}"#,
            r#"{"completion_tokens": 12345678, "x": 1}"#,
        ] {
            assert_eq!(redact(text), text);
        }
    }

    #[test]
    fn a_count_followed_by_a_label_does_not_leave_the_label_value_visible() {
        for text in [
            "tokens: 12345678,password: abc12345",
            "tokens: 12345678;password=abc12345",
            r#"tokens: 12345678,"password": "abc12345""#,
            "max_tokens=1234567890,api_key: abc12345xyz tail",
        ] {
            let out = redact(text);
            assert!(!out.contains("abc12345"), "{text} -> {out}");
        }
        assert_eq!(
            redact("tokens: 12345678,password: abc12345 and more"),
            format!("{REDACTED} and more")
        );
        // A count alone, or a bare value that does not end in a label, is unchanged.
        assert_eq!(
            redact("tokens: 12345678 password"),
            "tokens: 12345678 password"
        );
    }

    #[test]
    fn a_label_inside_the_word_hidden_after_a_dangling_label_still_hides_its_value() {
        for text in [
            "tokens: 12345678,password: a,api_key: Zz98765432 tail",
            "tokens: 12345678,password: null,secret= Zz98765432 tail",
            "secret=ab12cd34: token: Zz98765432 tail",
            "token: null,token: null,9token: x,password: Zz98765432",
            "token: null,token: null,9token: s3cretpwXX",
            "tokens: 12345678,password: abc12345",
            "tokens: 12345678,password: a,api_key: Zz98765432",
            "secret=ab12cd34: token: Zz98765432",
        ] {
            let out = redact(text);
            for leaked in ["Zz98765432", "s3cretpwXX", "abc12345"] {
                assert!(!out.contains(leaked), "{text} -> {out}");
            }
        }
        assert_eq!(
            redact("tokens: 12345678,password: a,api_key: Zz98765432 tail"),
            // The swallowed word `a,api_key:` is hidden whole, and its label hides the value.
            format!("{REDACTED} {REDACTED} tail")
        );
        assert_eq!(
            redact("secret=ab12cd34: token: Zz98765432 tail"),
            format!("{REDACTED} {REDACTED} tail")
        );
    }

    #[test]
    fn a_quoted_assignment_inside_the_hidden_word_does_not_skip_the_next_label() {
        for (text, leaked) in [
            (
                r#"secret=ab12cd34: "token":"zz12345678",password: Zz98765432 tail"#,
                "Zz98765432",
            ),
            (
                "secret=ab12cd34: 'token':'zz12345678';api_key= Zz98765432 tail",
                "Zz98765432",
            ),
            (
                r#"tokens: 12345678,password: "token":"zz12345678",secret: Zz98765432 tail"#,
                "Zz98765432",
            ),
            (
                r#"DB_PASSWORD::ab12cd34: "password"="Zq01286621X";max_tokens: Zq01286622X"#,
                "Zq01286622X",
            ),
            (
                r#"password=ab12cd34:  password="Zq01259674X",max_tokens: Zq01259675X"#,
                "Zq01259675X",
            ),
        ] {
            let out = redact(text);
            assert!(!out.contains(leaked), "{text} -> {out}");
        }
        let out = redact(r#"secret=ab12cd34: "token":"zz12345678",password: Zz98765432 tail"#);
        assert!(out.ends_with(&format!(",{REDACTED} tail")), "{out}");
    }

    #[test]
    fn digit_only_and_symbol_secrets_are_still_replaced() {
        for (text, want) in [
            ("password=12345678", REDACTED),
            ("PIN_PASSWORD: 987654321", REDACTED),
            ("db_password: 9#4!2&7%1$", REDACTED),
            ("api_key=1234-5678-9012-3456", REDACTED),
            ("card_token: 4111-1111-1111-1111", REDACTED),
            ("password=1234.5678", REDACTED),
            // A singular `token` key is a secret, not a count.
            (r#""token": 12345678"#, r#""[redacted]"#),
            // A `tokens` key holding a non-count value is still redacted.
            ("max_tokens=12345678ab", REDACTED),
        ] {
            assert_eq!(redact(text), want, "{text}");
        }
    }

    #[test]
    fn a_closing_quote_followed_by_more_text_leaves_no_fragment() {
        for text in [
            r#"secret="abc123def456\"x""#,
            r#"password="abc12345"xyz789""#,
            r"password='abc12345'+'tail9999'",
        ] {
            let out = redact(text);
            assert!(out.contains(REDACTED), "{text} -> {out}");
            for part in ["abc1", "tail", "xyz", "9999", "def456", "x\""] {
                assert!(!out.contains(part), "{text} -> {out}");
            }
        }
    }

    #[test]
    fn a_properly_closed_quote_keeps_the_delimiter_and_the_rest() {
        for (text, want) in [
            (
                r#"{"api_key": "abc123def456", "n": 1}"#,
                r#"{"api_key": "[redacted]", "n": 1}"#,
            ),
            ("password='abc12345' next=1", "password='[redacted]' next=1"),
            (
                r#"[ "token": "abc123def456" ]"#,
                r#"[ "token": "[redacted]" ]"#,
            ),
            (
                "api_key=\"abc123def456\"\nnext line",
                "api_key=\"[redacted]\"\nnext line",
            ),
        ] {
            assert_eq!(redact(text), want, "{text}");
        }
    }

    #[test]
    fn a_bare_value_stops_at_a_separator_and_cannot_hide_the_next_key() {
        // The bare branch replaces the whole `name: value` (and a closing `}` stuck to the
        // value), as `api_key = s3cr3tvalue` always did; what matters is the secret is gone
        // and the earlier label is untouched.
        for (text, want) in [
            (
                r#"{"token": null,password: abc12345}"#,
                format!(r#"{{"token": null,{REDACTED}"#),
            ),
            (
                r#"{"token": nullvalue,password: abc12345}"#,
                format!(r#"{{"token": nullvalue,{REDACTED}"#),
            ),
            (
                r#"{"token": null,"password": "abc12345"}"#,
                format!(r#"{{"token": null,"password": "{REDACTED}"}}"#),
            ),
            // The value `expired;password=abc12345` has a digit, so it goes whole, as on main:
            // it cannot be told from a password that holds a `;`.
            ("token: expired;password=abc12345", REDACTED.to_string()),
            (
                "token: expired, api_key: abc12345xyz",
                format!("token: expired, {REDACTED}"),
            ),
        ] {
            let out = redact(text);
            assert_eq!(out, want, "{text}");
            assert!(!out.contains("abc12345"), "{text} -> {out}");
        }
        // A label and a plain neighbour before the separator are still left alone.
        assert_eq!(
            redact(r#"{"token": null,"x": 1}"#),
            r#"{"token": null,"x": 1}"#
        );
    }

    #[test]
    fn a_secret_holding_a_comma_or_semicolon_is_redacted_whole() {
        for (text, leaked) in [
            ("password: abc,12345", "12345"),
            ("password: hunter2,more99", "more99"),
            ("password: abcdefgh;12345678", "12345678"),
            ("token=p4ss;word1234", "word1234"),
            ("api_key=a1,b2,c3,d4,e5,f6", "f6"),
            ("password=Sup3rS3cret;tail99", "tail99"),
        ] {
            let out = redact(text);
            assert_eq!(out, REDACTED, "{text}");
            assert!(!out.contains(leaked), "{text} -> {out}");
        }
    }

    #[test]
    fn a_secret_with_a_separator_after_a_label_is_redacted_whole() {
        assert_eq!(
            redact("token: expired, password: abc,12345"),
            format!("token: expired, {REDACTED}")
        );
        assert_eq!(
            redact(r#"{"token": null,password: abc,12345}"#),
            format!(r#"{{"token": null,{REDACTED}"#)
        );
    }

    #[test]
    fn quoted_labels_and_short_or_wordlike_values_are_left_alone() {
        for plain in [
            r#""token": "expired""#,
            r#"{"password": "required"}"#,
            "'secret': 'Settings'",
            r#""token": "[redacted]""#,
            r#""commit": "a1e345b8579cc14c09973013fa10e6dc4d079e94""#,
            r#"{"sha": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}"#,
        ] {
            assert_eq!(redact(plain), plain);
        }
    }

    #[test]
    fn a_url_with_an_empty_user_loses_its_password() {
        assert_eq!(
            redact("cache redis://:s3cretpw@cache.internal:6379/0 up"),
            format!("cache redis://{REDACTED}@cache.internal:6379/0 up")
        );
        assert_eq!(
            redact("amqp://:p%40ss@mq.example.com"),
            format!("amqp://{REDACTED}@mq.example.com")
        );
    }

    #[test]
    fn urls_with_a_port_or_a_later_at_sign_are_not_taken_for_credentials() {
        for plain in [
            "redis://cache.internal:6379/0",
            "http://localhost:8080/a@b",
            "https://example.com/users/:id/@me",
            "mailto://:",
        ] {
            assert_eq!(redact(plain), plain);
        }
    }

    #[test]
    fn hugging_face_and_short_openai_project_keys_are_replaced() {
        for secret in [
            "hf_abcdefghijklmnopqrstuvwxyzABCDEF1234",
            "sk-proj-abc123XYZ",
            "sk-proj-Ab1_-Cd2",
        ] {
            let out = redact(&format!("use {secret} here"));
            assert_eq!(out, format!("use {REDACTED} here"), "{secret}");
        }
    }

    #[test]
    fn commit_shas_digests_and_secret_labels_are_left_alone() {
        for plain in [
            "commit a1e345b8579cc14c09973013fa10e6dc4d079e94",
            "sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "Token: expired",
            "Password: required field",
            "Secrets: Settings",
            "Secret: Settings page",
            "API key: required",
            "token = [redacted]",
            "https://example.com/a/b/c/d/e/f/Abc123/Xyz789/long/path/segments/here",
        ] {
            assert_eq!(redact(plain), plain);
        }
    }

    #[test]
    fn bare_urls_without_credentials_are_left_alone() {
        let url = "https://example.com:8080/path?q=1";
        assert_eq!(redact(url), url);
    }

    #[test]
    fn ordinary_text_is_left_alone() {
        for plain in [
            "Login",
            "Sign in to your account",
            "Password",
            "Enter token below",
            "https://example.com/a/very/long/path/that/goes/on/and/on/and/on/forever",
            "an-extremely-long-lowercase-slug-with-many-words-in-it-2024",
            "Supercalifragilisticexpialidocious",
            "main.rs:42",
            "deadbeef",
        ] {
            assert_eq!(redact(plain), plain);
        }
    }

    /// Longest wait a test allows `redact_capped` on hostile input (debug build).
    const TIME_LIMIT: std::time::Duration = std::time::Duration::from_secs(2);

    #[test]
    fn a_long_run_of_assignments_is_cut_before_it_is_scanned() {
        for repeats in [4_000, 16_000] {
            let hostile = "token=x,".repeat(repeats);
            let start = std::time::Instant::now();
            let (out, cut) = redact_capped(&hostile, 200);
            assert!(
                start.elapsed() < TIME_LIMIT,
                "{repeats}: {:?}",
                start.elapsed()
            );
            assert!(cut);
            assert!(out.chars().count() <= 800, "{}", out.len());
        }
    }

    #[test]
    fn text_within_the_bound_is_redacted_whole_and_not_marked_cut() {
        let text = format!("a {} b", "password=hunter2hunter2");
        assert_eq!(
            redact_capped(&text, 200),
            (format!("a {REDACTED} b"), false)
        );
        let at_limit = "y".repeat(40);
        assert_eq!(redact_capped(&at_limit, 10), (at_limit, false));
    }

    #[test]
    fn a_cut_inside_a_secret_leaves_no_fragment_of_it() {
        // max 10 => 40 chars kept; each secret starts 20 chars in, so the cut splits it.
        let filler = "word ".repeat(4);
        for (secret, fragments) in [
            (
                "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
                &["ghp", "abcd"][..],
            ),
            ("postgres://u:hunter2hunter2@h/db", &["hunter", "u:"][..]),
            ("password: abcdefg1234", &["abcd", "g123"][..]),
            ("Bearer abcdefgh12345678", &["abcd"][..]),
            ("sk-abcdefghijklmnopqrstuvwxyz", &["sk-", "abcd"][..]),
        ] {
            let (out, cut) = redact_capped(&format!("{filler}{secret} tail"), 10);
            assert!(cut, "{secret}");
            for f in fragments {
                assert!(!out.contains(f), "{secret} -> {out}");
            }
            assert!(out.starts_with(&filler), "{out}");
            assert!(out.ends_with(REDACTED), "{out}");
            assert!(!out.contains("tail"), "{out}");
        }
    }

    #[test]
    fn a_cut_at_white_space_keeps_the_text_before_it() {
        let text = format!("{}{}", "word ".repeat(8), "x".repeat(50));
        assert_eq!(redact_capped(&text, 10), ("word ".repeat(8), true));
        let text = format!("{} tail", "w".repeat(40));
        assert_eq!(redact_capped(&text, 10), ("w".repeat(40), true));
    }

    #[test]
    fn the_cut_falls_on_a_char_boundary() {
        assert_eq!(
            redact_capped(&"é".repeat(100), 10),
            (REDACTED.to_string(), true)
        );
        let (out, cut) = redact_capped(&"é ".repeat(100), 10);
        assert!(cut);
        assert_eq!(out, "é ".repeat(20));
    }

    #[test]
    fn secret_roles_are_the_password_roles() {
        assert!(is_secret_role("password text"));
        assert!(!is_secret_role("entry"));
    }
}
