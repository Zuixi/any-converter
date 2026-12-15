//! Proxy resilience primitives: per-target circuit breaker, thinking signature
//! rectifier, and Gemini thoughtSignature shadow cache.

pub mod circuit_breaker;
pub mod gemini_shadow;
pub mod thinking_rectifier;

use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

pub use circuit_breaker::{
    CircuitKey, CircuitPermit, CircuitRegistry, CircuitSnapshot, CircuitStateKind,
};
pub use gemini_shadow::GeminiShadowCache;
pub use thinking_rectifier::{
    RectifyResult, rectify_anthropic_request, should_rectify_thinking_signature,
};

fn default_failure_threshold() -> u32 {
    4
}

fn default_success_threshold() -> u32 {
    2
}

fn default_open_timeout_secs() -> u64 {
    60
}

fn default_rate_limit_cooldown_secs() -> u64 {
    15
}

fn default_streaming_first_byte_timeout_secs() -> u64 {
    90
}

fn default_streaming_idle_timeout_secs() -> u64 {
    120
}

fn default_non_streaming_timeout_secs() -> u64 {
    600
}

fn default_true() -> bool {
    true
}

/// Optional `[server.resilience]` configuration. Every field has a sensible
/// zero-config default so users never need to tune knobs unless they want to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResilienceConfig {
    /// Consecutive 5xx / network / timeout failures before opening the circuit.
    #[serde(default = "default_failure_threshold")]
    pub failure_threshold: u32,
    /// Consecutive HalfOpen successes required to close the circuit again.
    #[serde(default = "default_success_threshold")]
    pub success_threshold: u32,
    /// Seconds an open circuit stays open before allowing a HalfOpen probe.
    #[serde(default = "default_open_timeout_secs")]
    pub open_timeout_secs: u64,
    /// Short cooldown (seconds) after HTTP 429 when upstream omits `Retry-After`.
    #[serde(default = "default_rate_limit_cooldown_secs")]
    pub rate_limit_cooldown_secs: u64,
    /// Timeout waiting for upstream headers / first byte on streaming requests.
    #[serde(default = "default_streaming_first_byte_timeout_secs")]
    pub streaming_first_byte_timeout_secs: u64,
    /// Maximum silence between consecutive SSE chunks on an active stream.
    #[serde(default = "default_streaming_idle_timeout_secs")]
    pub streaming_idle_timeout_secs: u64,
    /// Total timeout for a non-streaming upstream call.
    #[serde(default = "default_non_streaming_timeout_secs")]
    pub non_streaming_timeout_secs: u64,
    /// Automatically strip invalid thinking signatures and retry once on 400.
    #[serde(default = "default_true")]
    pub rectify_thinking_signature: bool,
}

impl Default for ResilienceConfig {
    fn default() -> Self {
        Self {
            failure_threshold: default_failure_threshold(),
            success_threshold: default_success_threshold(),
            open_timeout_secs: default_open_timeout_secs(),
            rate_limit_cooldown_secs: default_rate_limit_cooldown_secs(),
            streaming_first_byte_timeout_secs: default_streaming_first_byte_timeout_secs(),
            streaming_idle_timeout_secs: default_streaming_idle_timeout_secs(),
            non_streaming_timeout_secs: default_non_streaming_timeout_secs(),
            rectify_thinking_signature: default_true(),
        }
    }
}

impl ResilienceConfig {
    pub fn open_timeout(&self) -> Duration {
        Duration::from_secs(self.open_timeout_secs.max(1))
    }

    pub fn rate_limit_cooldown(&self, retry_after_secs: Option<u64>) -> Duration {
        let cap = self
            .open_timeout_secs
            .max(self.rate_limit_cooldown_secs)
            .max(1);
        let secs = retry_after_secs
            .unwrap_or(self.rate_limit_cooldown_secs)
            .clamp(1, cap);
        Duration::from_secs(secs)
    }

    pub fn streaming_first_byte_timeout(&self) -> Duration {
        Duration::from_secs(self.streaming_first_byte_timeout_secs.max(1))
    }

    pub fn streaming_idle_timeout(&self) -> Duration {
        Duration::from_secs(self.streaming_idle_timeout_secs.max(1))
    }

    pub fn non_streaming_timeout(&self) -> Duration {
        Duration::from_secs(self.non_streaming_timeout_secs.max(1))
    }
}

/// Process-local resilience state shared across requests via [`crate::handlers::AppState`].
#[derive(Clone, Default)]
pub struct ResilienceState {
    pub circuits: Arc<CircuitRegistry>,
    pub gemini_shadow: Arc<GeminiShadowCache>,
}

impl ResilienceState {
    pub fn new(config: ResilienceConfig) -> Self {
        Self {
            circuits: Arc::new(CircuitRegistry::new(config)),
            gemini_shadow: Arc::new(GeminiShadowCache::default()),
        }
    }
}
