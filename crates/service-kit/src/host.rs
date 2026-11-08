//! The one hostname normalization shared by the Policy Guard and the egress proxy.

/// Lower-cases ASCII letters in `host` and strips one trailing dot.
#[must_use]
pub fn normalize_host(host: &str) -> String {
    let h = host.to_ascii_lowercase();
    h.strip_suffix('.').map_or(h.clone(), str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::normalize_host;

    #[test]
    fn lowercases_and_strips_one_trailing_dot() {
        let cases = [
            ("api.example.com", "api.example.com"),
            ("API.Example.COM", "api.example.com"),
            ("api.example.com.", "api.example.com"),
            ("API.EXAMPLE.COM.", "api.example.com"),
            ("api.example.com..", "api.example.com."),
            ("example.com..", "example.com."),
            ("*.Example.com", "*.example.com"),
            ("*.Example.com.", "*.example.com"),
            (".", ""),
            ("", ""),
            ("B\u{dc}CHER.example", "b\u{dc}cher.example"),
        ];
        for (input, want) in cases {
            assert_eq!(normalize_host(input), want, "{input}");
        }
    }
}
