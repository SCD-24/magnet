use std::collections::HashSet;
use std::error::Error;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use futures_util::{StreamExt, TryStreamExt};
use http::header::{HeaderMap, HeaderName, HeaderValue};
use http::request::Parts;
use http::{Method, Response, StatusCode};
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use tokio::time::{timeout_at, Instant};

use crate::addr::{check_destination, is_private_destination, Route};
use crate::credentials::CredentialRecord;
use crate::decision::ReasonCode;
use crate::token::TOKEN_HEADER;
use injection::leaks;
pub(crate) use injection::{inject_record, record_headers, secret_values};
use scrub::{scrub_stream, BodyScrubber, Matcher, MatcherUnavailable};

mod encoded;
mod injection;
mod scrub;
#[cfg(test)]
mod scrub_tests;

pub const FINAL_URL_HEADER: &str = "x-magnet-final-url";

pub struct Egress {
    pub public: reqwest::Client,
    pub private: reqwest::Client,
    pub private_allowlist: HashSet<String>,
    pub max_response_bytes: Option<u64>,
    pub total_timeout: Duration,
    pub body_idle: Option<Duration>,
}

#[derive(Debug)]
struct BodyTimeout;

impl fmt::Display for BodyTimeout {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("upstream body exceeded the total deadline")
    }
}

impl Error for BodyTimeout {}

#[derive(Debug)]
struct ResponseTooLarge;

impl fmt::Display for ResponseTooLarge {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("upstream response exceeded the size cap")
    }
}

impl Error for ResponseTooLarge {}

#[derive(Debug)]
struct BudgetSpent;

impl fmt::Display for BudgetSpent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("byte budget spent while relaying the body")
    }
}

impl Error for BudgetSpent {}

pub type BodyMeter = Box<dyn FnMut(u64) -> bool + Send>;

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;
pub type ProxyBody = UnsyncBoxBody<Bytes, BoxError>;

pub(crate) const HOP_BY_HOP: [&str; 8] = [
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authenticate",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];
pub(crate) const STRIPPED: [&str; 5] = [
    "authorization",
    "proxy-authorization",
    TOKEN_HEADER,
    "host",
    "content-length",
];

#[must_use]
pub fn json_reason(status: StatusCode, reason: &'static str) -> Response<ProxyBody> {
    let body = serde_json::json!({ "reason": reason }).to_string();
    let mut resp = Response::new(full(Bytes::from(body)));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    resp.extensions_mut().insert(ReasonCode(reason));
    resp
}

fn full(bytes: Bytes) -> ProxyBody {
    Full::new(bytes)
        .map_err(|never| match never {})
        .boxed_unsync()
}

pub(crate) fn connection_nominated(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all(http::header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect()
}

pub(crate) fn strip_request_headers(headers: &mut HeaderMap, strip_cookie: bool) {
    let nominated = connection_nominated(headers);
    for name in HOP_BY_HOP.iter().chain(STRIPPED.iter()) {
        headers.remove(*name);
    }
    for name in &nominated {
        headers.remove(name.as_str());
    }
    if strip_cookie {
        headers.remove(http::header::COOKIE);
    }
}

fn is_encoded(resp: &reqwest::Response) -> bool {
    let coded = |v: &HeaderValue| !v.as_bytes().eq_ignore_ascii_case(b"identity");
    resp.headers()
        .get_all(http::header::CONTENT_ENCODING)
        .iter()
        .any(coded)
}

fn matcher_or_refusal(
    built: Result<Option<Arc<Matcher>>, MatcherUnavailable>,
) -> Result<Option<Arc<Matcher>>, Box<Response<ProxyBody>>> {
    built.map_err(|MatcherUnavailable| {
        Box::new(json_reason(
            StatusCode::BAD_GATEWAY,
            "response_scrub_unsupported",
        ))
    })
}

fn relay_headers(
    resp: &reqwest::Response,
    matcher: Option<&Matcher>,
    scrubbing: bool,
) -> HeaderMap {
    let mut headers = HeaderMap::new();
    let nominated = connection_nominated(resp.headers());
    for (name, value) in resp.headers() {
        let hop = HOP_BY_HOP.contains(&name.as_str())
            || name.as_str() == FINAL_URL_HEADER
            || nominated.iter().any(|n| n == name.as_str());
        let stale = scrubbing && name == http::header::CONTENT_LENGTH;
        if !hop && !stale && !matcher.is_some_and(|m| leaks(value, m)) {
            headers.append(name.clone(), value.clone());
        }
    }
    headers
}

pub(crate) fn relay(
    resp: reqwest::Response,
    secrets: &[&str],
    scrub_body: bool,
    cap: Option<u64>,
    final_url: Option<&reqwest::Url>,
    limit: (Instant, Option<Duration>),
    mut meter: Option<BodyMeter>,
) -> Response<ProxyBody> {
    if resp
        .content_length()
        .is_some_and(|len| cap.is_some_and(|c| len > c))
    {
        return json_reason(StatusCode::BAD_GATEWAY, "response_too_large");
    }
    let matcher = match matcher_or_refusal(Matcher::for_secrets(secrets)) {
        Ok(matcher) => matcher,
        Err(refusal) => return *refusal,
    };
    let scrubber = scrub_body
        .then(|| matcher.clone().map(BodyScrubber::with))
        .flatten();
    if scrubber.is_some() && is_encoded(&resp) {
        return json_reason(StatusCode::BAD_GATEWAY, "response_encoding_unsupported");
    }
    let status = resp.status();
    let mut headers = relay_headers(&resp, matcher.as_deref(), scrubber.is_some());
    if let Some(value) = final_url.and_then(|u| HeaderValue::from_str(u.as_str()).ok()) {
        headers.insert(HeaderName::from_static(FINAL_URL_HEADER), value);
    }
    let mut seen: u64 = 0;
    let source = Box::pin(resp.bytes_stream());
    let (deadline, idle) = limit;
    let timed = futures_util::stream::unfold(Some(source), move |state| async move {
        let mut source = state?;
        let until = idle.map_or(deadline, |d| Instant::now() + d);
        match timeout_at(until, source.next()).await {
            Ok(Some(item)) => Some((Some(item), Some(source))),
            Ok(None) => None,
            Err(_) => Some((None, None)),
        }
    });
    let stream = timed.map(move |chunk| match chunk {
        None => Err(Box::new(BodyTimeout) as BoxError),
        Some(Ok(bytes)) => {
            let len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
            seen = seen.saturating_add(len);
            if cap.is_some_and(|c| seen > c) {
                Err(Box::new(ResponseTooLarge) as BoxError)
            } else if meter.as_mut().is_some_and(|m| !m(len)) {
                Err(Box::new(BudgetSpent) as BoxError)
            } else {
                Ok(bytes)
            }
        }
        Some(Err(e)) => Err(Box::new(e) as BoxError),
    });
    let body = match scrubber {
        Some(scrubber) => {
            let clean = scrub_stream(Box::pin(stream), scrubber);
            StreamBody::new(clean.map_ok(Frame::data)).boxed_unsync()
        }
        None => StreamBody::new(stream.map_ok(Frame::data)).boxed_unsync(),
    };
    let mut out = Response::new(body);
    *out.status_mut() = status;
    *out.headers_mut() = headers;
    out
}

struct Hop {
    method: Method,
    url: reqwest::Url,
    headers: HeaderMap,
    body: Bytes,
}

pub(crate) fn upstream_error(e: &reqwest::Error) -> Response<ProxyBody> {
    if is_private_destination(e) {
        return json_reason(StatusCode::FORBIDDEN, "destination_private");
    }
    if e.is_timeout() {
        return json_reason(StatusCode::GATEWAY_TIMEOUT, "upstream_timeout");
    }
    tracing::warn!(connect = e.is_connect(), "upstream request failed");
    json_reason(StatusCode::BAD_GATEWAY, "upstream_unreachable")
}

async fn send_hop(
    egress: &Egress,
    hop: &Hop,
    deadline: Instant,
) -> Result<reqwest::Response, Box<Response<ProxyBody>>> {
    let client = match check_destination(&hop.url, &egress.private_allowlist) {
        Ok(Route::Public) => &egress.public,
        Ok(Route::Allowlisted) => &egress.private,
        Err(_) => {
            let refusal = json_reason(StatusCode::FORBIDDEN, "destination_private");
            return Err(Box::new(refusal));
        }
    };
    let send = client
        .request(hop.method.clone(), hop.url.clone())
        .headers(hop.headers.clone())
        .body(hop.body.clone())
        .send();
    match timeout_at(deadline, send).await {
        Ok(result) => result.map_err(|e| Box::new(upstream_error(&e))),
        Err(_) => Err(Box::new(json_reason(
            StatusCode::GATEWAY_TIMEOUT,
            "upstream_timeout",
        ))),
    }
}

pub(crate) fn follow_allowed(from: &reqwest::Url, to: &reqwest::Url) -> bool {
    let same_host = match (from.host_str(), to.host_str()) {
        (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
        _ => false,
    };
    let (fp, tp) = (from.port_or_known_default(), to.port_or_known_default());
    let same_origin = from.scheme() == to.scheme() && fp == tp;
    let upgrade =
        from.scheme() == "http" && to.scheme() == "https" && fp == Some(80) && tp == Some(443);
    same_host && (same_origin || upgrade)
}

fn redirect_method(status: u16, method: &Method) -> (Method, bool) {
    let read_only = *method == Method::GET || *method == Method::HEAD;
    match status {
        303 if *method == Method::HEAD => (Method::HEAD, false),
        303 => (Method::GET, false),
        301 | 302 if !read_only => (Method::GET, false),
        _ => (method.clone(), true),
    }
}

fn next_hop(hop: &Hop, resp: &reqwest::Response) -> Option<Hop> {
    let status = resp.status().as_u16();
    if !matches!(status, 301 | 302 | 303 | 307 | 308) {
        return None;
    }
    let location = resp.headers().get(http::header::LOCATION)?.to_str().ok()?;
    let url = hop.url.join(location).ok()?;
    if !follow_allowed(&hop.url, &url) {
        return None;
    }
    let (method, keep_body) = redirect_method(status, &hop.method);
    let mut headers = hop.headers.clone();
    headers.remove(http::header::COOKIE);
    let body = if keep_body {
        hop.body.clone()
    } else {
        headers.remove(http::header::CONTENT_TYPE);
        headers.remove(http::header::CONTENT_ENCODING);
        Bytes::new()
    };
    Some(Hop {
        method,
        url,
        headers,
        body,
    })
}

pub async fn forward(
    egress: &Egress,
    parts: Parts,
    body: Bytes,
    record: Option<&CredentialRecord>,
    strip_cookie: bool,
    max_redirects: u8,
    meter: Option<BodyMeter>,
) -> Response<ProxyBody> {
    let deadline = Instant::now() + egress.total_timeout;
    let mut headers = parts.headers;
    strip_request_headers(&mut headers, strip_cookie);
    if let Some(record) = record {
        if inject_record(&mut headers, record).is_err() {
            return json_reason(StatusCode::BAD_GATEWAY, "credential_unavailable");
        }
        headers.insert(
            http::header::ACCEPT_ENCODING,
            HeaderValue::from_static("identity"),
        );
    }
    let Ok(url) = reqwest::Url::parse(&parts.uri.to_string()) else {
        return json_reason(StatusCode::BAD_REQUEST, "absolute_uri_required");
    };
    let mut hop = Hop {
        method: parts.method,
        url,
        headers,
        body,
    };
    let mut followed = 0;
    loop {
        let resp = match send_hop(egress, &hop, deadline).await {
            Ok(r) => r,
            Err(refusal) => return *refusal,
        };
        if followed < max_redirects {
            if let Some(next) = next_hop(&hop, &resp) {
                hop = next;
                followed += 1;
                continue;
            }
        }
        let secrets = record.map_or_else(Vec::new, secret_values);
        let final_url = (max_redirects > 0).then_some(&hop.url);
        let limit = (deadline, egress.body_idle);
        let cap = egress.max_response_bytes;
        return relay(
            resp,
            &secrets,
            record.is_some(),
            cap,
            final_url,
            limit,
            meter,
        );
    }
}
