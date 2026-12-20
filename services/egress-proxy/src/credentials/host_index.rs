use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::Deserialize;
use tokio::time::Instant;

use super::{default_route, safe_handle, CredError, CredentialStore};
use crate::vm::route_select::Route;

pub const INDEX_TTL: Duration = Duration::from_secs(30);
pub const INDEX_CACHE_MAX: usize = 1024;
const MAX_ROUTE_PREFIXES: usize = 8;

#[derive(Deserialize)]
struct RouteEntry {
    handle: String,
    prefixes: Vec<String>,
    agents: Vec<String>,
    unscoped_default: bool,
    respect_existing_auth: bool,
    #[serde(default)]
    ask_each_time: bool,
}

#[derive(Deserialize)]
pub(crate) struct HostDoc {
    handle: Option<String>,
    routes: Option<Vec<RouteEntry>>,
}

fn canonical_prefix(p: &str) -> bool {
    p.strip_prefix('/')
        .is_some_and(|rest| rest.split('/').all(|seg| !seg.is_empty()))
}

impl RouteEntry {
    fn into_route(self) -> Result<Route, CredError> {
        let valid = safe_handle(&self.handle)
            && self.prefixes.len() <= MAX_ROUTE_PREFIXES
            && self.prefixes.iter().all(|p| canonical_prefix(p));
        if !valid {
            return Err(CredError::Unavailable);
        }
        Ok(Route {
            handle: self.handle,
            prefixes: self.prefixes,
            agents: self.agents,
            unscoped_default: self.unscoped_default,
            respect_existing_auth: self.respect_existing_auth,
            ask_each_time: self.ask_each_time,
        })
    }
}

impl HostDoc {
    pub(crate) fn into_routes(self) -> Result<Vec<Route>, CredError> {
        match (self.routes, self.handle) {
            (Some(routes), _) if !routes.is_empty() => {
                routes.into_iter().map(RouteEntry::into_route).collect()
            }
            (Some(_), None) => Ok(Vec::new()),
            (None, Some(handle)) if safe_handle(&handle) => Ok(vec![default_route(handle)]),
            _ => Err(CredError::Unavailable),
        }
    }
}

#[derive(Clone)]
struct IndexAnswer {
    routes: Vec<Route>,
    read_at: Instant,
}

impl IndexAnswer {
    fn is_fresh(&self) -> bool {
        self.read_at.elapsed() < INDEX_TTL
    }
}

#[derive(Default)]
pub struct HostIndexCache {
    entries: Mutex<HashMap<(String, String), IndexAnswer>>,
}

impl HostIndexCache {
    fn lock(&self) -> MutexGuard<'_, HashMap<(String, String), IndexAnswer>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn store(&self, key: (String, String), routes: Vec<Route>) {
        let mut entries = self.lock();
        if entries.len() >= INDEX_CACHE_MAX {
            entries.retain(|_, answer| answer.is_fresh());
        }
        if entries.len() >= INDEX_CACHE_MAX {
            entries.clear();
        }
        let read_at = Instant::now();
        entries.insert(key, IndexAnswer { routes, read_at });
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.lock().len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub async fn lookup_routes(
        &self,
        creds: &dyn CredentialStore,
        uid: &str,
        host: &str,
    ) -> Result<Vec<Route>, CredError> {
        let key = (uid.to_owned(), host.to_owned());
        let cached = self.lock().get(&key).cloned();
        if let Some(answer) = cached.filter(IndexAnswer::is_fresh) {
            return Ok(answer.routes);
        }
        let routes = creds.host_routes(uid, host).await?;
        self.store(key, routes.clone());
        Ok(routes)
    }
}
