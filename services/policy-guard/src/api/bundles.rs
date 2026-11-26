//! The bundle RPCs, in the shape of `allowlist.rs`. A bundle is a user's named list of exact hosts.
//! It allows nothing by itself: it takes effect through the allowlist rows written for its hosts,
//! which carry the source `bundle:<id>`, so turning it off or removing it takes back those rows and
//! never another bundle's or an entry the user added by hand: each source holds its own row for a
//! host, and the host stays until the last one lets go. None is shipped by default.

use std::collections::BTreeSet;

use guard_proto::guard::v1::{
    AddDestinationBundleRequest, DestinationBundle, EditDestinationBundleRequest,
    ListDestinationBundlesRequest, ListDestinationBundlesResponse, RemoveDestinationBundleRequest,
    RemoveDestinationBundleResponse, SetDestinationBundleAllowedRequest,
};
use serde_json::{json, Value};
use tonic::Status;

use super::allowlist::{begin_change, check_uuid};
use super::approval::authenticate;
use super::check_egress::exact_host;
use super::convert::{new_ulid, store_err};
use super::Deps;
use crate::store::{self, BundleDetail, Tx};

const EVENT_BUNDLE_ADDED: &str = "policy.destination_bundle_added";
const EVENT_BUNDLE_EDITED: &str = "policy.destination_bundle_edited";
const EVENT_BUNDLE_REMOVED: &str = "policy.destination_bundle_removed";
const EVENT_BUNDLE_ALLOWED: &str = "policy.destination_bundle_allowed";
/// The column's own limit.
const MAX_NAME_CHARS: usize = 64;
/// More hosts than a person names; keeps a request and its transaction small.
const MAX_HOSTS: usize = 200;

/// A failed bundle change: not this user's bundle, or a store error (a taken name is one).
enum ChangeError {
    NotFound,
    /// The change would write allowlist rows for all agents and the caller has no fresh step-up.
    StepUpRequired,
    Store(sqlx::Error),
}

impl From<sqlx::Error> for ChangeError {
    fn from(e: sqlx::Error) -> Self {
        Self::Store(e)
    }
}

fn change_status(e: &ChangeError) -> Status {
    match e {
        ChangeError::NotFound => Status::not_found("bundle_not_found"),
        ChangeError::StepUpRequired => Status::failed_precondition("step_up_required"),
        ChangeError::Store(e) if store::is_unique_violation(e) => {
            Status::already_exists("bundle_name_taken")
        }
        ChangeError::Store(e) => store_err(e),
    }
}

fn to_pb(row: BundleDetail) -> DestinationBundle {
    DestinationBundle {
        id: row.id,
        name: row.name,
        hosts: row.hosts,
        allowed: row.allowed,
    }
}

fn checked_name(name: &str) -> Result<&str, Status> {
    let name = name.trim();
    if (1..=MAX_NAME_CHARS).contains(&name.chars().count()) {
        Ok(name)
    } else {
        Err(Status::invalid_argument("bundle_name_invalid"))
    }
}

/// The hosts normalized, sorted and without repeats, or the refusal of any of them.
async fn checked_hosts(d: &Deps, hosts: &[String]) -> Result<Vec<String>, Status> {
    if hosts.is_empty() || hosts.len() > MAX_HOSTS {
        return Err(Status::invalid_argument("bundle_hosts_invalid"));
    }
    let mut out = BTreeSet::new();
    for host in hosts {
        out.insert(exact_host(d, host).await?);
    }
    Ok(out.into_iter().collect())
}

async fn note(tx: &mut Tx, user_id: &str, event: &str, payload: &Value) -> Result<(), sqlx::Error> {
    let ids = (&*new_ulid(), user_id, None);
    store::insert_user_event(tx, ids, event, payload).await
}

/// Writes the bundle's own rows; any other source's row for a host is left alone.
async fn write_rows(
    tx: &mut Tx,
    user_id: &str,
    source: &str,
    hosts: &[String],
) -> Result<(), sqlx::Error> {
    for host in hosts {
        store::insert_allow_in(tx, user_id, None, host, source).await?;
    }
    Ok(())
}

async fn load_in(tx: &mut Tx, id: &str) -> Result<BundleDetail, ChangeError> {
    store::bundle_in(tx, id).await?.ok_or(ChangeError::NotFound)
}

/// Stores a new bundle. It allows nothing until the user turns it on.
pub async fn add_destination_bundle(
    d: &Deps,
    req: AddDestinationBundleRequest,
) -> Result<DestinationBundle, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    let name = checked_name(&req.name)?;
    let hosts = checked_hosts(d, &req.hosts).await?;
    let user_id = actor.user_id.as_str();
    let stored = async {
        let mut tx = begin_change(d, user_id).await?;
        let id = store::insert_bundle_in(&mut tx, user_id, name, &hosts).await?;
        let payload = json!({"bundle_id": id, "name": name, "hosts": hosts, "changed_by": user_id});
        note(&mut tx, user_id, EVENT_BUNDLE_ADDED, &payload).await?;
        let row = load_in(&mut tx, &id).await?;
        tx.commit().await?;
        Ok::<_, ChangeError>(row)
    };
    stored.await.map(to_pb).map_err(|e| change_status(&e))
}

async fn edit_in(
    d: &Deps,
    user_id: &str,
    id: &str,
    name: &str,
    hosts: &[String],
    step_up: bool,
) -> Result<BundleDetail, ChangeError> {
    let mut tx = begin_change(d, user_id).await?;
    let before = load_in(&mut tx, id).await?;
    // An allowed bundle's new hosts go on the all-agent allowlist at once: that needs the step-up
    // turning the bundle on needs. Refuse before any write; the dropped transaction rolls back.
    let adds_hosts = hosts.iter().any(|host| !before.hosts.contains(host));
    if before.allowed && adds_hosts && !step_up {
        return Err(ChangeError::StepUpRequired);
    }
    store::update_bundle_in(&mut tx, id, name, hosts).await?;
    if before.allowed {
        let source = store::bundle_source(id);
        store::delete_source_other_hosts_in(&mut tx, &source, hosts).await?;
        // Only new hosts: a host the user removed from the allowlist stays removed.
        let added: Vec<String> = hosts
            .iter()
            .filter(|host| !before.hosts.contains(host))
            .cloned()
            .collect();
        write_rows(&mut tx, user_id, &source, &added).await?;
    }
    let payload = json!({"bundle_id": id, "name": name, "hosts": hosts, "changed_by": user_id});
    note(&mut tx, user_id, EVENT_BUNDLE_EDITED, &payload).await?;
    let row = load_in(&mut tx, id).await?;
    tx.commit().await?;
    Ok(row)
}

/// Replaces a bundle's name and hosts; an allowed bundle's rows follow in the same transaction, and
/// only hosts new to the bundle gain a row.
pub async fn edit_destination_bundle(
    d: &Deps,
    req: EditDestinationBundleRequest,
) -> Result<DestinationBundle, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    check_uuid(&req.id)?;
    let name = checked_name(&req.name)?;
    let hosts = checked_hosts(d, &req.hosts).await?;
    let edited = edit_in(d, &actor.user_id, &req.id, name, &hosts, actor.step_up).await;
    edited.map(to_pb).map_err(|e| change_status(&e))
}

async fn remove_in(d: &Deps, user_id: &str, id: &str) -> Result<(), ChangeError> {
    let mut tx = begin_change(d, user_id).await?;
    let before = load_in(&mut tx, id).await?;
    let rows = store::delete_source_in(&mut tx, &store::bundle_source(id)).await?;
    store::delete_bundle_in(&mut tx, id).await?;
    let payload = json!({
        "bundle_id": id, "name": before.name, "rows_removed": rows, "changed_by": user_id,
    });
    note(&mut tx, user_id, EVENT_BUNDLE_REMOVED, &payload).await?;
    tx.commit().await?;
    Ok(())
}

/// Removes a bundle and the allowlist rows it wrote.
pub async fn remove_destination_bundle(
    d: &Deps,
    req: RemoveDestinationBundleRequest,
) -> Result<RemoveDestinationBundleResponse, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    check_uuid(&req.id)?;
    let removed = remove_in(d, &actor.user_id, &req.id).await;
    removed.map_err(|e| change_status(&e))?;
    Ok(RemoveDestinationBundleResponse {})
}

async fn set_allowed_in(
    d: &Deps,
    user_id: &str,
    id: &str,
    allowed: bool,
) -> Result<BundleDetail, ChangeError> {
    let mut tx = begin_change(d, user_id).await?;
    let before = load_in(&mut tx, id).await?;
    if before.allowed != allowed {
        let source = store::bundle_source(id);
        if allowed {
            write_rows(&mut tx, user_id, &source, &before.hosts).await?;
        } else {
            store::delete_source_in(&mut tx, &source).await?;
        }
        let payload = json!({"bundle_id": id, "allowed": allowed, "changed_by": user_id});
        note(&mut tx, user_id, EVENT_BUNDLE_ALLOWED, &payload).await?;
    }
    let row = load_in(&mut tx, id).await?;
    tx.commit().await?;
    Ok(row)
}

/// Writes or takes back the allowlist rows for a bundle's hosts. A repeat writes nothing. Writing
/// them (turning the bundle on) needs a step-up; taking them back does not.
pub async fn set_destination_bundle_allowed(
    d: &Deps,
    req: SetDestinationBundleAllowedRequest,
) -> Result<DestinationBundle, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    // Same rule as skip-all, whether or not this repeats a state already on.
    if req.allowed && !actor.step_up {
        return Err(Status::failed_precondition("step_up_required"));
    }
    check_uuid(&req.id)?;
    let set = set_allowed_in(d, &actor.user_id, &req.id, req.allowed).await;
    set.map(to_pb).map_err(|e| change_status(&e))
}

/// Reads the user's bundles, in any gate mode.
pub async fn list_destination_bundles(
    d: &Deps,
    req: ListDestinationBundlesRequest,
) -> Result<ListDestinationBundlesResponse, Status> {
    let actor = authenticate(d, &req.user_oidc_token).await?;
    let rows = d.store.list_destination_bundles(&actor.user_id).await;
    let rows = rows.map_err(|e| store_err(&e))?;
    Ok(ListDestinationBundlesResponse {
        bundles: rows.into_iter().map(to_pb).collect(),
    })
}
