use async_trait::async_trait;
use serde_json::{json, Value};

use crate::store::StoreError;

pub const EVENT_OFFER_OPENED: &str = "computer.package_offer_opened";
pub const EVENT_REINSTALLED: &str = "computer.packages_reinstalled";
pub const EVENT_REINSTALL_FAILED: &str = "computer.packages_reinstall_failed";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovedPackage {
    pub package: String,
    pub approved_by_agent: String,
    pub approved_at: i64,
    pub source: PackageSource,
    pub deb: Option<LocalDeb>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PackageSource {
    #[default]
    Apt,
    Deb,
}

impl PackageSource {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Apt => "apt",
            Self::Deb => "deb",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "apt" => Self::Apt,
            "deb" => Self::Deb,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalDeb {
    pub path: String,
    pub sha256: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DebEntry {
    pub package: String,
    pub version: String,
    pub path: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfferStatus {
    Pending,
    Installing,
    Done,
}

impl OfferStatus {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Installing => "installing",
            Self::Done => "done",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "pending" => Self::Pending,
            "installing" => Self::Installing,
            "done" => Self::Done,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailedPackage {
    pub package: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OfferResult {
    pub installed: Vec<String>,
    pub failed: Vec<FailedPackage>,
}

impl OfferResult {
    #[must_use]
    pub fn to_json(&self) -> Value {
        let failed: Vec<Value> = self
            .failed
            .iter()
            .map(|f| json!({ "package": f.package, "reason": f.reason }))
            .collect();
        json!({ "installed": self.installed, "failed": failed })
    }

    #[must_use]
    pub fn from_json(v: &Value) -> Option<Self> {
        let strings = |a: &Value| -> Option<Vec<String>> {
            a.as_array()?
                .iter()
                .map(|s| s.as_str().map(str::to_owned))
                .collect()
        };
        let failed = v["failed"]
            .as_array()?
            .iter()
            .map(|f| {
                Some(FailedPackage {
                    package: f["package"].as_str()?.to_owned(),
                    reason: f["reason"].as_str()?.to_owned(),
                })
            })
            .collect::<Option<Vec<_>>>()?;
        Some(Self {
            installed: strings(&v["installed"])?,
            failed,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Offer {
    pub id: String,
    pub user_id: String,
    pub vm_id: String,
    pub packages: Vec<String>,
    pub status: OfferStatus,
    pub created_at: i64,
    pub answered_at: Option<i64>,
    pub result: Option<OfferResult>,
}

#[async_trait]
pub trait PackageStore: Send + Sync {
    async fn approve(
        &self,
        user_id: &str,
        agent_id: &str,
        packages: &[String],
    ) -> Result<(), StoreError>;

    async fn approve_deb(
        &self,
        user_id: &str,
        agent_id: &str,
        entry: &DebEntry,
    ) -> Result<(), StoreError>;

    async fn approved(&self, user_id: &str) -> Result<Vec<ApprovedPackage>, StoreError>;

    async fn forget(&self, user_id: &str, package: &str) -> Result<bool, StoreError>;

    async fn open_offer(
        &self,
        user_id: &str,
        vm_id: &str,
        packages: &[String],
    ) -> Result<Option<Offer>, StoreError>;

    async fn offer_for_vm(&self, user_id: &str, vm_id: &str) -> Result<Option<Offer>, StoreError>;

    async fn start_offer(&self, user_id: &str, offer_id: &str)
        -> Result<Option<Offer>, StoreError>;

    async fn finish_offer(
        &self,
        user_id: &str,
        offer_id: &str,
        result: &OfferResult,
    ) -> Result<bool, StoreError>;

    async fn auto_reinstall(&self, user_id: &str) -> Result<bool, StoreError>;

    async fn set_auto_reinstall(&self, user_id: &str, on: bool) -> Result<(), StoreError>;

    async fn append_event(
        &self,
        user_id: &str,
        vm_id: &str,
        event_type: &str,
        payload: &Value,
    ) -> Result<(), StoreError>;
}
