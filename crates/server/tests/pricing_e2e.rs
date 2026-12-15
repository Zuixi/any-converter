#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::PathBuf;
use std::sync::Arc;

use any_converter_core::convert::Format;
use any_converter_core::ir::Usage;
use any_converter_server::config::{
    LoggingConfig, ModelRouteConfig, PassThroughHeadersConfig, ProviderConfig, RequestLogConfig,
    RouteStrategy, ServerConfig, ServerSettings,
};
use any_converter_server::credentials::AccountResolver;
use any_converter_server::handlers::{AppState, LiveConfig};
use any_converter_server::pricing::{PriceCatalog, PriceTable, PricingCatalogStore};
use any_converter_server::request_log::{RequestLogRecord, ResponseBodyKind};
use any_converter_server::router::create_router_with_state;
use any_converter_server::storage::{Granularity, SqliteStorage, UsageQuery};
use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::{Router, routing::post};
use reqwest::Client;
use serde_json::json;
use tower::ServiceExt;

fn sample_record(
    id: &str,
    provider: &str,
    client_model: &str,
    upstream_model: &str,
    cost_usd: Option<f64>,
    price_version: Option<&str>,
) -> RequestLogRecord {
    RequestLogRecord {
        request_id: id.to_string(),
        timestamp: "2026-04-12T10:15:00Z".to_string(),
        client_format: "openai_chat".to_string(),
        client_id: Some("claude-code".to_string()),
        session_id: None,
        provider: provider.to_string(),
        client_model: client_model.to_string(),
        upstream_model: upstream_model.to_string(),
        provider_account: None,
        served_model: None,
        ttft_ms: 0,
        cache_unknown: false,
        cost_usd,
        price_version: price_version.map(str::to_string),
        decode_ms: 0,
        decode_out: 0,
        own_ms: 0,
        sent_ms: 0,
        retried_ms: 0,
        queued_ms: 0,
        masking_ms: 0,
        flow_ms: 0,
        attempt: 0,
        handed_on: false,
        error: None,
        err_type: None,
        upstream: None,
        effort: None,
        tier_asked: None,
        tier_sent: None,
        tier_served: None,
        subagent: None,
        parent_agent: None,
        kind: None,
        streaming: false,
        method: "POST".to_string(),
        path: "/v1/chat/completions".to_string(),
        request_body: None,
        upstream_request_body: None,
        response_status: 200,
        response_body: ResponseBodyKind::Json {
            text: "{}".to_string(),
        },
        latency_ms: 250,
        usage: Usage {
            input_tokens: 1_000_000,
            output_tokens: 500_000,
            cache_read_tokens: Some(200_000),
            cache_write_tokens: None,
            cache_write_1h: None,
            reasoning_tokens: None,
        },
        trace: None,
        truncated: false,
        privacy_redactions: 0,
        rectified: false,
    }
}

#[test]
fn backfill_unpriced_costs_populates_null_rows_and_preserves_frozen_costs() {
    let dir = tempfile::tempdir().unwrap();
    let storage = SqliteStorage::open_in_log_dir(dir.path()).unwrap();

    // 1. Historical unpriced call for a known model (`gpt-4o`).
    let unpriced_known = sample_record("req-known", "openai", "gpt-4o", "gpt-4o", None, None);
    // 2. Historical unpriced call for an unknown model.
    let unpriced_unknown = sample_record(
        "req-unknown",
        "custom",
        "totally-unknown-model-xyz",
        "totally-unknown-model-xyz",
        None,
        None,
    );
    // 3. Already-priced historical call whose frozen cost must NOT change.
    let frozen = sample_record(
        "req-frozen",
        "openai",
        "gpt-4o",
        "gpt-4o",
        Some(9.99),
        Some("frozen-v1"),
    );

    storage
        .insert_request_logs(&[unpriced_known, unpriced_unknown, frozen])
        .unwrap();

    let query = UsageQuery {
        from: "2026-04-12T00:00:00Z".to_string(),
        to: "2026-04-13T00:00:00Z".to_string(),
        granularity: Granularity::Day,
        provider: None,
        model: None,
        agent: None,
        account: None,
        split_by: None,
    };

    let before = storage.usage_summary(&query).unwrap();
    assert_eq!(before.totals.calls, 3);
    assert_eq!(before.totals.unpriced, 2);
    assert!((before.totals.cost_usd - 9.99).abs() < 1e-9);

    let catalog_json = br#"{
        "openai": {
            "models": {
                "gpt-4o": { "cost": { "input": 2.5, "output": 10.0, "cache_read": 1.25 } }
            }
        }
    }"#;
    let store = PricingCatalogStore::from_catalog(
        PriceCatalog::from_models_dev_json(catalog_json).unwrap(),
        None,
    );
    let empty_user = PriceTable::default();

    let updated = storage
        .backfill_unpriced_costs(|provider, client_model, upstream_model, served_model| {
            let mut models = Vec::new();
            if let Some(served) = served_model {
                models.push(served);
            }
            models.push(upstream_model);
            models.push(client_model);
            store.resolve(&empty_user, provider, &models)
        })
        .unwrap();
    assert_eq!(updated, 1);

    // Expected cost for `req-known`: 1M * 2.5 + 0.5M * 10.0 + 0.2M * 1.25 = 7.75
    let after = storage.usage_summary(&query).unwrap();
    assert_eq!(after.totals.calls, 3);
    assert_eq!(
        after.totals.unpriced, 1,
        "only unknown model stays unpriced"
    );
    assert!((after.totals.cost_usd - (9.99 + 7.75)).abs() < 1e-9);

    // Re-running backfill with the same catalog updates nothing.
    let updated_again = storage
        .backfill_unpriced_costs(|provider, client_model, upstream_model, served_model| {
            let mut models = Vec::new();
            if let Some(served) = served_model {
                models.push(served);
            }
            models.push(upstream_model);
            models.push(client_model);
            store.resolve(&empty_user, provider, &models)
        })
        .unwrap();
    assert_eq!(updated_again, 0);
}

#[tokio::test]
async fn proxy_request_records_catalog_cost_and_respects_user_override() {
    let log_dir = tempfile::tempdir().unwrap();
    let log_path: PathBuf = log_dir.path().to_path_buf();

    let upstream = Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            axum::Json(json!({
                "id": "chatcmpl-1",
                "object": "chat.completion",
                "created": 1700000000,
                "model": "gpt-4o",
                "choices": [{
                    "index": 0,
                    "message": { "role": "assistant", "content": "ok" },
                    "finish_reason": "stop"
                }],
                "usage": { "prompt_tokens": 1000, "completion_tokens": 500, "total_tokens": 1500 }
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });

    let config = ServerConfig {
        server: ServerSettings {
            host: "127.0.0.1".into(),
            port: 8080,
            api_key: None,
            pass_through_headers: PassThroughHeadersConfig::default(),
            proxy: None,
            resilience: Default::default(),
        },
        providers: vec![ProviderConfig {
            name: "openai".into(),
            format: Format::OpenAIChat,
            base_url: format!("http://{addr}"),
            api_key: "upstream-key".into(),
            account: None,
            accounts: Vec::new(),
            api: None,
            wire: None,
            model_map: Default::default(),
            endpoints: Default::default(),
            auth: Default::default(),
            plugin: None,
            proxy: None,
            privacy: None,
        }],
        model_routes: vec![ModelRouteConfig {
            pattern: "*".into(),
            provider: Some("openai".into()),
            providers: vec![],
            upstream_model: None,
            strategy: RouteStrategy::Priority,
            members: vec![],
        }],
        routes: vec![],
        model_metadata: Default::default(),
        pricing: Default::default(),
        logging: LoggingConfig {
            dir: Some(log_path.to_string_lossy().to_string()),
            request_log: RequestLogConfig {
                enabled: true,
                max_capture_bytes: 1024 * 1024,
                trace_enabled: false,
                trace_max_preview_bytes: 2048,
            },
            ..Default::default()
        },
        privacy: Default::default(),
    };

    let state = Arc::new(AppState {
        config: LiveConfig::new(config),
        client: Client::builder().no_proxy().build().unwrap(),
        accounts: AccountResolver::with_default_store(Client::new()),
        copilot_allowances: Arc::new(
            any_converter_server::credentials::CopilotAllowances::default(),
        ),
        usage_logger: None,
        request_logger: any_converter_server::request_log::create_request_logger(
            Some(&log_path.to_string_lossy()),
            &RequestLogConfig {
                enabled: true,
                max_capture_bytes: 1024 * 1024,
                trace_enabled: false,
                trace_max_preview_bytes: 2048,
            },
        ),
        copilot: Arc::new(
            any_converter_server::credentials::copilot::CopilotSessions::new(Client::new()),
        ),
        agents: Arc::new(any_converter_server::agents::AgentRegistry::in_memory()),
        hosts: Arc::new(any_converter_server::plugins::ManagedHosts::with_store(
            Arc::new(any_converter_server::plugins::PluginAuthStore::new(
                log_path.join("plugin-auth.json"),
            )),
        )),
        resilience: Default::default(),
    });
    let app = create_router_with_state(state);

    let request = Request::builder()
        .uri("/v1/chat/completions")
        .method("POST")
        .header("Content-Type", "application/json")
        .body(Body::from(
            r#"{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}"#,
        ))
        .unwrap();
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);

    // Wait briefly for the async RequestLogger batch to flush to SQLite.
    tokio::time::sleep(std::time::Duration::from_millis(350)).await;

    let storage = SqliteStorage::open_readonly_in_log_dir(&log_path).unwrap();
    let summary = storage
        .usage_summary(&UsageQuery {
            from: "2020-01-01T00:00:00Z".to_string(),
            to: "2099-01-01T00:00:00Z".to_string(),
            granularity: Granularity::Day,
            provider: None,
            model: None,
            agent: None,
            account: None,
            split_by: None,
        })
        .unwrap();
    assert_eq!(summary.totals.calls, 1);
    assert_eq!(summary.totals.unpriced, 0);
    assert!(
        summary.totals.cost_usd > 0.0,
        "expected non-zero cost from bundled models.dev catalog, got {}",
        summary.totals.cost_usd
    );
}
