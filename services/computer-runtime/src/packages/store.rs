//! The `PackageStore` seam and its row types.

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::store::StoreError;

/// Event type appended when an offer is opened for a VM.
pub const EVENT_OFFER_OPENED: &str = "computer.package_offer_opened";
/// Event type appended when an offer's packages were reinstalled.
pub const EVENT_REINSTALLED: &str = "computer.packages_reinstalled";
/// Event type appended when an offer's reinstall failed for some packages.
pub const EVENT_REINSTALL_FAILED: &str = "computer.packages_reinstall_failed";

/// A package a user approved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovedPackage {
    /// Debian package name.
    pub package: String,
    /// The agent that asked for the approval.
    pub approved_by_agent: String,
    /// When the package was first approved (unix seconds); a newer local deb restamps it.
    pub approved_at: i64,
    /// Where the package installs from.
    pub source: PackageSource,
    /// The local `.deb`; `Some` exactly when `source` is [`PackageSource::Deb`].
    pub deb: Option<LocalDeb>,
}

/// Where an approved package installs from.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PackageSource {
    /// The VM's apt repositories.
    #[default]
    Apt,
    /// A local `.deb` file in the user's home.
    Deb,
}

impl PackageSource {
    /// The value stored in `computer.approved_package.source`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Apt => "apt",
            Self::Deb => "deb",
        }
    }

    /// Parses a stored value.
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "apt" => Self::Apt,
            "deb" => Self::Deb,
            _ => return None,
        })
    }
}

/// The local `.deb` an approved package installs from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalDeb {
    /// Absolute path under `/home/`.
    pub path: String,
    /// Lowercase hex SHA-256 of the file.
    pub sha256: String,
    /// The package version inside the file.
    pub version: String,
}

/// A local `.deb` to approve.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DebEntry {
    /// Debian package name.
    pub package: String,
    /// The package version inside the file.
    pub version: String,
    /// Absolute path under `/home/`.
    pub path: String,
    /// Lowercase hex SHA-256 of the file.
    pub sha256: String,
}

/// Where an offer stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfferStatus {
    /// Made, not yet answered.
    Pending,
    /// The user said yes and the install is running.
    Installing,
    /// The install finished (see [`Offer::result`]).
    Done,
}

impl OfferStatus {
    /// The value stored in `computer.package_offer.status`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Installing => "installing",
            Self::Done => "done",
        }
    }

    /// Parses a stored value.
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

/// A package that did not install, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailedPackage {
    /// Debian package name.
    pub package: String,
    /// Why the install failed.
    pub reason: String,
}

/// The outcome of an answered offer.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OfferResult {
    /// Packages that installed.
    pub installed: Vec<String>,
    /// Packages that did not.
    pub failed: Vec<FailedPackage>,
}

impl OfferResult {
    /// The stored shape: `{installed: [..], failed: [{package, reason}]}`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        let failed: Vec<Value> = self
            .failed
            .iter()
            .map(|f| json!({ "package": f.package, "reason": f.reason }))
            .collect();
        json!({ "installed": self.installed, "failed": failed })
    }

    /// Reads the stored shape; `None` when it does not match.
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

/// One reinstall offer for one VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Offer {
    /// Offer id (ULID).
    pub id: String,
    /// Owning user.
    pub user_id: String,
    /// The VM the packages are missing from.
    pub vm_id: String,
    /// The missing packages.
    pub packages: Vec<String>,
    /// Where the offer stands.
    pub status: OfferStatus,
    /// When it was made (unix seconds).
    pub created_at: i64,
    /// When the user answered (unix seconds).
    pub answered_at: Option<i64>,
    /// The outcome, once done.
    pub result: Option<OfferResult>,
}

/// Approved-package and reinstall-offer persistence. Every operation is scoped to `user_id`.
#[async_trait]
pub trait PackageStore: Send + Sync {
    /// Records `packages` as approved by `agent_id`; a package already approved keeps its
    /// original `approved_at` and approver (and a local-deb row stays a deb).
    async fn approve(
        &self,
        user_id: &str,
        agent_id: &str,
        packages: &[String],
    ) -> Result<(), StoreError>;

    /// Records `entry` as a local-deb approval by `agent_id`. A row of the same name (apt or
    /// an older deb) becomes this deb, restamped with `agent_id` and now.
    async fn approve_deb(
        &self,
        user_id: &str,
        agent_id: &str,
        entry: &DebEntry,
    ) -> Result<(), StoreError>;

    /// Every package the user approved, oldest first.
    async fn approved(&self, user_id: &str) -> Result<Vec<ApprovedPackage>, StoreError>;

    /// Removes one approval; `false` when it was not there.
    async fn forget(&self, user_id: &str, package: &str) -> Result<bool, StoreError>;

    /// Opens a pending offer for `vm_id`; `None` when one is already pending or installing.
    async fn open_offer(
        &self,
        user_id: &str,
        vm_id: &str,
        packages: &[String],
    ) -> Result<Option<Offer>, StoreError>;

    /// The newest offer for `vm_id`, whatever its status.
    async fn offer_for_vm(&self, user_id: &str, vm_id: &str) -> Result<Option<Offer>, StoreError>;

    /// Moves a pending offer to installing and stamps `answered_at`; `None` when it is not
    /// pending (answered already, or unknown).
    async fn start_offer(&self, user_id: &str, offer_id: &str)
        -> Result<Option<Offer>, StoreError>;

    /// Moves an installing offer to done with `result`; `false` when it was not installing.
    async fn finish_offer(
        &self,
        user_id: &str,
        offer_id: &str,
        result: &OfferResult,
    ) -> Result<bool, StoreError>;

    /// Whether the user's approved packages are reinstalled on a reset VM without asking;
    /// `true` when the user never set it.
    async fn auto_reinstall(&self, user_id: &str) -> Result<bool, StoreError>;

    /// Stores the user's `auto_reinstall` switch.
    async fn set_auto_reinstall(&self, user_id: &str, on: bool) -> Result<(), StoreError>;

    /// Appends one system event of `event_type` about `vm_id`.
    async fn append_event(
        &self,
        user_id: &str,
        vm_id: &str,
        event_type: &str,
        payload: &Value,
    ) -> Result<(), StoreError>;
}
