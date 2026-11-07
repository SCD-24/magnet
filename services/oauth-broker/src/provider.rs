//! OAuth provider settings: listed-connector files plus the client registration held for each.

use std::collections::HashMap;
use std::error::Error;
use std::path::Path;

use reqwest::Url;
use serde::Deserialize;

use crate::vault::Secret;

/// Redirect URI registered with every provider.
pub const REDIRECT_URI_ENV: &str = "OAUTH_REDIRECT_URI";
/// Directory of listed-connector JSON files (`services/tool-mcp-registry/connectors`).
pub const CONNECTORS_DIR_ENV: &str = "OAUTH_CONNECTORS_DIR";
/// `auth.type` of listed connectors that sign in with OAuth.
const OAUTH2_AUTH_TYPE: &str = "oauth2";
/// Scheme every provider endpoint must use.
const HTTPS: &str = "https";

pub type BoxError = Box<dyn Error>;
/// Reads one environment variable; injected so tests need no process environment.
pub type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

/// OAuth settings of one listed connector, plus the client registration held for it.
#[derive(Debug, Clone)]
pub struct Provider {
    /// Authorization endpoint the user is sent to.
    pub authorize_url: Url,
    /// Token endpoint the code is exchanged at.
    pub token_url: Url,
    /// Scopes always requested.
    pub read_scopes: Vec<String>,
    /// Scopes added when writing is enabled.
    pub write_scopes: Vec<String>,
    /// The only host the access token may be sent to: the connector endpoint's host.
    pub host: String,
    /// Client id of the app registration.
    pub client_id: String,
    /// Client secret of the app registration.
    pub client_secret: Secret,
}

impl Provider {
    /// Read scopes, plus write scopes when `write` is set, each once, space separated.
    fn scopes(&self, write: bool) -> String {
        let extra: &[String] = if write { &self.write_scopes } else { &[] };
        let mut out: Vec<&str> = Vec::new();
        for scope in self.read_scopes.iter().chain(extra) {
            if !out.contains(&scope.as_str()) {
                out.push(scope);
            }
        }
        out.join(" ")
    }

    /// The URL the user visits to grant access; `challenge` is the PKCE S256 challenge.
    pub fn authorize_url(
        &self,
        redirect_uri: &str,
        state: &str,
        challenge: &str,
        write: bool,
    ) -> String {
        let mut url = self.authorize_url.clone();
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", &self.client_id)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("scope", &self.scopes(write))
            .append_pair("state", state)
            .append_pair("code_challenge", challenge)
            .append_pair("code_challenge_method", "S256");
        url.into()
    }
}

/// Settings of the `OAuthFlow` service.
#[derive(Debug, Clone)]
pub struct FlowConfig {
    /// Listed connectors that can sign in, by listed id.
    pub providers: HashMap<String, Provider>,
    /// Redirect URI registered with every provider.
    pub redirect_uri: String,
}

impl FlowConfig {
    /// Reads `OAUTH_REDIRECT_URI` and the listed connectors in `OAUTH_CONNECTORS_DIR`;
    /// `None` when either is unset.
    pub fn from_env(env: Env<'_>) -> Result<Option<Self>, BoxError> {
        let (Some(redirect_uri), Some(dir)) = (env(REDIRECT_URI_ENV), env(CONNECTORS_DIR_ENV))
        else {
            return Ok(None);
        };
        let providers = load_providers(Path::new(&dir), env)?;
        Ok(Some(Self {
            providers,
            redirect_uri,
        }))
    }
}

/// A listed-connector file; only the fields the broker needs.
#[derive(Deserialize)]
struct Listed {
    id: String,
    endpoint: String,
    auth: ListedAuth,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListedAuth {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    authorization_url: String,
    #[serde(default)]
    token_url: String,
    #[serde(default)]
    read_scopes: Vec<String>,
    #[serde(default)]
    write_scopes: Vec<String>,
}

/// `OAUTH_CLIENT_<kind>_<LISTED_ID>`, e.g. `OAUTH_CLIENT_SECRET_GITHUB`.
fn client_env(kind: &str, listed_id: &str) -> String {
    let id = listed_id.to_ascii_uppercase().replace('-', "_");
    format!("OAUTH_CLIENT_{kind}_{id}")
}

fn https_url(s: &str) -> Result<Url, BoxError> {
    let url = Url::parse(s)?;
    if url.scheme() != HTTPS || url.host_str().is_none() {
        return Err(format!("provider URL must be https with a host: {s}").into());
    }
    Ok(url)
}

/// `host` or `host:port` of `endpoint`.
fn endpoint_host(endpoint: &str) -> Result<String, BoxError> {
    let url = https_url(endpoint)?;
    let host = url.host_str().unwrap_or_default();
    Ok(url
        .port()
        .map_or(host.to_owned(), |port| format!("{host}:{port}")))
}

/// The provider of `listed`; `None` when it does not use OAuth or has no client registration.
fn provider(listed: Listed, env: Env<'_>) -> Result<Option<Provider>, BoxError> {
    if listed.auth.kind != OAUTH2_AUTH_TYPE {
        return Ok(None);
    }
    let set = |kind| env(&client_env(kind, &listed.id)).filter(|v| !v.is_empty());
    let (Some(client_id), Some(secret)) = (set("ID"), set("SECRET")) else {
        let listed_id = &listed.id;
        tracing::warn!(%listed_id, "no client registration; OAuth sign-in disabled for it");
        return Ok(None);
    };
    let auth = listed.auth;
    Ok(Some(Provider {
        authorize_url: https_url(&auth.authorization_url)?,
        token_url: https_url(&auth.token_url)?,
        read_scopes: auth.read_scopes,
        write_scopes: auth.write_scopes,
        host: endpoint_host(&listed.endpoint)?,
        client_id,
        client_secret: Secret(secret),
    }))
}

/// Every OAuth listed connector in `dir` that has a client registration in `env`.
fn load_providers(dir: &Path, env: Env<'_>) -> Result<HashMap<String, Provider>, BoxError> {
    let mut providers = HashMap::new();
    for entry in std::fs::read_dir(dir)? {
        let path = entry?.path();
        if path.extension() != Some("json".as_ref()) {
            continue;
        }
        let listed: Listed = serde_json::from_slice(&std::fs::read(&path)?)?;
        let id = listed.id.clone();
        if let Some(p) = provider(listed, env)? {
            providers.insert(id, p);
        }
    }
    Ok(providers)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) const CLIENT_SECRET: &str = "client-secret-do-not-leak";

    pub(crate) fn registry_env(key: &str) -> Option<String> {
        let dir = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../tool-mcp-registry/connectors"
        );
        match key {
            REDIRECT_URI_ENV => Some("https://app.example.test/oauth/callback".into()),
            CONNECTORS_DIR_ENV => Some(dir.into()),
            "OAUTH_CLIENT_ID_GITHUB" => Some("gh-client".into()),
            "OAUTH_CLIENT_SECRET_GITHUB" => Some(CLIENT_SECRET.into()),
            _ => None,
        }
    }

    #[test]
    fn the_shipped_github_listing_loads_with_its_registration() {
        let config = FlowConfig::from_env(&registry_env).unwrap().unwrap();
        let gh = &config.providers["github"];
        assert_eq!(
            gh.authorize_url.as_str(),
            "https://github.com/login/oauth/authorize"
        );
        assert_eq!(
            gh.token_url.as_str(),
            "https://github.com/login/oauth/access_token"
        );
        assert_eq!(gh.read_scopes, ["read:user", "repo"]);
        assert_eq!(gh.write_scopes, ["repo", "workflow"]);
        assert_eq!(gh.host, "api.githubcopilot.com");
        assert_eq!(gh.client_id, "gh-client");
        assert!(!format!("{config:?}").contains(CLIENT_SECRET));
        let no_secret = |k: &str| registry_env(k).filter(|_| !k.starts_with("OAUTH_CLIENT_SEC"));
        let config = FlowConfig::from_env(&no_secret).unwrap().unwrap();
        assert!(config.providers.is_empty());
        for blank in ["OAUTH_CLIENT_ID", "OAUTH_CLIENT_SECRET"] {
            let env = |k: &str| {
                registry_env(k).map(|v| {
                    if k.starts_with(blank) {
                        String::new()
                    } else {
                        v
                    }
                })
            };
            let config = FlowConfig::from_env(&env).unwrap().unwrap();
            assert!(
                config.providers.is_empty(),
                "blank {blank} must count as unset"
            );
        }
        assert!(FlowConfig::from_env(&|_| None).unwrap().is_none());
    }
}
