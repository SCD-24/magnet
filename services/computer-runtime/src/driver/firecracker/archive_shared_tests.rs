//! Tests of the shared disk in cold storage: archived with or without a snapshot under its own
//! manifest key, fetched back by both fetches, verified, and invisible to an older runtime.

use super::*;

/// Every path an archive may hold under the rules of commit ee88f128, before the shared disk.
const OLD_KNOWN: [&str; 5] = [
    "workspace.ext4",
    "volume-id",
    "rootfs.ext4",
    "snapshot/vmstate",
    "snapshot/mem",
];

/// What an older runtime reads of a manifest: (vm id, files, volume id checksum, has snapshot).
type OldManifest = (String, Vec<(String, u64)>, Option<String>, bool);

/// `Manifest::parse` as of commit ee88f128, unchanged but for its return type: an older runtime
/// refuses any manifest this returns `None` for.
fn old_parse(v: &Value) -> Option<OldManifest> {
    let file = |f: &Value| -> Option<(String, u64)> {
        let path = f.get("path")?.as_str()?;
        if !OLD_KNOWN.contains(&path) {
            return None;
        }
        Some((path.to_string(), f.get("len")?.as_u64()?))
    };
    Some((
        v.get("vm_id")?.as_str()?.to_string(),
        v.get("files")?
            .as_array()?
            .iter()
            .map(file)
            .collect::<Option<_>>()?,
        match v.get("volume_id_sha256")? {
            Value::Null => None,
            s => Some(s.as_str()?.to_string()),
        },
        v.get("has_snapshot")?.as_bool()?,
    ))
}

/// Writes a sparse shared disk ([`sparse_file`]) and returns its content.
fn shared(layout: &VmLayout) -> Vec<u8> {
    std::fs::create_dir_all(layout.root()).unwrap();
    sparse_file(&layout.shared_disk());
    std::fs::read(layout.shared_disk()).unwrap()
}

/// The archived manifest as written.
fn raw(env: &Env) -> Value {
    serde_json::from_slice(&std::fs::read(cold(env).join(MANIFEST)).unwrap()).unwrap()
}

#[tokio::test]
async fn the_shared_disk_is_archived_with_or_without_a_snapshot_and_both_fetches_bring_it_back() {
    for (snapshot, with_snapshot) in [(true, true), (true, false), (false, false), (false, true)] {
        let case = format!("snapshot={snapshot} with_snapshot={with_snapshot}");
        let env = env();
        let l = layout(&env);
        hibernated(&l, snapshot);
        let disk = shared(&l);
        archive_ok(&env, &l).await;
        assert!(!l.shared_disk().exists(), "{case}: left behind");
        assert!(archived(&env.cfg, &l).unwrap(), "{case}");
        let manifest = complete(&env.cfg, ID).unwrap().unwrap();
        let len = manifest.shared_disk.as_ref().map(|d| d.len);
        assert_eq!(len, Some(disk.len() as u64), "{case}");
        assert_eq!(std::fs::read(cold(&env).join(SHARED)).unwrap(), disk);

        fetch_ok(&env, &l, with_snapshot).await;
        assert_eq!(std::fs::read(l.shared_disk()).unwrap(), disk, "{case}");
        assert_eq!(has_snapshot(&l), snapshot && with_snapshot, "{case}");
        assert!(!entries(l.root()).iter().any(|n| n.ends_with(STAGED)));
    }
}

#[tokio::test]
async fn a_manifest_with_the_shared_disk_passes_an_older_runtimes_rules() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    let disk = shared(&l);
    archive_ok(&env, &l).await;
    let raw = raw(&env);
    assert_eq!(raw[SHARED_KEY], json!({ "len": disk.len() }), "{raw}");
    let manifest = complete(&env.cfg, ID).unwrap().unwrap();
    let (vm_id, files, sha, has_snapshot) = old_parse(&raw).expect("an older runtime refuses it");
    assert_eq!(vm_id, ID);
    assert!(files.iter().all(|(p, _)| OLD_KNOWN.contains(&p.as_str())));
    assert_eq!(files, manifest.files);
    assert_eq!(sha, manifest.volume_id_sha256);
    assert!(has_snapshot);

    let mut listed = raw.clone();
    let entry = json!({ "path": SHARED, "len": 1 });
    listed["files"].as_array_mut().unwrap().push(entry);
    assert!(
        old_parse(&listed).is_none(),
        "the old rules refuse a new path"
    );
}

#[tokio::test]
async fn a_manifest_without_the_shared_disk_key_restores_without_one() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, true);
    archive_ok(&env, &l).await;
    let mut raw = raw(&env);
    assert!(raw[SHARED_KEY].is_null(), "no disk, no copy: {raw}");
    raw.as_object_mut().unwrap().remove(SHARED_KEY);
    std::fs::write(cold(&env).join(MANIFEST), raw.to_string()).unwrap();
    let manifest = complete(&env.cfg, ID).unwrap().unwrap();
    assert!(manifest.shared_disk.is_none() && manifest.has_snapshot);
    fetch_ok(&env, &l, true).await;
    assert!(l.workspace().exists() && has_snapshot(&l));
    assert!(!l.shared_disk().exists(), "a fetch never makes a disk");

    for bad in [json!(1), json!({ "size": 1 }), json!({ "len": "1" })] {
        raw[SHARED_KEY] = bad;
        std::fs::write(cold(&env).join(MANIFEST), raw.to_string()).unwrap();
        let err = complete(&env.cfg, ID).unwrap_err();
        assert!(err.message().contains("invalid manifest"), "{raw}");
    }
}

#[tokio::test]
async fn a_wrong_length_shared_copy_is_refused_and_a_partial_fetch_still_reads_as_archived() {
    let env = env();
    let l = layout(&env);
    hibernated(&l, false);
    let disk = shared(&l);
    archive_ok(&env, &l).await;
    let manifest = complete(&env.cfg, ID).unwrap().unwrap();
    let copy = std::fs::OpenOptions::new()
        .write(true)
        .open(cold(&env).join(SHARED))
        .unwrap();
    copy.set_len(disk.len() as u64 + 1).unwrap();

    let mut g = guard(&l);
    let err = fetch(&LinuxHostTools, &env.cfg, &l, &manifest, false, &mut g)
        .await
        .unwrap_err();
    drop(g);
    assert!(err.message().contains("manifest says"), "{err}");
    assert!(!l.shared_disk().exists() && !l.workspace().exists());
    assert!(!entries(l.root()).iter().any(|n| n.ends_with(STAGED)));
    assert!(archived(&env.cfg, &l).unwrap());

    copy.set_len(disk.len() as u64).unwrap();
    let call = async {
        let mut g = guard(&l);
        fetch(&LinuxHostTools, &env.cfg, &l, &manifest, false, &mut g)
            .await
            .unwrap();
        g.disarm();
    };
    // Polled once: the copy is under way when the call is dropped.
    tokio::time::timeout(Duration::ZERO, call)
        .await
        .expect_err("the fetch finished in one poll");
    assert!(archived(&env.cfg, &l).unwrap(), "a dropped fetch");
    std::fs::write(l.shared_disk(), b"fetched before the volume").unwrap();
    assert!(
        archived(&env.cfg, &l).unwrap(),
        "the volume is renamed last"
    );
    fetch_ok(&env, &l, false).await;
    assert_eq!(std::fs::read(l.shared_disk()).unwrap(), disk);
    assert!(!archived(&env.cfg, &l).unwrap());
}
