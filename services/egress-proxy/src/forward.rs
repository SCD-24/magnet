//! Header sanitising, credential injection and upstream forwarding.

use bytes::Bytes;
use futures_util::TryStreamExt;
use http::header::{HeaderMap, HeaderName, HeaderValue};
use http::request::Parts;
use http::{Response, StatusCode};
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;

use crate::credentials::Credential;
use crate::token::TOKEN_HEADER;

/// Boxed error type for response bodies.
pub type BoxError = Box<dyn std::error::Error + Send + Sync>;
/// Response body type produced by the proxy.
pub type ProxyBody = UnsyncBoxBody<Bytes, BoxError>;

/// Hop-by-hop headers never forwarded in either direction.
const HOP_BY_HOP: [&str; 8] = [
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authenticate",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];
/// Request headers that are replaced or must never reach upstream.
const STRIPPED: [&str; 5] = [
    "authorization",
    "proxy-authorization",
    TOKEN_HEADER,
    "host",
    "content-length",
];

/// A JSON `{"reason": ...}` response.
#[must_use]
pub fn json_reason(status: StatusCode, reason: &str) -> Response<ProxyBody> {
    let body = serde_json::json!({ "reason": reason }).to_string();
    let mut resp = Response::new(full(Bytes::from(body)));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    resp
}

fn full(bytes: Bytes) -> ProxyBody {
    Full::new(bytes)
        .map_err(|never| match never {})
        .boxed_unsync()
}

/// Header names nominated by `Connection` header values (lower-cased).
fn connection_nominated(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all(http::header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect()
}

fn strip_request_headers(headers: &mut HeaderMap, strip_cookie: bool) {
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

fn inject(headers: &mut HeaderMap, cred: &Credential) -> Result<(), ()> {
    let name = HeaderName::from_bytes(cred.header.as_bytes()).map_err(|_| ())?;
    let mut value = HeaderValue::from_str(&cred.value).map_err(|_| ())?;
    value.set_sensitive(true);
    headers.insert(name, value);
    Ok(())
}

fn leaks(value: &HeaderValue, secret: Option<&str>) -> bool {
    secret.is_some_and(|s| {
        !s.is_empty() && value.as_bytes().windows(s.len()).any(|w| w == s.as_bytes())
    })
}

fn relay(resp: reqwest::Response, secret: Option<&str>) -> Response<ProxyBody> {
    let status = resp.status();
    let mut headers = HeaderMap::new();
    let nominated = connection_nominated(resp.headers());
    for (name, value) in resp.headers() {
        let hop =
            HOP_BY_HOP.contains(&name.as_str()) || nominated.iter().any(|n| n == name.as_str());
        if !hop && !leaks(value, secret) {
            headers.append(name.clone(), value.clone());
        }
    }
    let stream = resp
        .bytes_stream()
        .map_ok(Frame::data)
        .map_err(|e| -> BoxError { Box::new(e) });
    let mut out = Response::new(StreamBody::new(stream).boxed_unsync());
    *out.status_mut() = status;
    *out.headers_mut() = headers;
    out
}

/// Forwards the request upstream, optionally injecting `cred`.
///
/// Caller-supplied `Authorization`, `Proxy-Authorization`, the execution
/// token, hop-by-hop headers and headers nominated by `Connection` are always
/// removed first (also `Cookie` when `strip_cookie`). Response headers
/// containing the injected secret value are dropped.
pub async fn forward(
    client: &reqwest::Client,
    parts: Parts,
    body: Bytes,
    cred: Option<&Credential>,
    strip_cookie: bool,
) -> Response<ProxyBody> {
    let mut headers = parts.headers;
    strip_request_headers(&mut headers, strip_cookie);
    if let Some(c) = cred {
        if inject(&mut headers, c).is_err() {
            return json_reason(StatusCode::BAD_GATEWAY, "credential_unavailable");
        }
    }
    let url = parts.uri.to_string();
    let req = client
        .request(parts.method, url)
        .headers(headers)
        .body(body);
    match req.send().await {
        Ok(resp) => relay(resp, cred.map(|c| c.value.as_str())),
        Err(e) => {
            tracing::warn!(connect = e.is_connect(), "upstream request failed");
            json_reason(StatusCode::BAD_GATEWAY, "upstream_unreachable")
        }
    }
}
