use super::VmOp;

#[test]
fn every_op_round_trips_through_its_stored_value() {
    for op in [
        VmOp::Start,
        VmOp::Reset,
        VmOp::Wake,
        VmOp::Pause,
        VmOp::Hibernate,
        VmOp::Archive,
        VmOp::Delete,
    ] {
        assert_eq!(VmOp::parse(op.as_str()), Some(op));
    }
    assert_eq!(VmOp::Archive.as_str(), "archive");
    assert_eq!(VmOp::Delete.as_str(), "delete");
    assert_eq!(VmOp::parse("bogus"), None);
}
