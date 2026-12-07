//! The agents' write scope: the pure path rule, the membership check and the VM sync RPCs.

use tonic::{Code, Status};

use super::*;
use crate::files::MemRooms;

/// Another agent of the same user.
const OTHER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB0";
/// A room `AGENT` is made a member of.
const ROOM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB2";
/// A room `AGENT` is not a member of.
const STRANGE_ROOM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB3";

#[async_trait]
impl RoomMembership for Mem {
    async fn agent_in_room(
        &self,
        user_id: &str,
        agent_id: &str,
        room_id: &str,
    ) -> Result<bool, SharedError> {
        self.2.agent_in_room(user_id, agent_id, room_id).await
    }
}

/// The fixture's service again, with sync writes held to `scope`.
fn scoped(f: &Fixture, scope: SyncWriteScope) -> SharedFiles {
    let objects = Arc::new(Objects(Some(1))) as Arc<dyn ObjectStore>;
    let clock = Arc::new(FakeClock::new(1_000));
    SharedFiles::new(f.vms.clone(), f.store.clone(), Some(objects), clock, 100)
        .with_write_scope(scope)
}

#[test]
fn the_scope_defaults_to_enforce() {
    assert_eq!(SyncWriteScope::default(), SyncWriteScope::Enforce);
}

#[test]
fn write_targets_are_the_own_folder_and_room_folders_only() {
    let own = format!("agents/{AGENT}/");
    for p in [format!("{own}a"), format!("{own}misplaced/notes.md")] {
        assert_eq!(write_target(AGENT, &p), WriteTarget::Own, "{p}");
    }
    for p in [format!("rooms/{ROOM}/a"), format!("rooms/{ROOM}/d/a")] {
        assert_eq!(write_target(AGENT, &p), WriteTarget::Room(ROOM), "{p}");
    }
    let outside = [
        "a".to_string(),
        "notes/a.md".into(),
        "agents".into(),
        "agents/a".into(),
        format!("agents/{AGENT}"),
        format!("agents/{AGENT}x/a"),
        format!("agents/{OTHER}/a"),
        "rooms".into(),
        format!("rooms/{ROOM}"),
        format!("roomsx/{ROOM}/a"),
        format!("uploads/{USER}/a"),
        format!("users/{USER}/a"),
    ];
    for p in outside {
        assert_eq!(write_target(AGENT, &p), WriteTarget::Outside, "{p}");
    }
}

#[tokio::test]
async fn a_room_folder_needs_a_current_membership_of_a_live_room_and_fails_closed() {
    let rooms = MemRooms::default();
    let path = format!("rooms/{ROOM}/a");
    let check = || check_write(&rooms, USER, AGENT, &path);
    let refused = Err(SharedError::OutsideAgentFolder);
    assert_eq!(check().await, refused, "not a member");
    rooms.join("01ARZ3NDEKTSV4RRFFQ69G5FAZ", AGENT, ROOM);
    assert_eq!(check().await, refused, "a membership under another user");
    rooms.join(USER, AGENT, ROOM);
    assert_eq!(check().await, Ok(()));
    rooms.fail(true);
    assert!(matches!(check().await, Err(SharedError::Backend(_))));
    rooms.fail(false);
    rooms.leave(USER, AGENT, ROOM);
    assert_eq!(check().await, refused, "membership revoked");
    rooms.join(USER, AGENT, ROOM);
    rooms.archive(USER, ROOM);
    assert_eq!(check().await, refused, "archived room");
}

#[test]
fn a_scope_refusal_is_the_status_the_vm_daemon_moves_aside() {
    let status = Status::from(SharedError::OutsideAgentFolder);
    assert_eq!(status.code(), Code::PermissionDenied);
    assert_eq!(status.message(), "path_outside_agent_folder");
}

#[tokio::test]
async fn enforce_takes_the_own_folder_and_member_rooms_for_every_sync_write() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    f.store.2.join(USER, AGENT, ROOM);
    let (svc, c) = (scoped(&f, SyncWriteScope::Enforce), &f.caller);
    let (own, room) = (format!("agents/{AGENT}/"), format!("rooms/{ROOM}/"));
    for dir in [&own, &room] {
        let (a, b) = (format!("{dir}a"), format!("{dir}b"));
        svc.put(c, &a, SHA, 1, "", None).await.unwrap();
        svc.commit(c, &a, SHA, 1, "", None).await.unwrap();
        svc.rename(c, &a, &b, None).await.unwrap();
        svc.delete(c, &b, None).await.unwrap();
    }
    // A move across the two allowed folders, both ways.
    let (in_own, in_room) = (format!("{own}x"), format!("{room}x"));
    svc.commit(c, &in_own, SHA, 1, "", None).await.unwrap();
    svc.rename(c, &in_own, &in_room, None).await.unwrap();
    svc.rename(c, &in_room, &in_own, None).await.unwrap();
}

#[tokio::test]
async fn enforce_refuses_every_sync_write_outside_the_scope() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    f.store.2.join(USER, AGENT, ROOM);
    let (svc, c) = (scoped(&f, SyncWriteScope::Enforce), &f.caller);
    let keep = format!("agents/{AGENT}/keep");
    svc.commit(c, &keep, SHA, 1, "", None).await.unwrap();
    let refused = Err(SharedError::OutsideAgentFolder);
    let (other, strange) = (
        format!("agents/{OTHER}/a"),
        format!("rooms/{STRANGE_ROOM}/a"),
    );
    let own_bare = format!("agents/{AGENT}");
    let room_bare = format!("rooms/{ROOM}");
    for bad in [
        "a",
        "d/a",
        "agents",
        "rooms",
        "uploads/a",
        &other,
        &strange,
        &own_bare,
        &room_bare,
    ] {
        let put = svc.put(c, bad, SHA, 1, "", None).await;
        assert_eq!(put.map(drop), refused, "{bad}");
        let commit = svc.commit(c, bad, SHA, 1, "", None).await;
        assert_eq!(commit.map(drop), refused, "{bad}");
        let to = svc.rename(c, &keep, bad, None).await;
        assert_eq!(to.map(drop), refused, "move to {bad}");
        let from = svc.rename(c, bad, &keep, None).await;
        assert_eq!(from.map(drop), refused, "move from {bad}");
        assert_eq!(svc.delete(c, bad, None).await.map(drop), refused, "{bad}");
    }
    assert!(f.store.live(&keep).is_some());
}

#[tokio::test]
async fn enforce_follows_the_live_membership_and_fails_closed() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    let (svc, c) = (scoped(&f, SyncWriteScope::Enforce), &f.caller);
    let path = format!("rooms/{ROOM}/a");
    f.store.2.join(USER, AGENT, ROOM);
    svc.commit(c, &path, SHA, 1, "", None).await.unwrap();
    f.store.2.fail(true);
    let failed = svc.commit(c, &path, SHA, 1, "", None).await;
    assert!(matches!(failed, Err(SharedError::Backend(_))), "{failed:?}");
    f.store.2.fail(false);
    f.store.2.leave(USER, AGENT, ROOM);
    let refused = Err(SharedError::OutsideAgentFolder);
    assert_eq!(
        svc.commit(c, &path, SHA, 1, "", None).await.map(drop),
        refused
    );
    assert_eq!(svc.delete(c, &path, None).await.map(drop), refused);
    f.store.2.join(USER, AGENT, ROOM);
    f.store.2.archive(USER, ROOM);
    assert_eq!(svc.delete(c, &path, None).await.map(drop), refused);
}

#[tokio::test]
async fn off_lets_sync_writes_reach_any_path_as_before() {
    let f = fixture(VmKind::Shared, Some(1), 100).await;
    let c = &f.caller;
    let svc = scoped(&f, SyncWriteScope::Off);
    let (other, strange) = (
        format!("agents/{OTHER}/a"),
        format!("rooms/{STRANGE_ROOM}/a"),
    );
    for bad in ["a", "agents", &other, &strange] {
        svc.put(c, bad, SHA, 1, "", None).await.unwrap();
        svc.commit(c, bad, SHA, 1, "", None).await.unwrap();
        svc.rename(c, bad, "moved", None).await.unwrap();
        svc.rename(c, "moved", bad, None).await.unwrap();
        svc.delete(c, bad, None).await.unwrap();
    }
}
