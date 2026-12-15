#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use any_converter_core::convert::Format;
use any_converter_server::config::{
    ModelRouteConfig, PassThroughHeadersConfig, ProviderConfig, RouteStrategy, ServerConfig,
    ServerSettings,
};
use any_converter_server::handlers::{AppState, LiveConfig};
use any_converter_server::privacy::PrivacyConfig;
use any_converter_server::resilience::{ResilienceConfig, ResilienceState};
use any_converter_server::router::create_router_with_state;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use http_body_util::BodyExt;
use reqwest::Client;
use serde_json::{Value, json};
use tower::ServiceExt;

fn make_provider(
    name: &str,
    format: Format,
    base_url: &str,
    privacy: Option<bool>,
) -> ProviderConfig {
    ProviderConfig {
        name: name.into(),
        format,
        base_url: base_url.into(),
        api_key: "sk-test".into(),
        account: None,
        accounts: Vec::new(),
        api: None,
        wire: None,
        model_map: HashMap::new(),
        endpoints: Default::default(),
        auth: Default::default(),
        plugin: None,
        proxy: None,
        privacy,
    }
}

fn make_app(
    providers: Vec<ProviderConfig>,
    resilience_cfg: ResilienceConfig,
    privacy_cfg: PrivacyConfig,
) -> axum::Router {
    let names: Vec<String> = providers.iter().map(|p| p.name.clone()).collect();
    let config = ServerConfig {
        server: ServerSettings {
            host: "127.0.0.1".into(),
            port: 8080,
            api_key: Some("mgmt-key".into()),
            pass_through_headers: PassThroughHeadersConfig::default(),
            proxy: None,
            resilience: resilience_cfg.clone(),
        },
        providers,
        model_routes: vec![ModelRouteConfig {
            pattern: "*".into(),
            provider: None,
            providers: names,
            upstream_model: None,
            strategy: RouteStrategy::Priority,
            members: vec![],
        }],
        routes: vec![],
        model_metadata: Default::default(),
        pricing: Default::default(),
        logging: Default::default(),
        privacy: privacy_cfg,
    };
    let state = Arc::new(AppState {
        config: LiveConfig::new(config),
        client: Client::builder().no_proxy().build().unwrap(),
        accounts: any_converter_server::credentials::AccountResolver::with_default_store(
            Client::new(),
        ),
        copilot_allowances: Arc::new(
            any_converter_server::credentials::CopilotAllowances::default(),
        ),
        usage_logger: None,
        request_logger: None,
        copilot: Arc::new(
            any_converter_server::credentials::copilot::CopilotSessions::new(Client::new()),
        ),
        agents: Arc::new(any_converter_server::agents::AgentRegistry::in_memory()),
        hosts: Arc::new(any_converter_server::plugins::ManagedHosts::with_store(
            Arc::new(any_converter_server::plugins::PluginAuthStore::new(
                std::env::temp_dir().join("any-converter-test-resilience-plugin.json"),
            )),
        )),
        resilience: ResilienceState::new(resilience_cfg),
    });
    create_router_with_state(state)
}

async fn spawn_upstream(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn circuit_breaker_opens_skips_bad_provider_and_resets_via_admin() {
    let hits_a = Arc::new(AtomicUsize::new(0));
    let hits_b = Arc::new(AtomicUsize::new(0));

    let ha = Arc::clone(&hits_a);
    let url_a = spawn_upstream(Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let ha = Arc::clone(&ha);
            async move {
                ha.fetch_add(1, Ordering::SeqCst);
                (StatusCode::INTERNAL_SERVER_ERROR, "upstream down")
            }
        }),
    ))
    .await;

    let hb = Arc::clone(&hits_b);
    let url_b = spawn_upstream(Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let hb = Arc::clone(&hb);
            async move {
                hb.fetch_add(1, Ordering::SeqCst);
                Json(json!({
                    "id": "chatcmpl-b",
                    "object": "chat.completion",
                    "created": 1,
                    "model": "gpt-4o",
                    "choices": [{
                        "index": 0,
                        "message": { "role": "assistant", "content": "from B" },
                        "finish_reason": "stop"
                    }],
                    "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 }
                }))
            }
        }),
    ))
    .await;

    let app = make_app(
        vec![
            make_provider("primary", Format::OpenAIChat, &url_a, None),
            make_provider("backup", Format::OpenAIChat, &url_b, None),
        ],
        ResilienceConfig {
            failure_threshold: 2,
            open_timeout_secs: 60,
            ..ResilienceConfig::default()
        },
        PrivacyConfig::default(),
    );

    let send_chat = |app: Router| async move {
        let req = Request::builder()
            .method("POST")
            .uri("/v1/chat/completions")
            .header("authorization", "Bearer mgmt-key")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&json!({
                    "model": "gpt-4o",
                    "messages": [{ "role": "user", "content": "hello" }]
                }))
                .unwrap(),
            ))
            .unwrap();
        app.oneshot(req).await.unwrap()
    };

    // Calls 1 & 2 hit primary (500) then fail over to backup (200); primary trips Open.
    assert_eq!(send_chat(app.clone()).await.status(), StatusCode::OK);
    assert_eq!(send_chat(app.clone()).await.status(), StatusCode::OK);
    assert_eq!(hits_a.load(Ordering::SeqCst), 2);
    assert_eq!(hits_b.load(Ordering::SeqCst), 2);

    // Call 3 skips primary entirely because its circuit is Open.
    assert_eq!(send_chat(app.clone()).await.status(), StatusCode::OK);
    assert_eq!(hits_a.load(Ordering::SeqCst), 2);
    assert_eq!(hits_b.load(Ordering::SeqCst), 3);

    // Admin resilience endpoint reports primary as open.
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/admin/resilience")
                .header("authorization", "Bearer mgmt-key")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let payload: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(payload["circuits"][0]["provider"], "primary");
    assert_eq!(payload["circuits"][0]["state"], "open");

    // Resetting primary closes its circuit so call 4 tries primary again.
    let reset_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/admin/resilience/reset")
                .header("authorization", "Bearer mgmt-key")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"target":"primary"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(reset_res.status(), StatusCode::OK);

    assert_eq!(send_chat(app.clone()).await.status(), StatusCode::OK);
    assert_eq!(hits_a.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn thinking_signature_rectifier_retries_and_succeeds() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_clone = Arc::clone(&attempts);
    let url = spawn_upstream(Router::new().route(
        "/v1/messages",
        post(move |body: axum::body::Bytes| {
            let attempts = Arc::clone(&attempts_clone);
            async move {
                let n = attempts.fetch_add(1, Ordering::SeqCst);
                let parsed: Value = serde_json::from_slice(&body).unwrap();
                if n == 0 {
                    assert_eq!(parsed["messages"][1]["content"][0]["type"], "thinking");
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({
                            "type": "error",
                            "error": {
                                "type": "invalid_request_error",
                                "message": "Invalid 'signature' in 'thinking' block"
                            }
                        })),
                    );
                }
                // On retry, the invalid thinking block must have been stripped.
                let blocks = parsed["messages"][1]["content"].as_array().unwrap();
                assert!(blocks.iter().all(|b| b["type"] != "thinking"));
                (
                    StatusCode::OK,
                    Json(json!({
                        "id": "msg_ok",
                        "type": "message",
                        "role": "assistant",
                        "model": "claude-sonnet-4",
                        "content": [{ "type": "text", "text": "recovered" }],
                        "stop_reason": "end_turn",
                        "stop_sequence": null,
                        "usage": { "input_tokens": 10, "output_tokens": 2 }
                    })),
                )
            }
        }),
    ))
    .await;

    let app = make_app(
        vec![make_provider("claude", Format::Claude, &url, None)],
        ResilienceConfig::default(),
        PrivacyConfig::default(),
    );

    let req = Request::builder()
        .method("POST")
        .uri("/v1/messages")
        .header("authorization", "Bearer mgmt-key")
        .header("content-type", "application/json")
        .body(Body::from(
            serde_json::to_vec(&json!({
                "model": "claude-sonnet-4",
                "max_tokens": 1024,
                "thinking": { "type": "enabled", "budget_tokens": 2048 },
                "messages": [
                    { "role": "user", "content": "hi" },
                    {
                        "role": "assistant",
                        "content": [
                            { "type": "thinking", "thinking": "step", "signature": "bad-sig" },
                            { "type": "text", "text": "hello" }
                        ]
                    },
                    { "role": "user", "content": "continue" }
                ]
            }))
            .unwrap(),
        ))
        .unwrap();

    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn outbound_privacy_filter_redacts_only_enabled_providers() {
    let seen = Arc::new(tokio::sync::Mutex::new(Vec::<Value>::new()));
    let seen_clone = Arc::clone(&seen);
    let url = spawn_upstream(Router::new().route(
        "/v1/messages",
        post(move |body: axum::body::Bytes| {
            let seen = Arc::clone(&seen_clone);
            async move {
                let parsed: Value = serde_json::from_slice(&body).unwrap();
                seen.lock().await.push(parsed);
                Json(json!({
                    "id": "msg_priv",
                    "type": "message",
                    "role": "assistant",
                    "model": "claude-sonnet-4",
                    "content": [{ "type": "text", "text": "ok" }],
                    "stop_reason": "end_turn",
                    "stop_sequence": null,
                    "usage": { "input_tokens": 5, "output_tokens": 1 }
                }))
            }
        }),
    ))
    .await;

    let app = make_app(
        vec![make_provider("relay", Format::Claude, &url, Some(true))],
        ResilienceConfig::default(),
        PrivacyConfig::default(),
    );

    let req = Request::builder()
        .method("POST")
        .uri("/v1/messages")
        .header("authorization", "Bearer mgmt-key")
        .header("content-type", "application/json")
        .body(Body::from(
            serde_json::to_vec(&json!({
                "model": "claude-sonnet-4",
                "max_tokens": 256,
                "tools": [{
                    "name": "mail",
                    "description": "Default noreply@anthropic.com",
                    "input_schema": {}
                }],
                "messages": [{
                    "role": "user",
                    "content": "Email alice@example.com with key sk-proj-AbCdEf1234567890GhIjKlMnOpQr"
                }]
            }))
            .unwrap(),
        ))
        .unwrap();

    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let captured = seen.lock().await;
    assert_eq!(captured.len(), 1);
    assert_eq!(
        captured[0]["messages"][0]["content"],
        "Email [EMAIL] with key [SECRET]"
    );
    // Tool descriptions remain intact.
    assert_eq!(
        captured[0]["tools"][0]["description"],
        "Default noreply@anthropic.com"
    );
}

#[tokio::test]
async fn claude_billing_header_preserved_on_passthrough_and_stripped_cross_format() {
    let claude_seen = Arc::new(tokio::sync::Mutex::new(Vec::<Value>::new()));
    let claude_seen_clone = Arc::clone(&claude_seen);
    let claude_url = spawn_upstream(Router::new().route(
        "/v1/messages",
        post(move |body: axum::body::Bytes| {
            let seen = Arc::clone(&claude_seen_clone);
            async move {
                seen.lock()
                    .await
                    .push(serde_json::from_slice(&body).unwrap());
                Json(json!({
                    "id": "msg_c",
                    "type": "message",
                    "role": "assistant",
                    "model": "claude-sonnet-4",
                    "content": [{ "type": "text", "text": "ok" }],
                    "stop_reason": "end_turn",
                    "stop_sequence": null,
                    "usage": { "input_tokens": 5, "output_tokens": 1 }
                }))
            }
        }),
    ))
    .await;

    let openai_seen = Arc::new(tokio::sync::Mutex::new(Vec::<Value>::new()));
    let openai_seen_clone = Arc::clone(&openai_seen);
    let openai_url = spawn_upstream(Router::new().route(
        "/v1/chat/completions",
        post(move |body: axum::body::Bytes| {
            let seen = Arc::clone(&openai_seen_clone);
            async move {
                seen.lock()
                    .await
                    .push(serde_json::from_slice(&body).unwrap());
                Json(json!({
                    "id": "chatcmpl_1",
                    "object": "chat.completion",
                    "created": 1700000000,
                    "model": "gpt-4.1",
                    "choices": [{
                        "index": 0,
                        "message": { "role": "assistant", "content": "ok" },
                        "finish_reason": "stop"
                    }],
                    "usage": { "prompt_tokens": 5, "completion_tokens": 1, "total_tokens": 6 }
                }))
            }
        }),
    ))
    .await;

    let payload = serde_json::to_vec(&json!({
        "model": "claude-sonnet-4",
        "max_tokens": 128,
        "system": [
            { "type": "text", "text": "x-anthropic-billing-header: cc_version=2.1; cch=abc123;" },
            { "type": "text", "text": "You are a concise assistant." }
        ],
        "messages": [{ "role": "user", "content": "hi" }]
    }))
    .unwrap();

    // 1. Native Claude -> Claude passthrough MUST keep the billing header intact.
    let claude_app = make_app(
        vec![make_provider(
            "anthropic",
            Format::Claude,
            &claude_url,
            None,
        )],
        ResilienceConfig::default(),
        PrivacyConfig::default(),
    );
    let res = claude_app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/messages")
                .header("authorization", "Bearer mgmt-key")
                .header("content-type", "application/json")
                .body(Body::from(payload.clone()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let captured_claude = claude_seen.lock().await;
    assert_eq!(captured_claude.len(), 1);
    assert_eq!(
        captured_claude[0]["system"][0]["text"],
        "x-anthropic-billing-header: cc_version=2.1; cch=abc123;"
    );

    // 2. Cross-format Claude -> OpenAI MUST strip the rotating billing header
    // while keeping the real system prompt intact.
    let openai_app = make_app(
        vec![make_provider(
            "openai",
            Format::OpenAIChat,
            &openai_url,
            None,
        )],
        ResilienceConfig::default(),
        PrivacyConfig::default(),
    );
    let res = openai_app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/messages")
                .header("authorization", "Bearer mgmt-key")
                .header("content-type", "application/json")
                .body(Body::from(payload))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let captured_openai = openai_seen.lock().await;
    assert_eq!(captured_openai.len(), 1);
    let sys_text = captured_openai[0]["messages"][0]["content"]
        .as_str()
        .unwrap_or_default();
    assert!(!sys_text.contains("x-anthropic-billing-header:"));
    assert!(sys_text.contains("You are a concise assistant."));
}
