//! The orphan backfill of the shared-files bucket (#1430, R6): it lists the bucket and records a
//! release row for every object that no `computer.shared_file` row references, so the retention
//! sweep (`sweep.rs`) removes what the writers never released (objects kept before 0305).
//!
//! **The backfill never deletes.** It only inserts `computer.shared_object_release` rows, with
//! `ON CONFLICT DO NOTHING`: a row that exists (its `delete_after`, its `delete_attempted_at`
//! mark) is never touched. The sweep stays the only code that calls DELETE, and it re-checks
//! `computer.shared_file` under `lock_user` for every key, so a wrong candidate costs one row, not
//! a file.
//!
//! Rules (the infosec design for the shared-object backfill, R1 to R8):
//! - only three key shapes are candidates, each with a valid ULID user ([`classify_key`]); the
//!   `step-checkpoints/` prefix is skipped (R7); every other key is counted as unknown and left
//!   alone; the user a key names must own it ([`key_belongs_to`]);
//! - an object younger than [`BACKFILL_MIN_AGE_SECS`] is skipped, judged by the database clock when
//!   the row is written: a presigned upload not yet committed, or a content-addressed re-upload,
//!   is not an orphan. The row then gets the normal 7-day `delete_after`;
//! - every run first passes the bucket-versioning guard of the sweep (R8);
//! - listing happens outside any transaction; rows go in small batches, one transaction per user;
//! - a listing or store error stops the run: nothing from the failing page is recorded and the
//!   returned cursor resumes at that page;
//! - **dry run is the default** ([`BackfillLimits::default`]): the same counts, no insert;
//! - no log line, and no `Debug` output, carries a key, a path, a URL or the cursor (R9).

use std::time::{Duration, Instant};

use async_trait::async_trait;

use super::listing::ListedObject;
use super::sweep::{ensure_unversioned, key_belongs_to};
use super::{ObjectStore, SharedError};
use crate::clock::Clock;

/// An object must be this old (24 hours, the store's `LastModified` against the database clock)
/// before the backfill records it. A day of margin on top of the 300 s presigned upload window and
/// of any clock skew between the store and the database: do not shorten it.
pub const BACKFILL_MIN_AGE_SECS: i64 = 24 * 60 * 60;

/// Most rows one transaction inserts.
const INSERT_BATCH: usize = 500;

/// Which writer produced a key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyShape {
    /// `<user>/<ulid>`: a web upload (platform-api).
    Web,
    /// `shared/<user>/<ulid>`: the `files` tool.
    FilesTool,
    /// `shared/<user>/<agent>/<64 hex>`: VM sync, content addressed.
    VmSync,
}

/// What the backfill does with a listed key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyDisposition {
    /// A key of one of the three shapes, owned by `user`.
    Candidate {
        /// The user the key names (a valid ULID).
        user: String,
        /// The writer's shape.
        shape: KeyShape,
    },
    /// Under `step-checkpoints/`: no user, handled by a bucket lifecycle rule (R7).
    StepCheckpoint,
    /// Any other key: counted, never touched.
    Unknown,
}

/// Whether `s` is a 26-character ULID (Crockford base32, upper case), as `public.ulid` requires.
fn is_ulid(s: &str) -> bool {
    s.len() == 26
        && s.bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'A'..=b'H' | b'J' | b'K' | b'M' | b'N' | b'P'..=b'T' | b'V'..=b'Z'))
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Sorts a listed key into [`KeyDisposition`]. Anything that is not exactly one of the three
/// shapes with ULIDs where the shape has them (an empty, `.` or `..` segment, an upper-case hash,
/// a longer or shorter path, a user that is not a ULID) is [`KeyDisposition::Unknown`].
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

/// What one batch of one user's keys came to. All counts are of keys; none carries a key.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct OrphanCounts {
    /// Keys in the batch.
    pub seen: u64,
    /// Younger than the age floor at the database clock: skipped.
    pub too_young: u64,
    /// Referenced by a `shared_file` row of the user: skipped.
    pub referenced: u64,
    /// Not referenced, but a release row exists already: left as it is.
    pub already_released: u64,
    /// Old, unreferenced, with no release row: the candidates.
    pub candidates: u64,
    /// Bytes of the candidates, as listed.
    pub candidate_bytes: u64,
    /// Release rows inserted (always 0 in a dry run; can be below `candidates` when a writer
    /// released the key in between).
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

/// Persistence seam of the backfill, implemented by `PgStore`.
#[async_trait]
pub trait OrphanStore: Send + Sync {
    /// For one user and at most [`INSERT_BATCH`] listed objects, in one transaction scoped to
    /// `user_id`:
    /// 1. refuse any key outside the user's own prefix ([`key_belongs_to`]) with
    ///    [`SharedError::Invalid`], before anything is read or written;
    /// 2. leave out objects whose `last_modified` is newer than `min_age_secs` before the database
    ///    clock at this moment;
    /// 3. leave out keys a `shared_file` row of the user references;
    /// 4. unless `dry_run`, insert a release row (the column defaults: `released_at` and
    ///    `delete_after` from the database clock, no mark) for every key left that has none,
    ///    `ON CONFLICT DO NOTHING`: an existing row is never changed.
    ///
    /// It takes no `lock_user`: a row committed after step 3 is caught by the sweep's re-check.
    async fn record_orphans(
        &self,
        user_id: &str,
        objects: &[ListedObject],
        min_age_secs: i64,
        dry_run: bool,
    ) -> Result<OrphanCounts, SharedError>;
}

/// How much one run may do, and whether it writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackfillLimits {
    /// Count only: nothing is inserted. **On by default**, so a first run is a report.
    pub dry_run: bool,
    /// Keys asked for per listing page (at most 1000).
    pub page_size: usize,
    /// Most keys listed per run; the run ends after the page that reaches it.
    pub max_keys: u64,
    /// Total time budget: no new page is started after it.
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

/// Where a run left off: the last key of the last page that was fully handled. It is a key, so it
/// is never logged and its `Debug` output is blank.
#[derive(Clone, PartialEq, Eq)]
pub struct ListCursor(String);

impl ListCursor {
    /// The cursor of an earlier run, to hand to [`backfill_orphans`].
    #[must_use]
    pub fn new(last_key: String) -> Self {
        Self(last_key)
    }

    /// The key to persist between runs.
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

/// Why a run ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackfillStop {
    /// The whole bucket was listed.
    Complete,
    /// `max_keys` was reached; resume from the cursor.
    KeyLimit,
    /// The deadline passed; resume from the cursor.
    Deadline,
    /// The listing failed or was not understood; the page was not recorded; resume from the cursor.
    ListingFailed,
    /// The database refused a batch; the page may be partly recorded (rows are idempotent);
    /// resume from the cursor.
    StoreFailed,
}

/// Counts of one run (no keys, no paths).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackfillReport {
    /// Whether nothing was written.
    pub dry_run: bool,
    /// Why the run ended.
    pub stop: BackfillStop,
    /// Where to resume; `None` when no page was completed.
    pub cursor: Option<ListCursor>,
    /// Pages fully handled.
    pub pages: u64,
    /// Keys listed.
    pub listed: u64,
    /// Keys under `step-checkpoints/`, skipped.
    pub step_checkpoints: u64,
    /// Keys of no accepted shape, left alone.
    pub unknown_shape: u64,
    /// Candidate keys by shape: web, files tool, VM sync.
    pub shapes: [u64; 3],
    /// Distinct users with candidate keys, counted per page (a user can span pages).
    pub users: u64,
    /// What the store did with the candidate keys.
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

/// One page's candidates grouped by user, with the page's other counts.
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

/// Lists the bucket and records a release row for each orphan, as described in the module
/// documentation. Returns `Err` only when the run must not start: the bucket-versioning guard
/// ([`ensure_unversioned`], R8) refused. Every other failure ends the run with a [`BackfillStop`]
/// and a cursor.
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
                        // Rows already committed for this page stay: they are idempotent, and
                        // the cursor still points before the page.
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

/// Logs the counts of a run, never a key or the cursor.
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
