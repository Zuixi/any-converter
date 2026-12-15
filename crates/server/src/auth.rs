use any_converter_core::convert::Format;
use subtle::ConstantTimeEq;

use crate::config::{AuthScheme, ProviderConfig};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthError {
    Missing,
    Invalid,
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AuthError::Missing => write!(f, "missing or malformed Authorization header"),
            AuthError::Invalid => write!(f, "invalid API key"),
        }
    }
}

impl std::error::Error for AuthError {}

/// Validate the client API key from the Authorization header.
///
/// Skips validation when no client API key is configured.
pub fn validate_client_key(
    client_api_key: Option<&str>,
    auth_header: Option<&str>,
) -> Result<(), AuthError> {
    match client_api_key {
        None => Ok(()),
        Some(expected) => {
            let provided = bearer_token(auth_header).ok_or(AuthError::Missing)?;
            if provided.as_bytes().ct_eq(expected.as_bytes()).into() {
                Ok(())
            } else {
                Err(AuthError::Invalid)
            }
        }
    }
}

/// Validate the client API key against the global key or any agent key.
///
/// When no global key is configured the request is allowed (local single-user
/// mode), preserving the behavior of [`validate_client_key`]. Otherwise the
/// bearer token must equal the global key or one of the supplied agent keys.
pub fn validate_client_keys<'a>(
    client_api_key: Option<&str>,
    agent_keys: impl Iterator<Item = &'a str>,
    auth_header: Option<&str>,
) -> Result<(), AuthError> {
    match client_api_key {
        None => Ok(()),
        Some(expected) => {
            let provided = bearer_token(auth_header).ok_or(AuthError::Missing)?;
            let global_match = provided.as_bytes().ct_eq(expected.as_bytes()).into();
            let agent_match = agent_keys.into_iter().any(|key| {
                let matched: bool = provided.as_bytes().ct_eq(key.as_bytes()).into();
                matched
            });
            if global_match || agent_match {
                Ok(())
            } else {
                Err(AuthError::Invalid)
            }
        }
    }
}

/// Validate a management/control-plane request.
///
/// Management endpoints accept the global server key only; per-agent keys are
/// inference-only so an agent cannot rewrite its own wiring. When no global key
/// is configured the endpoint is open (local single-user mode).
pub fn require_management_key(
    client_api_key: Option<&str>,
    auth_header: Option<&str>,
) -> Result<(), AuthError> {
    match client_api_key {
        Some(expected) => validate_client_key(Some(expected), auth_header),
        None => Err(AuthError::Missing),
    }
}

fn bearer_token(auth_header: Option<&str>) -> Option<&str> {
    auth_header
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|value| !value.is_empty())
}

/// Build upstream authentication headers for the given provider format.
pub fn build_upstream_auth_headers(format: Format, api_key: &str) -> Vec<(String, String)> {
    build_headers_for_scheme(default_auth_scheme(format), api_key)
}

/// Build upstream authentication headers from provider-level config.
///
/// Kept for backwards compatibility; delegates to the credentials module's
/// [`ApiKeySource`](crate::credentials::ApiKeySource).
pub fn build_upstream_auth_headers_for_provider(
    provider: &ProviderConfig,
) -> Vec<(String, String)> {
    crate::credentials::ApiKeySource::for_provider(provider).materialize_headers()
}

pub(crate) fn default_auth_scheme(format: Format) -> AuthScheme {
    AuthScheme::for_format(format)
}

/// Build a provider's complete upstream auth headers: the scheme's headers,
/// the provider's extra headers, and the Claude Messages wire's
/// `anthropic-version` — which compatible gateways keep requiring even after
/// they switch the credential from `x-api-key` to `Authorization: Bearer`.
///
/// A pinned `anthropic-version` in `extra_headers` wins and is not duplicated.
/// `wire_format` is the protocol the outbound request actually speaks (a
/// provider's configured `format` may be overridden by its `api`).
pub fn build_provider_upstream_headers(
    wire_format: Format,
    scheme: AuthScheme,
    api_key: &str,
    extra_headers: &[(String, String)],
) -> Vec<(String, String)> {
    let mut headers = build_headers_for_scheme(scheme, api_key);
    headers.extend(extra_headers.iter().cloned());
    if wire_format == Format::Claude
        && !headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("anthropic-version"))
    {
        headers.push(("anthropic-version".to_string(), "2023-06-01".to_string()));
    }
    headers
}

pub(crate) fn build_headers_for_scheme(scheme: AuthScheme, api_key: &str) -> Vec<(String, String)> {
    match scheme {
        // `auto` is resolved against the format before reaching here; if a
        // caller ever skips that, Bearer is the least-surprising fallback.
        AuthScheme::Auto | AuthScheme::Bearer => {
            vec![("Authorization".to_string(), format!("Bearer {api_key}"))]
        }
        AuthScheme::ApiKeyHeader => vec![("api-key".to_string(), api_key.to_string())],
        AuthScheme::XApiKey => vec![("x-api-key".to_string(), api_key.to_string())],
        AuthScheme::GoogleApiKey => vec![("x-goog-api-key".to_string(), api_key.to_string())],
        AuthScheme::Anthropic => vec![
            ("x-api-key".to_string(), api_key.to_string()),
            ("anthropic-version".to_string(), "2023-06-01".to_string()),
        ],
        AuthScheme::None => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn test_validate_correct_api_key() {
        let result = validate_client_key(Some("sk-secret"), Some("Bearer sk-secret"));
        assert!(result.is_ok());
    }

    #[test]
    fn test_reject_wrong_api_key() {
        let result = validate_client_key(Some("sk-secret"), Some("Bearer sk-wrong"));
        assert_eq!(result, Err(AuthError::Invalid));
    }

    #[test]
    fn test_skip_validation_when_no_key_configured() {
        assert!(validate_client_key(None, None).is_ok());
        assert!(validate_client_key(None, Some("Bearer anything")).is_ok());
    }

    #[test]
    fn test_validate_client_keys_accepts_global_and_agent_keys() {
        let keys = ["acw_claude-code_abc"];
        assert!(
            validate_client_keys(Some("global"), keys.iter().copied(), Some("Bearer global"))
                .is_ok()
        );
        assert!(
            validate_client_keys(
                Some("global"),
                keys.iter().copied(),
                Some("Bearer acw_claude-code_abc"),
            )
            .is_ok()
        );
        assert_eq!(
            validate_client_keys(Some("global"), keys.iter().copied(), Some("Bearer wrong")),
            Err(AuthError::Invalid)
        );
        assert_eq!(
            validate_client_keys(Some("global"), keys.iter().copied(), None),
            Err(AuthError::Missing)
        );
    }

    #[test]
    fn test_validate_client_keys_open_when_no_global_key() {
        assert!(validate_client_keys(None, std::iter::empty(), None).is_ok());
        assert!(
            validate_client_keys(None, ["acw_x"].iter().copied(), None).is_ok(),
            "local mode stays open regardless of stored agent keys"
        );
    }

    #[test]
    fn test_require_management_key_fails_closed_without_key() {
        assert!(require_management_key(Some("global"), Some("Bearer global")).is_ok());
        assert_eq!(
            require_management_key(Some("global"), Some("Bearer acw_claude-code_abc")),
            Err(AuthError::Invalid)
        );
        assert_eq!(require_management_key(None, None), Err(AuthError::Missing));
        assert_eq!(
            require_management_key(None, Some("Bearer anything")),
            Err(AuthError::Missing)
        );
    }

    #[test]
    fn test_build_upstream_auth_headers_openai_chat() {
        let headers = build_upstream_auth_headers(Format::OpenAIChat, "sk-test");
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0].0, "Authorization");
        assert_eq!(headers[0].1, "Bearer sk-test");
    }

    #[test]
    fn test_build_upstream_auth_headers_responses() {
        let headers = build_upstream_auth_headers(Format::OpenAIResponses, "sk-test");
        assert_eq!(headers[0].1, "Bearer sk-test");
    }

    #[test]
    fn test_build_upstream_auth_headers_claude() {
        let headers = build_upstream_auth_headers(Format::Claude, "sk-ant-test");
        assert_eq!(headers.len(), 2);
        assert_eq!(headers[0], ("x-api-key".into(), "sk-ant-test".into()));
        assert_eq!(
            headers[1],
            ("anthropic-version".into(), "2023-06-01".into())
        );
    }

    #[test]
    fn test_build_upstream_auth_headers_gemini() {
        let headers = build_upstream_auth_headers(Format::Gemini, "AIza-test");
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0], ("x-goog-api-key".into(), "AIza-test".into()));
    }

    #[test]
    fn test_build_upstream_auth_headers_uses_provider_auth_override_and_extra_headers() {
        let provider = crate::config::ProviderConfig {
            name: "azure".into(),
            format: Format::OpenAIChat,
            base_url: "https://example.openai.azure.com/openai/deployments/test".into(),
            api_key: "azure-key".into(),
            account: None,
            accounts: Vec::new(),
            api: None,
            wire: None,
            model_map: std::collections::HashMap::new(),
            endpoints: crate::config::ProviderEndpointConfig::default(),
            auth: crate::config::ProviderAuthConfig {
                scheme: Some(crate::config::AuthScheme::ApiKeyHeader),
                headers: [("api-version".to_string(), "2024-10-21".to_string())].into(),
            },
            plugin: None,
            proxy: None,
            privacy: None,
        };

        let headers = build_upstream_auth_headers_for_provider(&provider);

        assert!(headers.contains(&("api-key".to_string(), "azure-key".to_string())));
        assert!(headers.contains(&("api-version".to_string(), "2024-10-21".to_string())));
        assert!(!headers.iter().any(|(name, _)| name == "Authorization"));
    }
}
