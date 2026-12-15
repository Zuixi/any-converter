//! Model requests: routing, conversion, account selection, failover and the
//! plugin transport.

use std::collections::HashMap;
use std::sync::Arc;

use any_converter_core::convert::Format;
use axum::{
    Json,
    body::Body,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use log::{error, info, warn};
use serde_json::Value;

use crate::config::{ProviderConfig, RouteStrategy, UpstreamApi};
use crate::credentials::{Allowance, ApiKeySource, TokenSource};
use crate::model::{extract_model_from_body, patch_model_in_body};
use crate::provider_pool::order_accounts;
use crate::request_log::RequestLogContext;
use crate::route_strategy::order_members;
use crate::router::RouteInfo;

use super::accounts::{QUOTA_SHARE, cached_account_allowance};
use super::{
    AppState, api_error_response, auth_error_response, conversion_error_response,
    upstream_error_response,
};

mod failover;
mod forward;
mod plan;
mod plugin;

pub(crate) use failover::{AuthStep, classify_account_auth, is_retryable_status, take_error_body};
pub(crate) use forward::{AccountStep, build_non_streaming_response, convert_and_build_upstream};
// `extract_client_id` / `extract_session_id` are re-exported for the
// tests below (mod_test) only, which the lib build can't see.
pub(crate) use plan::{estimate_input_tokens, prepare_request, resolve_upstream_api};
#[cfg_attr(not(test), allow(unused_imports))]
pub(crate) use plan::{extract_client_id, extract_session_id};
pub(crate) use plugin::{PluginOutcome, forward_via_plugin};

pub async fn handle_openai_chat(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    process_request(
        &state,
        &headers,
        &body,
        RouteInfo {
            client_format: Format::OpenAIChat,
            path_streaming: false,
        },
        None,
    )
    .await
}

pub async fn handle_claude(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    process_request(
        &state,
        &headers,
        &body,
        RouteInfo {
            client_format: Format::Claude,
            path_streaming: false,
        },
        None,
    )
    .await
}

pub async fn handle_responses(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    process_request(
        &state,
        &headers,
        &body,
        RouteInfo {
            client_format: Format::OpenAIResponses,
            path_streaming: false,
        },
        None,
    )
    .await
}

pub async fn handle_gemini(
    State(state): State<Arc<AppState>>,
    Path(model_action): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let Some((model, path_streaming)) = parse_gemini_model_action(&model_action) else {
        return api_error_response(
            StatusCode::NOT_FOUND,
            "invalid_request",
            "invalid gemini model path",
        );
    };

    process_request(
        &state,
        &headers,
        &body,
        RouteInfo {
            client_format: Format::Gemini,
            path_streaming,
        },
        Some(&model),
    )
    .await
}

fn parse_gemini_model_action(model_action: &str) -> Option<(String, bool)> {
    if let Some(model) = model_action.strip_suffix(":streamGenerateContent") {
        Some((model.to_string(), true))
    } else {
        model_action
            .strip_suffix(":generateContent")
            .map(|model| (model.to_string(), false))
    }
}

/// Handle Anthropic `count_tokens`: forward to Claude-native upstreams,
/// otherwise answer with a local byte-length estimate.
pub async fn handle_count_tokens(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let auth_header = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());

    // Global or per-agent gateway key (attribution + lazy agent sync).
    if let Err(err) = state
        .agents
        .authenticate(state.config.get().server.api_key.as_deref(), auth_header)
        .await
    {
        return auth_error_response(err);
    }

    let value: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(err) => {
            return api_error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                format!("invalid JSON body: {err}"),
            );
        }
    };

    let client_model = extract_model_from_body(&body).unwrap_or_default();

    if let Some(response) = forward_count_tokens(&state, &body, &client_model).await {
        return response;
    }

    Json(serde_json::json!({ "input_tokens": estimate_input_tokens(&value) })).into_response()
}

/// Forward `count_tokens` to the resolved provider when it natively speaks Claude.
///
/// Returns `None` when the caller should fall back to the local estimate.
///
/// Only the static `api_key` path is supported here on purpose: the Gemini
/// Code Assist wire has no count_tokens endpoint, so account-auth providers
/// fall back to the local byte-length estimate.
async fn forward_count_tokens(
    state: &AppState,
    body: &[u8],
    client_model: &str,
) -> Option<Response> {
    // Hold one snapshot for the whole read: a patch may swap it at any time,
    // and the resolution and the provider lookup must describe the same one.
    let config = state.config.get();
    let resolved = config.resolve_provider(client_model)?;
    let member = resolved.members.first()?;
    let provider = config.find_provider(&member.provider)?;
    if provider.format != Format::Claude {
        return None;
    }

    let mut forward_body = body.to_vec();
    if member.upstream_model != client_model {
        if let Err(err) =
            patch_model_in_body(&mut forward_body, Format::Claude, &member.upstream_model)
        {
            warn!(
                "failed to patch model for count_tokens provider={} error={err}",
                provider.name
            );
        }
    }

    let url = format!(
        "{}/v1/messages/count_tokens",
        provider.base_url.trim_end_matches('/')
    );

    let mut upstream_headers = ApiKeySource::for_provider(provider)
        .auth_headers()
        .await
        .unwrap_or_default();
    if !upstream_headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("anthropic-version"))
    {
        upstream_headers.push(("anthropic-version".to_string(), "2023-06-01".to_string()));
    }
    upstream_headers.push(("content-type".to_string(), "application/json".to_string()));

    let mut request = state.client.post(&url);
    for (name, value) in upstream_headers {
        request = request.header(name, value);
    }

    match request.body(forward_body).send().await {
        Ok(resp) if resp.status().is_success() => {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
            match resp.bytes().await {
                Ok(bytes) => Some(
                    Response::builder()
                        .status(status)
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::from(bytes))
                        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
                ),
                Err(err) => {
                    warn!(
                        "count_tokens upstream body read failed provider={} error={err}, using local estimate",
                        provider.name
                    );
                    None
                }
            }
        }
        Ok(resp) => {
            warn!(
                "count_tokens upstream returned {} provider={}, using local estimate",
                resp.status(),
                provider.name
            );
            None
        }
        Err(err) => {
            warn!(
                "count_tokens upstream request failed provider={} error={err}, using local estimate",
                provider.name
            );
            None
        }
    }
}

pub(crate) struct RequestContext {
    req_id: uuid::Uuid,
    start_time: std::time::Instant,
    client_model: String,
    session_id: Option<String>,
    ns_map: std::collections::HashMap<String, (String, String)>,
    streaming: bool,
    members: Vec<crate::config::ResolvedMember>,
    strategy: RouteStrategy,
    log_ctx: Option<RequestLogContext>,
}

/// One attempt to serve a request from one provider — and, for an account
/// provider, one of its seats. Bundled once so the stages below take one
/// reference instead of threading state/provider/api/route_info through
/// every signature. The mutable `RequestContext` is passed separately: it
/// is the only thing any stage writes, so keeping it out here avoids
/// borrowing it for the whole loop body.
#[derive(Clone, Copy)]
pub(crate) struct Attempt<'a> {
    pub state: &'a AppState,
    pub provider: &'a ProviderConfig,
    pub api: UpstreamApi,
    pub route_info: RouteInfo,
    pub upstream_model: &'a str,
}

/// Pre-built upstream request preserved across a single thinking-signature
/// rectifier retry so the loop does not re-run format conversion, privacy
/// redaction, or OAuth/Copilot token resolution.
pub(crate) struct RectifiedRetry {
    pub body: Vec<u8>,
    pub url: String,
    pub upstream_headers: Vec<(String, String)>,
}

/// Where the failover loop stands: which target it is on, whether this
/// attempt already spent its one refresh-and-retry, and what to report if
/// nothing answers.
pub(crate) struct Failover {
    pub attempt: usize,
    pub expired_retried: Option<usize>,
    pub rectified_attempt: Option<usize>,
    pub rectified_retry: Option<RectifiedRetry>,
    pub last_error: Option<String>,
    pub plan_len: usize,
}

impl Failover {
    pub(crate) fn new(plan_len: usize) -> Self {
        Self {
            attempt: 0,
            expired_retried: None,
            rectified_attempt: None,
            rectified_retry: None,
            last_error: None,
            plan_len,
        }
    }
    /// Whether another target remains after this one.
    pub(crate) fn has_next(&self) -> bool {
        self.attempt + 1 < self.plan_len
    }
    /// Whether this attempt already took its one `token_expired` round.
    pub(crate) fn retried(&self) -> bool {
        self.expired_retried == Some(self.attempt)
    }
}

/// The attempts one request will make, in order: every provider's seats
/// flattened into one list (P9/P17).
///
/// A provider contributes its accounts in the user's saved order, with the
/// ones past their quota line moved last rather than reordered; a provider
/// with no accounts contributes a single api_key slot. A revoked seat is
/// dropped here — before the body is converted for it, which is a full JSON
/// parse and rewrite that a revoked first seat would otherwise pay for on
/// every request. `Err` carries the response to return as it is.
pub(crate) async fn build_plan(
    state: &AppState,
    ctx: &RequestContext,
    members: &[crate::config::ResolvedMember],
) -> Result<(Vec<(ProviderConfig, UpstreamApi, String)>, Option<String>), Box<Response>> {
    // P9: flatten providers × accounts into one stable attempt plan. Each
    // provider contributes its accounts in the user's order, with the ones
    // past their quota line moved last rather than reordered
    // (provider_pool); a provider with no accounts contributes a single
    // api_key slot. The same account is never tried twice in one request.
    let mut plan: Vec<(crate::config::ProviderConfig, UpstreamApi, String)> = Vec::new();
    let mut plan_error: Option<String> = None;
    // One snapshot for the whole plan: provider references below borrow it.
    let config = state.config.get();
    for member in members {
        let provider = match config.find_provider(&member.provider) {
            Some(p) => p,
            None => {
                error!(
                    "provider not found: {} request_id={}",
                    member.provider, ctx.req_id
                );
                plan_error = Some(format!("provider not found: {}", member.provider));
                continue;
            }
        };

        // The user's saved order comes first (P17): it is authoritative, and
        // a seat it doesn't name keeps its configured place at the end.
        let saved_order = crate::provider_pool::saved_order(
            &crate::config::secrets_path(),
            provider
                .account_ids()
                .first()
                .and_then(|id| id.split(':').next())
                .unwrap_or(""),
        );
        let ordered_ids =
            crate::provider_pool::apply_order(&provider.account_ids(), saved_order.as_ref());
        let ids: Vec<&str> = ordered_ids.iter().map(String::as_str).collect();
        let mut allowances: HashMap<String, Allowance> = HashMap::new();
        // Reading quota costs an upstream call (for Copilot a session
        // exchange): with a single account there is nothing to reorder,
        // so the reading is skipped.
        if ids.len() > 1 {
            // Routing never waits on a quota read. A cached,
            // fresh value decides the order; a stale one is refreshed off
            // the request path, and an account with nothing cached counts
            // as having room, so a cold start keeps the user's order.
            for account_id in &ids {
                if let Some(allowance) = cached_account_allowance(state, provider, account_id) {
                    allowances.insert((*account_id).to_string(), allowance);
                }
            }
        }
        let candidates: Vec<Option<String>> = if ids.is_empty() {
            vec![None]
        } else {
            let allowance_map: HashMap<&str, Allowance> = allowances
                .iter()
                .map(|(account_id, allowance)| (account_id.as_str(), allowance.clone()))
                .collect();
            order_accounts(
                &ids,
                &allowance_map,
                &member.upstream_model,
                QUOTA_SHARE,
                std::time::SystemTime::now(),
            )
            .into_iter()
            .map(|account_id| Some(account_id.to_string()))
            .collect()
        };

        for account in candidates {
            // A revoked account is dropped before the body is converted for
            // it: conversion is a full JSON parse/rewrite, and a pool whose
            // first seat is revoked would otherwise pay for it on every
            // request just to discover the account can't serve.
            if let Some(id) = account.as_deref() {
                if state.accounts.is_revoked(id) {
                    warn!(
                        "skipping revoked account request_id={} account={id}",
                        ctx.req_id
                    );
                    continue;
                }
            }
            let mut effective = provider.clone();
            effective.account = account;
            let api = match resolve_upstream_api(state, &effective, &member.upstream_model).await {
                Ok(api) => api,
                Err(response) => return Err(response),
            };
            plan.push((effective, api, member.upstream_model.clone()));
        }
    }

    Ok((plan, plan_error))
}

pub(crate) async fn process_request(
    state: &AppState,
    headers: &HeaderMap,
    body: &[u8],
    route_info: RouteInfo,
    gemini_model: Option<&str>,
) -> Response {
    let auth_header = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());

    // Global or per-agent gateway key: async authenticate also records key
    // attribution and schedules a lazy agent catalog sync (never awaited on
    // the request path beyond the key lookup).
    if let Err(err) = state
        .agents
        .authenticate(state.config.get().server.api_key.as_deref(), auth_header)
        .await
    {
        return auth_error_response(err);
    }

    let agent_keys = state.agents.key_snapshot_async().await;
    let (mut ctx, body) =
        match prepare_request(state, headers, body, route_info, gemini_model, &agent_keys) {
            Ok(pair) => pair,
            Err(response) => return *response,
        };

    let members = order_members(&ctx.members, &ctx.strategy);

    let (full_plan, plan_error) = match build_plan(state, &ctx, &members).await {
        Ok(built) => built,
        Err(response) => return *response,
    };

    // Filter candidates through the per-(provider, account) circuit breaker.
    // When every target is open or cooling down, fall back to the single oldest
    // blocked target so single-provider routes are never hard-rejected locally.
    let plan_keys: Vec<crate::resilience::CircuitKey> = full_plan
        .iter()
        .map(|(p, _, _)| crate::resilience::CircuitKey::new(p.name.clone(), p.account.clone()))
        .collect();
    let (selected_indices, all_blocked_fallback) =
        state.resilience.circuits.select_indices(&plan_keys);
    let plan: Vec<(crate::config::ProviderConfig, UpstreamApi, String)> = selected_indices
        .into_iter()
        .filter_map(|idx| full_plan.get(idx).cloned())
        .collect();

    // Failover with account-aware 401/403 handling. `fo.expired_retried`
    // remembers which attempt already consumed its single `token_expired`
    // → refresh → retry round, so an account that keeps answering
    // `token_expired` cannot loop forever.
    let mut fo = Failover::new(plan.len());
    if fo.last_error.is_none() {
        fo.last_error = plan_error;
    }

    while fo.attempt < plan.len() {
        let (provider, api, upstream_model) = &plan[fo.attempt];
        let circuit_key =
            crate::resilience::CircuitKey::new(provider.name.clone(), provider.account.clone());
        let Some(permit) = state
            .resilience
            .circuits
            .acquire(&circuit_key, all_blocked_fallback)
        else {
            warn!(
                "skipping circuit-limited target request_id={} target={}",
                ctx.req_id,
                circuit_key.id()
            );
            fo.attempt += 1;
            continue;
        };

        let att = Attempt {
            state,
            provider,
            api: *api,
            route_info,
            upstream_model,
        };

        let (converted_body, url, upstream_headers) =
            if let Some(retry) = (fo.rectified_attempt == Some(fo.attempt))
                .then(|| fo.rectified_retry.take())
                .flatten()
            {
                if let Some(ref mut log_ctx) = ctx.log_ctx {
                    log_ctx.upstream_request_body = retry.body.clone();
                    log_ctx.rectified = true;
                }
                (retry.body, retry.url, retry.upstream_headers)
            } else {
                match convert_and_build_upstream(&att, &mut ctx, headers, &body).await {
                    Ok(AccountStep::Ready {
                        converted_body,
                        url,
                        upstream_headers,
                    }) => (converted_body, url, upstream_headers),
                    Ok(AccountStep::Unavailable { response }) => {
                        // The account cannot serve this request (not signed in /
                        // revoked / Copilot refused): try the next account; the
                        // guidance below goes back only when no target remains.
                        fo.last_error = Some(format!(
                            "provider {} account {} unavailable",
                            provider.name,
                            provider.account.as_deref().unwrap_or("")
                        ));
                        if fo.has_next() {
                            fo.attempt += 1;
                            continue;
                        }
                        return response;
                    }
                    Err(response) => return *response,
                }
            };

        // Code Assist responses are enveloped in a response wrapper that the
        // proxy unwraps to plain Gemini before conversion.
        let response_format = api.to_format();
        let resilience_cfg = state.config.get().server.resilience.clone();
        let timeouts = crate::proxy::UpstreamTimeouts::from(&resilience_cfg);
        if let Some(ref mut log_ctx) = ctx.log_ctx {
            log_ctx.attempt = fo.attempt as u32;
        }

        info!(
            "forwarding request request_id={} client_format={} provider={} upstream_model={} streaming={} attempt={}",
            ctx.req_id,
            route_info.client_format,
            provider.name,
            upstream_model,
            ctx.streaming,
            fo.attempt + 1
        );

        // Plugin transport (P6.2): the request goes through the plugin's
        // `fetch` hook instead of the local HTTP client. Everything up to
        // here is shared — the body is already converted to the per-model
        // wire protocol and the plugin URL is computed inside the branch.
        if let Some(plugin_ref) = &provider.plugin {
            match forward_via_plugin(&att, &mut ctx, plugin_ref, upstream_headers, converted_body)
                .await
            {
                PluginOutcome::Answered(response, status) => {
                    record_status_outcome(&state.resilience.circuits, &circuit_key, status, None);
                    // The same retry rule the http path applies: a retryable
                    // status moves to the next account/provider while one
                    // remains. 401/403 pass through unchanged — the plugin
                    // owns its credentials, so no local account refresh
                    // applies.
                    if is_retryable_status(status) && fo.has_next() {
                        warn!(
                            "plugin provider returned {} request_id={} provider={}, trying next account/provider",
                            status, ctx.req_id, provider.name
                        );
                        fo.last_error =
                            Some(format!("provider {} returned {}", provider.name, status));
                        fo.attempt += 1;
                        continue;
                    }
                    return response;
                }
                PluginOutcome::Failed { error } => {
                    state
                        .resilience
                        .circuits
                        .record_failure(&circuit_key, error.clone());
                    warn!(
                        "plugin forward failed request_id={} provider={} error={error}",
                        ctx.req_id, provider.name
                    );
                    fo.last_error = Some(error);
                    fo.attempt += 1;
                    continue;
                }
            }
        }

        if ctx.streaming {
            let outbound_for_rectify = (resilience_cfg.rectify_thinking_signature
                && response_format == Format::Claude
                && fo.rectified_attempt != Some(fo.attempt))
            .then(|| converted_body.clone());
            let stream_hooks = build_stream_hooks(
                state,
                circuit_key.clone(),
                permit,
                response_format,
                ctx.session_id.clone(),
            );

            match crate::proxy::forward_streaming(
                &state.client,
                &url,
                converted_body,
                &upstream_headers,
                headers,
                &state.config.get().server.pass_through_headers,
                response_format,
                route_info.client_format,
                *api,
                &ctx.ns_map,
                ctx.log_ctx.clone(),
                state.request_logger.clone(),
                state.config.get().logging.request_log.max_capture_bytes,
                state.config.get().logging.request_log.trace_enabled,
                state
                    .config
                    .get()
                    .logging
                    .request_log
                    .trace_max_preview_bytes,
                timeouts,
                Some(stream_hooks),
            )
            .await
            {
                Ok((response, status, retry_after)) => {
                    if !status.is_success() {
                        record_status_outcome(
                            &state.resilience.circuits,
                            &circuit_key,
                            status,
                            retry_after,
                        );
                    }

                    // Thinking signature rectifier: on 400/422 from Claude
                    // upstreams, strip invalid thinking/signature blocks and
                    // retry the same target once without re-converting.
                    let response = if matches!(status.as_u16(), 400 | 422) {
                        if let Some(original_outbound) = outbound_for_rectify {
                            let (rebuilt, text) = take_error_body(response).await;
                            if try_queue_rectified_retry(
                                &mut fo,
                                &mut ctx,
                                &provider.name,
                                &text,
                                &original_outbound,
                                &url,
                                &upstream_headers,
                            ) {
                                continue;
                            }
                            rebuilt
                        } else {
                            response
                        }
                    } else {
                        response
                    };

                    // Account-aware 401/403 semantics: the proxy buffers the
                    // whole error body on non-success statuses, so it can be
                    // classified here; the response is rebuilt so it can
                    // still be returned unchanged when nothing applies.
                    let response = match provider.account.clone() {
                        Some(account_id)
                            if matches!(
                                status,
                                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
                            ) =>
                        {
                            let (rebuilt, text) = take_error_body(response).await;
                            match classify_account_auth(
                                &att,
                                &ctx,
                                &mut fo,
                                &account_id,
                                &text,
                                status,
                            )
                            .await
                            {
                                Ok(AuthStep::RetrySame) => continue,
                                Ok(AuthStep::Next) => {
                                    fo.attempt += 1;
                                    continue;
                                }
                                Ok(AuthStep::FallThrough) => rebuilt,
                                Err(response) => return *response,
                            }
                        }
                        _ => response,
                    };

                    // the same retry rule the non-streaming path applies: a
                    // retryable status moves to the next account/provider
                    // while one remains; otherwise the client sees the
                    // upstream answer
                    if is_retryable_status(status) && fo.has_next() {
                        warn!(
                            "upstream returned {} request_id={} provider={}, trying next account/provider",
                            status, ctx.req_id, provider.name
                        );
                        fo.last_error =
                            Some(format!("provider {} returned {}", provider.name, status));
                        fo.attempt += 1;
                        continue;
                    }
                    return response;
                }
                Err(err) => {
                    state
                        .resilience
                        .circuits
                        .record_failure(&circuit_key, err.clone());
                    warn!(
                        "streaming forward failed request_id={} provider={} error={}",
                        ctx.req_id, provider.name, err
                    );
                    fo.last_error = Some(err);
                    fo.attempt += 1;
                    continue;
                }
            }
        }

        let outbound_for_rectify = (resilience_cfg.rectify_thinking_signature
            && response_format == Format::Claude
            && fo.rectified_attempt != Some(fo.attempt))
        .then(|| converted_body.clone());

        let _permit = permit;
        match crate::proxy::forward_non_streaming(
            &state.client,
            &url,
            converted_body,
            &upstream_headers,
            headers,
            &state.config.get().server.pass_through_headers,
            *api,
            timeouts.non_streaming,
        )
        .await
        {
            Ok((status, retry_after, upstream_body)) => {
                record_status_outcome(
                    &state.resilience.circuits,
                    &circuit_key,
                    status,
                    retry_after,
                );
                if status.is_success() && response_format == Format::Gemini {
                    state
                        .resilience
                        .gemini_shadow
                        .capture_gemini_payload(&upstream_body, ctx.session_id.as_deref());
                }

                // Thinking signature rectifier for non-streaming Claude calls.
                if matches!(status.as_u16(), 400 | 422) {
                    if let Some(original_outbound) = outbound_for_rectify {
                        let text = String::from_utf8_lossy(&upstream_body);
                        if try_queue_rectified_retry(
                            &mut fo,
                            &mut ctx,
                            &provider.name,
                            &text,
                            &original_outbound,
                            &url,
                            &upstream_headers,
                        ) {
                            continue;
                        }
                    }
                }

                // Account-aware 401/403 semantics (only when the provider
                // is signed in through an account).
                if let Some(account_id) = provider.account.clone() {
                    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
                        let text = String::from_utf8_lossy(&upstream_body);
                        match classify_account_auth(&att, &ctx, &mut fo, &account_id, &text, status)
                            .await
                        {
                            Ok(AuthStep::RetrySame) => continue,
                            Ok(AuthStep::Next) => {
                                fo.attempt += 1;
                                continue;
                            }
                            Ok(AuthStep::FallThrough) => {}
                            Err(response) => return *response,
                        }
                    }
                }

                if is_retryable_status(status) && fo.has_next() {
                    warn!(
                        "upstream returned {} request_id={} provider={}, trying next account/provider",
                        status, ctx.req_id, provider.name
                    );
                    fo.last_error = Some(format!("provider {} returned {}", provider.name, status));
                    fo.attempt += 1;
                    continue;
                }

                return match build_non_streaming_response(
                    &att,
                    &ctx,
                    &upstream_body,
                    status,
                    response_format,
                ) {
                    Ok(response) => response,
                    Err(err) => conversion_error_response(err),
                };
            }
            Err(err) => {
                state
                    .resilience
                    .circuits
                    .record_failure(&circuit_key, err.clone());
                warn!(
                    "upstream request failed request_id={} provider={} error={}",
                    ctx.req_id, provider.name, err
                );
                fo.last_error = Some(err);
                fo.attempt += 1;
                continue;
            }
        }
    }

    upstream_error_response(
        &fo.last_error
            .unwrap_or_else(|| "all providers failed".into()),
    )
}

fn try_queue_rectified_retry(
    fo: &mut Failover,
    ctx: &mut RequestContext,
    provider_name: &str,
    error_text: &str,
    original_outbound: &[u8],
    url: &str,
    upstream_headers: &[(String, String)],
) -> bool {
    if !crate::resilience::should_rectify_thinking_signature(error_text) {
        return false;
    }
    let Some((patched, res)) =
        crate::resilience::thinking_rectifier::rectify_anthropic_bytes(original_outbound)
    else {
        return false;
    };
    info!(
        "thinking signature rectifier applied request_id={} provider={} removed_thinking={} removed_redacted={} removed_sig={}",
        ctx.req_id,
        provider_name,
        res.removed_thinking_blocks,
        res.removed_redacted_thinking_blocks,
        res.removed_signature_fields
    );
    fo.rectified_attempt = Some(fo.attempt);
    fo.rectified_retry = Some(RectifiedRetry {
        body: patched,
        url: url.to_string(),
        upstream_headers: upstream_headers.to_vec(),
    });
    if let Some(ref mut log_ctx) = ctx.log_ctx {
        log_ctx.rectified = true;
    }
    true
}

fn build_stream_hooks(
    state: &AppState,
    key: crate::resilience::CircuitKey,
    permit: crate::resilience::CircuitPermit,
    response_format: Format,
    session_id: Option<String>,
) -> crate::proxy::StreamHooks {
    let on_raw_block: Option<Box<dyn Fn(&str) + Send + 'static>> =
        if response_format == Format::Gemini {
            let shadow = Arc::clone(&state.resilience.gemini_shadow);
            Some(Box::new(move |block: &str| {
                shadow.capture_gemini_sse_block(block, session_id.as_deref());
            }))
        } else {
            None
        };
    let circuits = Arc::clone(&state.resilience.circuits);
    let on_complete: Box<dyn FnOnce(Result<(), String>) + Send + 'static> =
        Box::new(move |outcome| match outcome {
            Ok(()) => circuits.record_success(&key),
            Err(reason) => circuits.record_failure(&key, reason),
        });
    crate::proxy::StreamHooks {
        on_raw_block,
        on_complete: Some(on_complete),
        guard: Some(Box::new(permit)),
    }
}

fn record_status_outcome(
    circuits: &crate::resilience::CircuitRegistry,
    key: &crate::resilience::CircuitKey,
    status: StatusCode,
    retry_after: Option<u64>,
) {
    if status.is_success() {
        circuits.record_success(key);
    } else if status == StatusCode::TOO_MANY_REQUESTS {
        circuits.record_rate_limit(key, retry_after, format!("HTTP {}", status.as_u16()));
    } else if status.is_server_error() || status.as_u16() == 529 {
        circuits.record_failure(key, format!("HTTP {}", status.as_u16()));
    }
}
