use std::time::{Duration, Instant};

use async_trait::async_trait;

use super::listing::ListedObject;
use super::sweep::{ensure_unversioned, key_belongs_to};
use super::{ObjectStore, SharedError};
use crate::clock::Clock;

pub const BACKFILL_MIN_AGE_SECS: i64 = 24 * 60 * 60;

const INSERT_BATCH: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyShape {
    Web,
    FilesTool,
    VmSync,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyDisposition {
    Candidate { user: String, shape: KeyShape },
    StepCheckpoint,
    Unknown,
}

fn is_ulid(s: &str) -> bool {
    s.len() == 26
        && s.bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'A'..=b'H' | b'J' | b'K' | b'M' | b'N' | b'P'..=b'T' | b'V'..=b'Z'))
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[must_use]
pub fn classify_key(key: &str) -> KeyDisposition {
    if key.starts_with("step-checkpoints/") {
        return KeyDisposition::StepCheckpoint;
    }
    let parts: Vec<&str> = key.split('/').collect();
    let (user, shape) = match parts.as_slice() {
        [user, name] if is_ulid(user) && is_ulid(name) => (*user, KeyShape::Web),
        ["shared", user, name] if is_ulid(user) && is_ulid(name) => (*user, KeyShape::FilesTool),
        ["shared", user, agent, sha] if is_ulid(user) && is_ulid(agent) && is_sha256_hex(sha) => {
            (*user, KeyShape::VmSync)
        }
        _ => return KeyDisposition::Unknown,
    };
    if !key_belongs_to(user, key) {
        return KeyDisposition::Unknown;
    }
    KeyDisposition::Candidate {
        user: user.to_string(),
        shape,
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct OrphanCounts {
    pub seen: u64,
    pub too_young: u64,
    pub referenced: u64,
    pub already_released: u64,
    pub candidates: u64,
    pub candidate_bytes: u64,
    pub inserted: u64,
}

impl OrphanCounts {
    fn add(&mut self, o: Self) {
        self.seen += o.seen;
        self.too_young += o.too_young;
        self.referenced += o.referenced;
        self.already_released += o.already_released;
        self.candidates += o.candidates;
        self.candidate_bytes += o.candidate_bytes;
        self.inserted += o.inserted;
    }
}

#[async_trait]
pub trait OrphanStore: Send + Sync {
    async fn record_orphans(
        &self,
        user_id: &str,
        objects: &[ListedObject],
        min_age_secs: i64,
        dry_run: bool,
    ) -> Result<OrphanCounts, SharedError>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackfillLimits {
    pub dry_run: bool,
    pub page_size: usize,
    pub max_keys: u64,
    pub deadline: Duration,
}

impl Default for BackfillLimits {
    fn default() -> Self {
        Self {
            dry_run: true,
            page_size: 1000,
            max_keys: 100_000,
            deadline: Duration::from_secs(120),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct ListCursor(String);

impl ListCursor {
    #[must_use]
    pub fn new(last_key: String) -> Self {
        Self(last_key)
    }

    #[must_use]
    pub fn as_key(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for ListCursor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ListCursor(..)")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackfillStop {
    Complete,
    KeyLimit,
    Deadline,
    ListingFailed,
    StoreFailed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackfillReport {
    pub dry_run: bool,
    pub stop: BackfillStop,
    pub cursor: Option<ListCursor>,
    pub pages: u64,
    pub listed: u64,
    pub step_checkpoints: u64,
    pub unknown_shape: u64,
    pub shapes: [u64; 3],
    pub users: u64,
    pub counts: OrphanCounts,
}

impl BackfillReport {
    fn new(dry_run: bool, cursor: Option<ListCursor>) -> Self {
        Self {
            dry_run,
            stop: BackfillStop::Complete,
            cursor,
            pages: 0,
            listed: 0,
            step_checkpoints: 0,
            unknown_shape: 0,
            shapes: [0; 3],
            users: 0,
            counts: OrphanCounts::default(),
        }
    }
}

struct Sorted {
    by_user: Vec<(String, Vec<ListedObject>)>,
    shapes: [u64; 3],
    step_checkpoints: u64,
    unknown: u64,
}

fn sort_page(objects: &[ListedObject]) -> Sorted {
    let mut sorted = Sorted {
        by_user: Vec::new(),
        shapes: [0; 3],
        step_checkpoints: 0,
        unknown: 0,
    };
    for object in objects {
        match classify_key(&object.key) {
            KeyDisposition::StepCheckpoint => sorted.step_checkpoints += 1,
            KeyDisposition::Unknown => sorted.unknown += 1,
            KeyDisposition::Candidate { user, shape } => {
                sorted.shapes[shape as usize] += 1;
                match sorted.by_user.iter_mut().find(|(u, _)| *u == user) {
                    Some((_, list)) => list.push(object.clone()),
                    None => sorted.by_user.push((user, vec![object.clone()])),
                }
            }
        }
    }
    sorted
}

pub async fn backfill_orphans(
    store: &dyn OrphanStore,
    objects: &dyn ObjectStore,
    clock: &dyn Clock,
    limits: BackfillLimits,
    resume: Option<ListCursor>,
) -> Result<BackfillReport, SharedError> {
    ensure_unversioned(objects, clock.now_secs()).await?;
    let started = Instant::now();
    let page_size = limits.page_size.clamp(1, 1000);
    let mut report = BackfillReport::new(limits.dry_run, resume);
    loop {
        if report.listed >= limits.max_keys {
            report.stop = BackfillStop::KeyLimit;
            break;
        }
        if started.elapsed() >= limits.deadline {
            report.stop = BackfillStop::Deadline;
            break;
        }
        let after = report.cursor.as_ref().map(ListCursor::as_key);
        let page = match objects
            .list_objects(after, page_size, clock.now_secs())
            .await
        {
            Ok(page) => page,
            Err(e) => {
                tracing::warn!(error = %e, "orphan backfill stopped: listing failed");
                report.stop = BackfillStop::ListingFailed;
                break;
            }
        };
        let sorted = sort_page(&page.objects);
        let mut page_counts = OrphanCounts::default();
        for (user, list) in &sorted.by_user {
            for batch in list.chunks(INSERT_BATCH) {
                match store
                    .record_orphans(user, batch, BACKFILL_MIN_AGE_SECS, limits.dry_run)
                    .await
                {
                    Ok(done) => page_counts.add(done),
                    Err(e) => {
                        tracing::warn!(user_id = %user, error = %e, "orphan backfill stopped: batch failed");
                        report.counts.add(page_counts);
                        report.stop = BackfillStop::StoreFailed;
                        return Ok(finish(report));
                    }
                }
            }
        }
        report.pages += 1;
        report.listed += page.objects.len() as u64;
        report.step_checkpoints += sorted.step_checkpoints;
        report.unknown_shape += sorted.unknown;
        for (total, n) in report.shapes.iter_mut().zip(sorted.shapes) {
            *total += n;
        }
        report.users += sorted.by_user.len() as u64;
        report.counts.add(page_counts);
        if let Some(last) = page.objects.last() {
            report.cursor = Some(ListCursor::new(last.key.clone()));
        }
        if !page.truncated {
            break;
        }
    }
    Ok(finish(report))
}

fn finish(report: BackfillReport) -> BackfillReport {
    let c = report.counts;
    tracing::info!(
        dry_run = report.dry_run,
        stop = ?report.stop,
        pages = report.pages,
        listed = report.listed,
        step_checkpoints = report.step_checkpoints,
        unknown_shape = report.unknown_shape,
        web = report.shapes[0],
        files_tool = report.shapes[1],
        vm_sync = report.shapes[2],
        users = report.users,
        too_young = c.too_young,
        referenced = c.referenced,
        already_released = c.already_released,
        candidates = c.candidates,
        candidate_bytes = c.candidate_bytes,
        inserted = c.inserted,
        "shared object orphan backfill finished"
    );
    report
}

#[cfg(test)]
mod tests;
