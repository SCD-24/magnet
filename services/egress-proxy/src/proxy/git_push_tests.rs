//! The push command-list parser and the git request classifier.

use super::git_push::{classify, parse, GitRequest, Parsed, RefUpdate};

const OLD: &str = "1111111111111111111111111111111111111111";
const NEW: &str = "2222222222222222222222222222222222222222";
const ZERO: &str = "0000000000000000000000000000000000000000";
const FLUSH: &[u8] = b"0000";

/// Frames `payload` as one pkt-line.
fn pkt(payload: &[u8]) -> Vec<u8> {
    let mut out = format!("{:04x}", payload.len() + 4).into_bytes();
    out.extend_from_slice(payload);
    out
}

/// One command packet, with optional capabilities after a NUL.
fn cmd(old: &str, new: &str, name: &str, caps: Option<&str>) -> Vec<u8> {
    let mut line = format!("{old} {new} {name}").into_bytes();
    if let Some(caps) = caps {
        line.push(0);
        line.extend_from_slice(caps.as_bytes());
    }
    line.push(b'\n');
    pkt(&line)
}

/// Packets joined, then a flush.
fn list(packets: &[Vec<u8>]) -> Vec<u8> {
    let mut out = packets.concat();
    out.extend_from_slice(FLUSH);
    out
}

fn update(name: &str, old: &str, new: &str) -> RefUpdate {
    RefUpdate {
        name: name.to_owned(),
        old_sha: old.to_owned(),
        new_sha: new.to_owned(),
    }
}

fn refused(buf: &[u8]) -> bool {
    matches!(parse(buf), Parsed::Refused(_))
}

#[test]
fn one_command_list() {
    let buf = list(&[cmd(OLD, NEW, "refs/heads/main", None)]);
    let want = Parsed::Commands {
        updates: vec![update("refs/heads/main", OLD, NEW)],
        consumed: buf.len(),
    };
    assert_eq!(parse(&buf), want);
}

#[test]
fn three_commands_with_capabilities_on_first() {
    let buf = list(&[
        cmd(
            OLD,
            NEW,
            "refs/heads/a",
            Some("report-status side-band-64k"),
        ),
        cmd(OLD, NEW, "refs/heads/b", None),
        cmd(NEW, OLD, "refs/tags/v1", Some("atomic")),
    ]);
    let Parsed::Commands { updates, consumed } = parse(&buf) else {
        panic!("not a command list");
    };
    let names: Vec<_> = updates.iter().map(|u| u.name.as_str()).collect();
    assert_eq!(names, ["refs/heads/a", "refs/heads/b", "refs/tags/v1"]);
    assert_eq!(consumed, buf.len());
}

#[test]
fn sha256_ids_are_lower_cased() {
    let old = "AB".repeat(32);
    let new = "cd".repeat(32);
    let buf = list(&[cmd(&old, &new, "refs/heads/main", None)]);
    let Parsed::Commands { updates, .. } = parse(&buf) else {
        panic!("not a command list");
    };
    assert_eq!(updates, [update("refs/heads/main", &"ab".repeat(32), &new)]);
}

#[test]
fn split_at_every_offset_is_incomplete_until_whole() {
    let buf = list(&[
        cmd(OLD, NEW, "refs/heads/a", Some("report-status")),
        cmd(OLD, NEW, "refs/heads/b", None),
    ]);
    let whole = parse(&buf);
    assert!(matches!(whole, Parsed::Commands { .. }));
    for cut in 0..buf.len() {
        assert_eq!(parse(&buf[..cut]), Parsed::Incomplete, "cut at {cut}");
    }
}

#[test]
fn delete_parses() {
    let buf = list(&[cmd(OLD, ZERO, "refs/heads/gone", None)]);
    let Parsed::Commands { updates, .. } = parse(&buf) else {
        panic!("not a command list");
    };
    assert_eq!(updates, [update("refs/heads/gone", OLD, ZERO)]);
}

#[test]
fn malformed_lists_are_refused() {
    let short = &OLD[..39];
    let long = "a".repeat(64);
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("push-cert", list(&[pkt(b"push-cert\0report-status\n")])),
        (
            "delimiter",
            [cmd(OLD, NEW, "refs/heads/m", None), b"0001".to_vec()].concat(),
        ),
        ("response end", b"0002".to_vec()),
        ("length 3", b"0003".to_vec()),
        ("not hex", b"00g4".to_vec()),
        ("short sha", list(&[cmd(short, NEW, "refs/heads/m", None)])),
        ("mixed sha", list(&[cmd(OLD, &long, "refs/heads/m", None)])),
        ("outside refs", list(&[cmd(OLD, NEW, "heads/main", None)])),
        ("space in ref", list(&[cmd(OLD, NEW, "refs/a b", None)])),
        ("empty packet", list(&[pkt(b"")])),
        (
            "long ref",
            list(&[cmd(OLD, NEW, &format!("refs/{}", "x".repeat(296)), None)]),
        ),
    ];
    for (what, buf) in cases {
        assert!(refused(&buf), "{what} was not refused");
    }
}

#[test]
fn ref_at_limit_parses() {
    let name = format!("refs/{}", "x".repeat(295));
    assert!(matches!(
        parse(&list(&[cmd(OLD, NEW, &name, None)])),
        Parsed::Commands { .. }
    ));
}

#[test]
fn hundred_commands_pass_and_one_more_is_refused() {
    let one = cmd(OLD, NEW, "refs/heads/x", None);
    assert!(matches!(
        parse(&list(&vec![one.clone(); 100])),
        Parsed::Commands { .. }
    ));
    assert!(refused(&list(&vec![one; 101])));
}

#[test]
fn oversized_lists_are_refused() {
    assert!(refused(&vec![b'a'; 70_000]));
    // Two valid commands padded with capabilities past the byte limit.
    let pad = "x".repeat(40_000);
    let big = cmd(OLD, NEW, "refs/heads/a", Some(&pad));
    assert!(refused(&[big.clone(), big].concat()));
    // A header that would end past the limit is refused before it arrives.
    let first = cmd(OLD, NEW, "refs/heads/a", Some(&"x".repeat(65_535 - 100)));
    assert_eq!(first.len(), 65_535);
    assert!(refused(&[first.clone(), b"00".to_vec()].concat()));
    assert!(refused(&[first, FLUSH.to_vec()].concat()));
}

#[test]
fn bytes_after_flush_are_not_consumed() {
    let head = list(&[cmd(OLD, NEW, "refs/heads/main", None)]);
    let buf = [head.clone(), b"PACK\0\0\0\x02junk".to_vec()].concat();
    let Parsed::Commands { consumed, .. } = parse(&buf) else {
        panic!("not a command list");
    };
    assert_eq!(consumed, head.len());
}

#[test]
fn flush_alone_is_a_probe() {
    assert_eq!(parse(FLUSH), Parsed::Probe { consumed: 4 });
    assert_eq!(parse(b"0000PACKmore"), Parsed::Probe { consumed: 4 });
}

#[test]
fn shallow_lines_are_skipped_but_not_as_a_probe() {
    let shallow = pkt(format!("shallow {OLD}\n").as_bytes());
    let buf = list(&[shallow.clone(), cmd(OLD, NEW, "refs/heads/m", None)]);
    assert!(matches!(parse(&buf), Parsed::Commands { .. }));
    assert!(refused(&list(&[shallow])));
    assert!(refused(&list(&[pkt(b"shallow nothex\n")])));
}

#[test]
fn push_options_are_refused() {
    let caps = Some("report-status push-options atomic");
    assert!(refused(&list(&[cmd(OLD, NEW, "refs/heads/m", caps)])));
    let later = cmd(OLD, NEW, "refs/heads/b", Some("push-options"));
    assert!(refused(&list(&[
        cmd(OLD, NEW, "refs/heads/a", None),
        later
    ])));
}

/// Fixed-seed xorshift generator for the never-panics sweep.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn byte_from(&mut self, alphabet: &[u8]) -> u8 {
        let i = usize::try_from(self.next() % alphabet.len() as u64).unwrap();
        alphabet[i]
    }
}

#[test]
fn arbitrary_bytes_never_panic() {
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let pkt_like = b"0123456789abcdefABCDEF \0\nrefs/push-cert shallow";
    let seed = list(&[cmd(OLD, NEW, "refs/heads/m", Some("report-status"))]);
    for round in 0..600 {
        let len = usize::try_from(rng.next() % 300).unwrap();
        let mut buf: Vec<u8> = match round % 3 {
            0 => (0..len).map(|_| rng.byte_from(pkt_like)).collect(),
            1 => (0..len).map(|_| rng.next().to_le_bytes()[0]).collect(),
            _ => seed.clone(),
        };
        if round % 3 == 2 {
            let at = usize::try_from(rng.next() % buf.len() as u64).unwrap();
            buf[at] = rng.next().to_le_bytes()[0];
        }
        let _ = parse(&buf);
    }
}

#[test]
fn classify_reads_paths_once_and_strictly() {
    use GitRequest::{Other, Push, Read, Unreadable, UploadPack};
    let cases = [
        ("POST", "/r.git/git%2Dreceive%2Dpack", Push),
        ("POST", "/r.git/git%2dreceive%2dpack", Push),
        ("POST", "/r.git//git-receive-pack", Push),
        ("POST", "/r.git/git-receive-pack?x=1", Push),
        ("POST", "/r.git/git%252Dreceive-pack", Unreadable),
        ("POST", "/r.git/git-upload-pack", UploadPack),
        ("GET", "/r.git/git-upload-pack", Read),
        ("HEAD", "/r.git/info/refs", Read),
        ("GET", "/r.git/info/refs?service=git-receive-pack", Read),
        ("POST", "/r.git/other", Other),
        ("post", "/r.git/git-receive-pack", Other),
        ("POST", "/r.git/git-receive-pack/", Other),
        ("POST", "/r.git/../git-receive-pack", Unreadable),
        ("POST", "/r.git/./git-upload-pack", Unreadable),
        ("POST", "/r.git/%2e%2e/git-upload-pack", Unreadable),
        ("POST", "/r.git\\git-receive-pack", Unreadable),
        ("POST", "/r.git/%5cgit-receive-pack", Unreadable),
        ("POST", "/r.git/%00/git-upload-pack", Unreadable),
        ("POST", "/r.git/\0/git-upload-pack", Unreadable),
        ("POST", "/r.git/%zz", Unreadable),
        ("POST", "/r.git/%ff", Unreadable),
    ];
    for (method, path, want) in cases {
        assert_eq!(classify(method, path, None), want, "{method} {path}");
    }
}

#[test]
fn classify_push_content_type_wins_over_method_and_path() {
    let ct = "Application/X-Git-Receive-Pack-Request; charset=utf-8 ";
    assert_eq!(classify("POST", "/elsewhere", Some(ct)), GitRequest::Push);
    assert_eq!(classify("PUT", "/r.git/x", Some(ct)), GitRequest::Push);
    assert_eq!(
        classify("GET", "/r.git/info/refs", Some(ct)),
        GitRequest::Push
    );
    assert_eq!(
        classify("PUT", "/r.git/../x", Some(ct)),
        GitRequest::Unreadable
    );
    let fetch = Some("application/x-git-upload-pack-request");
    assert_eq!(
        classify("POST", "/r.git/git-upload-pack", fetch),
        GitRequest::UploadPack
    );
}
