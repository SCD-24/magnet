use super::common;

use std::sync::Arc;
use std::time::Duration;

use common::driver_contract::{contract_tests, Rig};
use computer_runtime::driver::{FakeDriver, VmSpec};

const DELAY: Duration = Duration::from_secs(10);

struct FakeRig(Arc<FakeDriver>);

impl Rig for FakeRig {
    type Driver = FakeDriver;

    fn driver(&self) -> Arc<FakeDriver> {
        self.0.clone()
    }

    fn image(&self) -> String {
        common::IMAGE.into()
    }

    fn slow_down(&self) {
        self.0.set_delay(DELAY);
    }

    fn speed_up(&self) {
        self.0.set_delay(Duration::ZERO);
    }

    async fn mid_call(&self, _vm: &VmSpec) -> Option<u32> {
        tokio::time::sleep(DELAY / 2).await;
        None
    }

    async fn assert_gone(&self, pid: Option<u32>) {
        assert_eq!(pid, None, "the fake runs no processes");
        assert_eq!(
            self.0.count("start"),
            0,
            "the abandoned start never finished"
        );
    }
}

contract_tests!(
    #[tokio::test(start_paused = true)]
    FakeRig(Arc::new(FakeDriver::strict()))
);
