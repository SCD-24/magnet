use std::collections::HashMap;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use guard_proto::temporal::api::common::v1::Payload;
use prost::Message;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};

pub const ENCRYPTED_ENCODING: &[u8] = b"binary/encrypted";
pub const KEY_ID_METADATA: &str = "encryption-key-id";
const AAD_METADATA: &str = "encryption-aad";
const AAD_WORKFLOW_V1: &[u8] = b"wf-v1";
const AAD_PREFIX: &str = "magnet/v1";
const ENCODING_METADATA: &str = "encoding";
const KEY_BYTES: usize = 32;
const KEY_ID_MAX: usize = 64;
const MAX_KEYS: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PayloadKeyError(pub &'static str);

impl std::fmt::Display for PayloadKeyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "TEMPORAL_PAYLOAD_KEY: {}", self.0)
    }
}

impl std::error::Error for PayloadKeyError {}

#[derive(Clone)]
pub struct PayloadKey {
    id: String,
    key: [u8; KEY_BYTES],
}

impl std::fmt::Debug for PayloadKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PayloadKey")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

impl PartialEq for PayloadKey {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id && self.key == other.key
    }
}

impl Eq for PayloadKey {}

fn parse_entry(entry: &str) -> Result<PayloadKey, PayloadKeyError> {
    let (id, b64) = entry
        .split_once(':')
        .filter(|(id, _)| !id.is_empty())
        .ok_or(PayloadKeyError(
            "no key id (want <keyId>:<base64 of 32 bytes>)",
        ))?;
    if id.len() > KEY_ID_MAX
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(PayloadKeyError(
            "key id must be 1-64 characters of A-Z a-z 0-9 . _ -",
        ));
    }
    let raw = STANDARD
        .decode(b64)
        .map_err(|_| PayloadKeyError("not base64"))?;
    let key: [u8; KEY_BYTES] = raw
        .as_slice()
        .try_into()
        .map_err(|_| PayloadKeyError("wrong key length"))?;
    if STANDARD.encode(key) != b64 {
        return Err(PayloadKeyError("not canonical base64"));
    }
    Ok(PayloadKey {
        id: id.to_string(),
        key,
    })
}

impl PayloadKey {
    pub fn parse(value: &str) -> Result<Self, PayloadKeyError> {
        let entries: Vec<&str> = value.split(',').collect();
        if entries.len() > MAX_KEYS {
            return Err(PayloadKeyError("lists too many keys"));
        }
        let keys = entries
            .into_iter()
            .map(parse_entry)
            .collect::<Result<Vec<_>, _>>()?;
        let mut ids: Vec<&str> = keys.iter().map(|k| k.id.as_str()).collect();
        ids.sort_unstable();
        ids.dedup();
        if ids.len() != keys.len() {
            return Err(PayloadKeyError("repeats a key id"));
        }
        keys.into_iter()
            .next()
            .ok_or(PayloadKeyError("lists no key"))
    }

    #[must_use]
    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn encrypt(&self, payload: &Payload) -> Result<Payload, PayloadKeyError> {
        self.encrypt_with_iv(payload, random_iv()?, None)
    }

    pub fn encrypt_for_workflow(
        &self,
        payload: &Payload,
        namespace: &str,
        workflow_id: &str,
    ) -> Result<Payload, PayloadKeyError> {
        let aad = workflow_aad(namespace, workflow_id);
        self.encrypt_with_iv(payload, random_iv()?, Some(aad.as_slice()))
    }

    fn encrypt_with_iv(
        &self,
        payload: &Payload,
        iv: [u8; NONCE_LEN],
        aad: Option<&[u8]>,
    ) -> Result<Payload, PayloadKeyError> {
        let key = LessSafeKey::new(
            UnboundKey::new(&AES_256_GCM, &self.key)
                .map_err(|_| PayloadKeyError("unusable key"))?,
        );
        let mut sealed = payload.encode_to_vec();
        let seal_aad = Aad::from(aad.unwrap_or_default());
        key.seal_in_place_append_tag(Nonce::assume_unique_for_key(iv), seal_aad, &mut sealed)
            .map_err(|_| PayloadKeyError("encryption failed"))?;
        let mut data = Vec::with_capacity(NONCE_LEN + sealed.len());
        data.extend_from_slice(&iv);
        data.extend_from_slice(&sealed);
        let mut metadata = HashMap::from([
            (ENCODING_METADATA.to_string(), ENCRYPTED_ENCODING.to_vec()),
            (KEY_ID_METADATA.to_string(), self.id.clone().into_bytes()),
        ]);
        if aad.is_some() {
            metadata.insert(AAD_METADATA.to_string(), AAD_WORKFLOW_V1.to_vec());
        }
        Ok(Payload { metadata, data })
    }
}

fn random_iv() -> Result<[u8; NONCE_LEN], PayloadKeyError> {
    let mut iv = [0u8; NONCE_LEN];
    SystemRandom::new()
        .fill(&mut iv)
        .map_err(|_| PayloadKeyError("no random bytes"))?;
    Ok(iv)
}

fn workflow_aad(namespace: &str, workflow_id: &str) -> Vec<u8> {
    format!("{AAD_PREFIX}|{namespace}|{workflow_id}").into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::aead::{LessSafeKey, UnboundKey};

    fn b64(byte: u8) -> String {
        STANDARD.encode([byte; KEY_BYTES])
    }

    fn json_payload(text: &str) -> Payload {
        Payload {
            metadata: HashMap::from([("encoding".to_string(), b"json/plain".to_vec())]),
            data: text.as_bytes().to_vec(),
        }
    }

    fn decrypt(key: &PayloadKey, enc: &Payload) -> Payload {
        decrypt_with_aad(key, enc, b"")
    }

    fn decrypt_with_aad(key: &PayloadKey, enc: &Payload, aad: &[u8]) -> Payload {
        let data = &enc.data;
        let (iv, rest) = data.split_at(NONCE_LEN);
        let k = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key.key).unwrap());
        let mut buf = rest.to_vec();
        let plain = k
            .open_in_place(
                Nonce::try_assume_unique_for_key(iv).unwrap(),
                Aad::from(aad),
                &mut buf,
            )
            .unwrap();
        Payload::decode(&*plain).unwrap()
    }

    fn open_fails(key: &PayloadKey, enc: &Payload, aad: &[u8]) -> bool {
        let (iv, rest) = enc.data.split_at(NONCE_LEN);
        let k = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key.key).unwrap());
        let mut buf = rest.to_vec();
        k.open_in_place(
            Nonce::try_assume_unique_for_key(iv).unwrap(),
            Aad::from(aad),
            &mut buf,
        )
        .is_err()
    }

    #[test]
    fn round_trips_and_hides_the_plaintext_and_the_encoding() {
        let key = PayloadKey::parse(&format!("k1:{}", b64(7))).unwrap();
        let plain = json_payload(r#"{"approvalId":"A1","approved":true}"#);
        let enc = key.encrypt(&plain).unwrap();
        assert_eq!(enc.metadata["encoding"], b"binary/encrypted".to_vec());
        assert_eq!(enc.metadata["encryption-key-id"], b"k1".to_vec());
        assert_eq!(enc.metadata.len(), 2);
        let text = String::from_utf8_lossy(&enc.data);
        assert!(!text.contains("approvalId"));
        assert!(!text.contains("json/plain"));
        assert_eq!(decrypt(&key, &enc), plain);
    }

    #[test]
    fn uses_a_fresh_iv_per_payload() {
        let key = PayloadKey::parse(&format!("k1:{}", b64(7))).unwrap();
        let p = json_payload("{}");
        let (a, b) = (key.encrypt(&p).unwrap(), key.encrypt(&p).unwrap());
        assert_ne!(a.data[..NONCE_LEN], b.data[..NONCE_LEN]);
    }

    #[test]
    fn matches_the_node_codec_known_answer() {
        let key = PayloadKey::parse(&format!("k1:{}", b64(1))).unwrap();
        let iv: [u8; NONCE_LEN] = core::array::from_fn(|i| u8::try_from(i).unwrap());
        let enc = key
            .encrypt_with_iv(&json_payload(r#"{"a":1}"#), iv, None)
            .unwrap();
        assert_eq!(
            hex::encode(&enc.data),
            include_str!("payload_codec_kat.hex").trim()
        );
    }

    #[test]
    fn matches_the_node_codec_workflow_bound_known_answer() {
        let key = PayloadKey::parse(&format!("k1:{}", b64(1))).unwrap();
        let iv: [u8; NONCE_LEN] = core::array::from_fn(|i| u8::try_from(i).unwrap());
        let aad = workflow_aad("magnet", "task-T1");
        assert_eq!(aad, b"magnet/v1|magnet|task-T1".to_vec());
        let enc = key
            .encrypt_with_iv(&json_payload(r#"{"a":1}"#), iv, Some(aad.as_slice()))
            .unwrap();
        assert_eq!(
            hex::encode(&enc.data),
            include_str!("payload_codec_wf_kat.hex").trim()
        );
        assert_eq!(enc.metadata[AAD_METADATA], b"wf-v1".to_vec());
    }

    #[test]
    fn a_workflow_bound_payload_opens_only_under_its_own_workflow() {
        let key = PayloadKey::parse(&format!("k1:{}", b64(7))).unwrap();
        let plain = json_payload(r#"{"approvalId":"A1","approved":true}"#);
        let enc = key.encrypt_for_workflow(&plain, "ns", "task-T1").unwrap();
        assert_eq!(enc.metadata["encryption-aad"], b"wf-v1".to_vec());
        assert_eq!(enc.metadata.len(), 3);
        let own = workflow_aad("ns", "task-T1");
        assert_eq!(decrypt_with_aad(&key, &enc, &own), plain);
        for (ns, id) in [("ns", "task-T2"), ("other", "task-T1")] {
            assert!(open_fails(&key, &enc, &workflow_aad(ns, id)), "{ns} {id}");
        }
        assert!(open_fails(&key, &enc, b""), "unbound AAD must not open it");
    }

    #[test]
    fn an_unbound_payload_has_no_marker() {
        let key = PayloadKey::parse(&format!("k1:{}", b64(7))).unwrap();
        let enc = key.encrypt(&json_payload("{}")).unwrap();
        assert!(!enc.metadata.contains_key(AAD_METADATA));
    }

    #[test]
    fn accepts_a_rotation_list_and_encrypts_with_the_first_key() {
        let list = format!("new:{},old:{}", b64(2), b64(3));
        let key = PayloadKey::parse(&list).unwrap();
        assert_eq!(key.id(), "new");
        assert_eq!(key, PayloadKey::parse(&format!("new:{}", b64(2))).unwrap());
    }

    #[test]
    fn refuses_malformed_values_without_echoing_them() {
        let good = b64(1);
        let long_id = "a".repeat(65);
        let bad = [
            String::new(),
            good.clone(),
            format!(":{good}"),
            format!("k 1:{good}"),
            format!("{long_id}:{good}"),
            "k1:not base64!!".to_string(),
            format!("k1:{}", STANDARD.encode([1u8; 16])),
            format!("k1:{}", STANDARD.encode([1u8; 33])),
            format!("k1:{good},k1:{}", b64(2)),
            format!("k1:{good},"),
            (0..9)
                .map(|i| format!("k{i}:{good}"))
                .collect::<Vec<_>>()
                .join(","),
        ];
        for value in bad {
            let err = PayloadKey::parse(&value).expect_err(&value);
            assert!(!err.to_string().contains(&good), "{err}");
        }
    }

    #[test]
    fn refuses_non_canonical_padding_bits() {
        let canonical = b64(1);
        let last = canonical.chars().rev().nth(1).unwrap();
        let alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let other = alphabet
            .chars()
            .nth((alphabet.find(last).unwrap() + 1) % alphabet.len())
            .unwrap();
        let bad = format!("{}{other}=", &canonical[..canonical.len() - 2]);
        assert!(PayloadKey::parse(&format!("k1:{bad}")).is_err());
        assert!(PayloadKey::parse(&format!("k1:{canonical}")).is_ok());
    }

    #[test]
    fn debug_hides_the_key() {
        let key = PayloadKey::parse(&format!("k1:{}", b64(7))).unwrap();
        let text = format!("{key:?}");
        assert!(text.contains("k1"));
        assert!(!text.contains(&b64(7)));
    }
}
