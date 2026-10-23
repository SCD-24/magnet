//! Unit tests of the RFB client stream input filter.

use std::cell::Cell;

use crate::rfb::{RfbInputFilter, RfbProtocolError};

const HANDSHAKE: &[u8] = b"RFB 003.008\n\x01\x01";
const PIXEL_FORMAT: &[u8] = &[
    0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0,
];
const ENCODINGS: &[u8] = &[2, 0, 0, 2, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0x21];
const UPDATE: &[u8] = &[3, 1, 0, 0, 0, 0, 5, 0, 3, 32];
const KEY: &[u8] = &[4, 1, 0, 0, 0, 0, 0, 0x61];
const POINTER: &[u8] = &[5, 1, 0, 10, 0, 20];
const CUT_TEXT: &[u8] = &[6, 0, 0, 0, 0, 0, 0, 3, b'a', b'b', b'c'];
const QEMU_KEY: &[u8] = &[255, 0, 0, 1, 0, 0, 0, 0x61, 0, 0, 0, 0x1e];
const RESIZE: &[u8] = &[
    251, 0, 2, 0, 1, 0x90, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 1, 0x90, 0, 0, 0, 0,
];
const FENCE: &[u8] = &[248, 0, 0, 0, 0, 0, 0, 0, 2, 7, 7];

fn filter_after_handshake() -> RfbInputFilter {
    let mut f = RfbInputFilter::new();
    assert_eq!(f.push(HANDSHAKE, &|| false).unwrap(), HANDSHAKE);
    f
}

/// Feeds `data` one byte per `push`, so every message is split across reads.
fn bytewise(f: &mut RfbInputFilter, data: &[u8], allow: &dyn Fn() -> bool) -> Vec<u8> {
    data.iter()
        .flat_map(|b| f.push(std::slice::from_ref(b), allow).unwrap())
        .collect()
}

#[test]
fn input_messages_are_dropped_while_input_is_not_allowed() {
    for input in [
        KEY,
        POINTER,
        CUT_TEXT,
        QEMU_KEY,
        RESIZE,
        &[250, 0, 1, 2][..],
    ] {
        let mut f = filter_after_handshake();
        let stream = [UPDATE, input, UPDATE].concat();
        assert_eq!(
            f.push(&stream, &|| false).unwrap(),
            [UPDATE, UPDATE].concat(),
            "type {}",
            input[0]
        );
    }
}

#[test]
fn input_messages_pass_while_input_is_allowed() {
    let mut f = filter_after_handshake();
    let stream = [KEY, POINTER, CUT_TEXT, QEMU_KEY, RESIZE].concat();
    assert_eq!(f.push(&stream, &|| true).unwrap(), stream);
}

#[test]
fn other_messages_always_pass_byte_exact() {
    let stream = [PIXEL_FORMAT, ENCODINGS, UPDATE, FENCE].concat();
    for allow in [false, true] {
        let mut f = filter_after_handshake();
        assert_eq!(f.push(&stream, &|| allow).unwrap(), stream);
    }
}

#[test]
fn framing_holds_when_every_message_is_split_between_reads() {
    let mut f = RfbInputFilter::new();
    let stream = [
        HANDSHAKE,
        ENCODINGS,
        KEY,
        CUT_TEXT,
        UPDATE,
        POINTER,
        PIXEL_FORMAT,
    ]
    .concat();
    assert_eq!(
        bytewise(&mut f, &stream, &|| false),
        [HANDSHAKE, ENCODINGS, UPDATE, PIXEL_FORMAT].concat()
    );
}

#[test]
fn a_clipboard_payload_that_looks_like_a_key_event_is_not_parsed_as_one() {
    let mut f = filter_after_handshake();
    let mut cut = vec![6, 0, 0, 0, 0, 0, 0, 8];
    cut.extend_from_slice(KEY);
    let stream = [&cut[..], UPDATE].concat();
    assert_eq!(f.push(&stream, &|| false).unwrap(), UPDATE);
    let mut f = filter_after_handshake();
    assert_eq!(f.push(&stream, &|| true).unwrap(), stream);
}

#[test]
fn the_lock_is_read_per_message_so_a_toggle_takes_effect_on_the_next_one() {
    let held = Cell::new(false);
    let allow = || held.get();
    let mut f = filter_after_handshake();
    assert_eq!(
        f.push(&[KEY, &CUT_TEXT[..9]].concat(), &allow).unwrap(),
        b""
    );
    held.set(true);
    // The clipboard message was judged when its head was complete: its tail stays dropped.
    assert_eq!(f.push(&CUT_TEXT[9..], &allow).unwrap(), b"");
    assert_eq!(
        f.push(&[KEY, &CUT_TEXT[..9]].concat(), &allow).unwrap(),
        [KEY, &CUT_TEXT[..9]].concat()
    );
    held.set(false);
    assert_eq!(
        f.push(&CUT_TEXT[9..], &allow),
        Err(RfbProtocolError("input lock lost during an input message")),
        "a payload must not reach the desktop after the lock was released"
    );
    let mut f = filter_after_handshake();
    held.set(true);
    assert_eq!(f.push(&RESIZE[..8], &allow).unwrap(), &RESIZE[..8]);
    held.set(false);
    assert!(f.push(&RESIZE[8..], &allow).is_err());
    let mut f = filter_after_handshake();
    assert_eq!(f.push(&[KEY, UPDATE].concat(), &allow).unwrap(), UPDATE);
}

#[test]
fn an_unknown_message_type_is_an_error() {
    for kind in [1_u8, 7, 127, 249] {
        let mut f = filter_after_handshake();
        let err = f.push(&[UPDATE, &[kind, 0, 0, 0]].concat(), &|| true);
        assert_eq!(
            err,
            Err(RfbProtocolError("unknown client message")),
            "{kind}"
        );
    }
    let mut f = filter_after_handshake();
    assert_eq!(
        f.push(&[255, 1, 0, 0], &|| true),
        Err(RfbProtocolError("unsupported QEMU message"))
    );
}

#[test]
fn the_handshake_is_checked() {
    let mut f = RfbInputFilter::new();
    assert_eq!(
        f.push(b"RFB 003.003\n", &|| true),
        Err(RfbProtocolError("unsupported RFB version"))
    );
    let mut f = RfbInputFilter::new();
    assert_eq!(
        f.push(b"RFB 003.008\n\x10", &|| true),
        Err(RfbProtocolError("unsupported security type"))
    );
}

#[test]
fn vnc_authentication_passes_its_16_byte_response_then_client_init() {
    let mut f = RfbInputFilter::new();
    let auth = [b"RFB 003.007\n\x02".as_slice(), &[4; 16], &[1]].concat();
    assert_eq!(
        bytewise(&mut f, &[&auth[..], KEY].concat(), &|| false),
        auth
    );
}
