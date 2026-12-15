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
const URL_CREDENTIALS_PATTERN: &str = r"\b([A-Za-z][A-Za-z0-9+.-]*://)[^\s/@:]+:[^\s/@]+@";
/// `NAME = value` or `NAME: value` where NAME holds a secret keyword (so `DB_PASSWORD`,
/// `AWS_SECRET_ACCESS_KEY`, `client_secret` and `?access_token` count); group 1 is the value.
/// Only a value that [`looks_random`] is replaced, so a label like `Token: expired` stays.
const KEYWORD_PATTERN: &str =
    r"(?i)[A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key)[A-Za-z0-9_]*\s*[:=]\s*(\S{8,})";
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
    let keyword = |c: &Captures| {
        if looks_random(&c[1]) {
            REDACTED.to_string()
        } else {
            c[0].to_string()
        }
    };
    out = KEYWORD.replace_all(&out, keyword).into_owned();
    let opaque = |c: &Captures| {
        if looks_opaque(&c[0]) {
            REDACTED.to_string()
        } else {
            c[0].to_string()
        }
    };
    OPAQUE.replace_all(&out, opaque).into_owned()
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

    #[test]
    fn secret_roles_are_the_password_roles() {
        assert!(is_secret_role("password text"));
        assert!(!is_secret_role("entry"));
    }
}
