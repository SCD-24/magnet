//! The egress key: what the allowlist, run grants and egress cards name for one destination. For
//! the web ports (and an unspecified port, which means 443) it is the bare host, so every existing
//! row keeps its meaning; for any other port it is `host:port`, which no bare-host row can match.

use tonic::Status;

/// Ports whose key is the bare host; 0 is an unspecified port and means 443.
const WEB_PORTS: [u32; 3] = [0, 80, 443];
/// The highest TCP port.
const MAX_PORT: u32 = 65_535;

/// `port`, refused when no TCP port has that number.
pub(super) fn checked_port(port: u32) -> Result<u32, Status> {
    if port > MAX_PORT {
        return Err(Status::invalid_argument("port_out_of_range"));
    }
    Ok(port)
}

/// The key of normalized `host` on `port`: the bare host for 0, 80 and 443, otherwise
/// `host:port`, with an IPv6 literal in brackets.
pub(super) fn egress_key(host: &str, port: u32) -> String {
    if WEB_PORTS.contains(&port) {
        host.to_string()
    } else if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// `(host, port)` of a key; port 0 when it names none. The last colon splits only when the tail is
/// all digits and the head is not a bare IPv6 literal; a bracketed head loses its brackets.
pub(super) fn split_key(key: &str) -> (&str, u32) {
    let Some((head, tail)) = key.rsplit_once(':') else {
        return (key, 0);
    };
    let bare_ipv6 = head.contains(':') && !head.starts_with('[');
    let port = tail
        .parse::<u32>()
        .ok()
        .filter(|_| tail.bytes().all(|b| b.is_ascii_digit()));
    match port {
        Some(port) if !bare_ipv6 => (strip_brackets(head), port),
        _ => (key, 0),
    }
}

fn strip_brackets(head: &str) -> &str {
    head.strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(head)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_ports_key_the_bare_host_and_others_add_the_port() {
        for (host, port, want) in [
            ("git.example.com", 0, "git.example.com"),
            ("git.example.com", 80, "git.example.com"),
            ("git.example.com", 443, "git.example.com"),
            ("git.example.com", 22, "git.example.com:22"),
            ("git.example.com", 8443, "git.example.com:8443"),
            ("::1", 22, "[::1]:22"),
            ("::1", 443, "::1"),
        ] {
            assert_eq!(egress_key(host, port), want, "{host} {port}");
        }
    }

    #[test]
    fn a_port_above_65535_is_refused() {
        assert_eq!(checked_port(65_535).unwrap(), 65_535);
        assert_eq!(checked_port(0).unwrap(), 0);
        let err = checked_port(65_536).unwrap_err();
        assert_eq!(
            (err.code(), err.message()),
            (tonic::Code::InvalidArgument, "port_out_of_range")
        );
    }

    #[test]
    fn keys_split_back_into_host_and_port() {
        for (key, want) in [
            ("git.example.com", ("git.example.com", 0)),
            ("git.example.com:22", ("git.example.com", 22)),
            ("[::1]:22", ("::1", 22)),
            ("::1", ("::1", 0)),
            ("fe80::22", ("fe80::22", 0)),
            ("a.com:+22", ("a.com:+22", 0)),
            ("a.com:", ("a.com:", 0)),
            ("a.com:99999999999", ("a.com:99999999999", 0)),
        ] {
            assert_eq!(split_key(key), want, "{key}");
        }
    }
}
