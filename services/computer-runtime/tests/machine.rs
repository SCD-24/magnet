//! The VM lifecycle state machine: every edge of `machine::next` and the storage mappings.
use computer_runtime::machine::{next, RestorePath, Transition, VmKind, VmState};
use tonic::Status;
use VmState::{Archived, Failed, Hibernated, Paused, Running, Starting};

const ALL: [VmState; 6] = [Starting, Running, Paused, Hibernated, Archived, Failed];
const TRANSITIONS: [Transition; 9] = [
    Transition::Create,
    Transition::Started,
    Transition::Pause,
    Transition::Hibernate,
    Transition::Wake,
    Transition::Fail,
    Transition::Reset,
    Transition::Archive,
    Transition::Retire,
];

#[test]
fn none_to_starting() {
    assert_eq!(next(None, Transition::Create), Ok(Starting));
}

#[test]
fn starting_to_running() {
    assert_eq!(next(Some(Starting), Transition::Started), Ok(Running));
}

#[test]
fn running_to_paused_on_idle() {
    assert_eq!(next(Some(Running), Transition::Pause), Ok(Paused));
}

#[test]
fn paused_to_hibernated_on_idle() {
    assert_eq!(next(Some(Paused), Transition::Hibernate), Ok(Hibernated));
}

#[test]
fn paused_hibernated_and_archived_wake_to_running() {
    assert_eq!(next(Some(Paused), Transition::Wake), Ok(Running));
    assert_eq!(next(Some(Hibernated), Transition::Wake), Ok(Running));
    assert_eq!(next(Some(Archived), Transition::Wake), Ok(Running));
}

#[test]
fn every_live_state_can_fail() {
    for s in [Starting, Running, Paused, Hibernated] {
        assert_eq!(next(Some(s), Transition::Fail), Ok(Failed), "{s}");
    }
}

#[test]
fn every_existing_state_resets_to_starting() {
    for s in ALL {
        assert_eq!(next(Some(s), Transition::Reset), Ok(Starting), "{s}");
    }
}

#[test]
fn hibernated_to_archived_when_long_idle() {
    assert_eq!(next(Some(Hibernated), Transition::Archive), Ok(Archived));
}

#[test]
fn failed_is_retired_to_archived() {
    assert_eq!(next(Some(Failed), Transition::Retire), Ok(Archived));
    assert_eq!(Transition::Retire.as_str(), "retire");
}

#[test]
fn every_other_edge_is_illegal() {
    let legal = [
        (None, Transition::Create),
        (Some(Starting), Transition::Started),
        (Some(Running), Transition::Pause),
        (Some(Paused), Transition::Hibernate),
        (Some(Paused), Transition::Wake),
        (Some(Hibernated), Transition::Wake),
        (Some(Archived), Transition::Wake),
        (Some(Starting), Transition::Fail),
        (Some(Running), Transition::Fail),
        (Some(Paused), Transition::Fail),
        (Some(Hibernated), Transition::Fail),
        (Some(Hibernated), Transition::Archive),
        (Some(Failed), Transition::Retire),
    ];
    let froms = std::iter::once(None).chain(ALL.map(Some));
    for from in froms {
        for t in TRANSITIONS {
            let ok = legal.contains(&(from, t)) || (t == Transition::Reset && from.is_some());
            assert_eq!(next(from, t).is_ok(), ok, "{from:?} {t:?}");
        }
    }
}

#[test]
fn illegal_transitions_map_to_failed_precondition() {
    let err = next(Some(Archived), Transition::Pause).unwrap_err();
    let status = Status::from(err);
    assert_eq!(status.code(), tonic::Code::FailedPrecondition);
    assert!(status.message().contains("pause"));
    assert!(status.message().contains("archived"));
}

#[test]
fn state_and_kind_round_trip_through_storage_strings() {
    for s in ALL {
        assert_eq!(VmState::parse(s.as_str()), Some(s));
    }
    assert_eq!(VmState::parse("nope"), None);
    for k in [VmKind::Shared, VmKind::Isolated] {
        assert_eq!(VmKind::parse(k.as_str()), Some(k));
        assert_eq!(VmKind::from_proto(k.to_proto() as i32), Some(k));
    }
    assert_eq!(VmKind::from_proto(0), None);
    assert_eq!(VmKind::from_proto(99), None);
}

#[test]
fn restore_path_follows_state() {
    assert_eq!(RestorePath::of(Some(Running)), RestorePath::None);
    assert_eq!(RestorePath::of(Some(Paused)), RestorePath::Resume);
    assert_eq!(RestorePath::of(Some(Hibernated)), RestorePath::Restore);
    for s in [Starting, Archived, Failed] {
        assert_eq!(RestorePath::of(Some(s)), RestorePath::Cold);
    }
    assert_eq!(RestorePath::of(None), RestorePath::Cold);
}
