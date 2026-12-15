//! Redaction of secrets in `ui_tree` text. The accessibility tree shows whatever is on screen,
//! and the model (and the transcript) must not receive a password a page holds or a token a page
//! prints. Password-field values are dropped by role; token-like strings are replaced wherever
//! they occur in a name, value, title or text line.

use std::borrow::Cow;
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
    r"\bsk-[A-Za-z0-9_-]{16,}",
    r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
    r"\bxox[abposr]-[0-9A-Za-z-]{10,}",
    r"\b[sr]k_live_[0-9A-Za-z]{16,}",
    r"\bAIza[0-9A-Za-z_-]{35}",
    r"\bglpat-[0-9A-Za-z_-]{20,}",
    r"\bnpm_[A-Za-z0-9]{36}",
    r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.?[A-Za-z0-9_-]*",
    r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----",
    r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}",
    r"(?i)\b(?:password|passwd|secret|token|api[_-]?key)\w*\s*[:=]\s*\S{6,}",
    r"\b[0-9a-fA-F]{32,}\b",
];
/// Long base64-like runs; a match is redacted only if [`looks_opaque`].
const OPAQUE_PATTERN: &str = r"[A-Za-z0-9+_-]{40,}={0,2}";

static TOKENS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    TOKEN_PATTERNS
        .iter()
        .map(|p| Regex::new(p).expect("token pattern is valid"))
        .collect()
});
static OPAQUE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(OPAQUE_PATTERN).expect("opaque pattern is valid"));

/// Whether `run` mixes lower case, upper case and digits, as a random token does and a long word
/// or a slug does not.
fn looks_opaque(run: &str) -> bool {
    run.chars().count() >= OPAQUE_MIN_CHARS
        && run.chars().any(|c| c.is_ascii_lowercase())
        && run.chars().any(|c| c.is_ascii_uppercase())
        && run.chars().any(|c| c.is_ascii_digit())
}

/// `text` with every token-like string replaced by [`REDACTED`].
#[must_use]
pub fn redact(text: &str) -> String {
    let mut out = Cow::Borrowed(text);
    for re in TOKENS.iter() {
        if re.is_match(&out) {
            out = Cow::Owned(re.replace_all(&out, REDACTED).into_owned());
        }
    }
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
    fn long_hex_and_mixed_case_base64_are_replaced() {
        let hex = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(redact(&format!("sha {hex}")), format!("sha {REDACTED}"));
        let b64 = "dGhpcyBpcyBhIHZlcnkgbG9uZyBCYXNlNjQgc2VjcmV0MTIz";
        assert_eq!(redact(b64), REDACTED);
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
