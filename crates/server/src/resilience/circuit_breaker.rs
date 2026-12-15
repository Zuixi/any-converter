//! Per-(provider, account) three-state circuit breaker with short 429 cooldown,
//! RAII HalfOpen probe slot guards, and graceful all-open fallback probing.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::ResilienceConfig;

/// Identifies one upstream target: either a bare provider or one seat inside a
/// multi-account provider pool.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CircuitKey {
    pub provider: String,
    pub account: Option<String>,
}

impl CircuitKey {
    pub fn new(provider: impl Into<String>, account: Option<String>) -> Self {
        Self {
            provider: provider.into(),
            account,
        }
    }

    /// Wire identifier used in admin snapshots, reset requests, and logs.
    pub fn id(&self) -> String {
        match &self.account {
            Some(account) => format!("{}::{account}", self.provider),
            None => self.provider.clone(),
        }
    }
}

/// Public state label serialized on the admin API.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CircuitStateKind {
    Closed,
    Cooldown,
    Open,
    HalfOpen,
}

/// Read-only view of one circuit entry for the UI / tray / admin status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CircuitSnapshot {
    pub id: String,
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    pub state: CircuitStateKind,
    pub consecutive_failures: u32,
    pub remaining_secs: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone)]
enum BreakerPhase {
    Closed,
    /// Short rate-limit backoff (HTTP 429): avoids tripping the full 60s open
    /// circuit while still letting healthy peers take the request.
    Cooldown {
        started_at: Instant,
        until: Instant,
        reason: Option<String>,
    },
    /// Opened after `failure_threshold` consecutive 5xx / transport / timeout failures.
    Open {
        opened_at: Instant,
        until: Instant,
        reason: Option<String>,
    },
    /// Probing recovery. Concurrent probes are bounded via `half_open_slots`.
    HalfOpen {
        round: u32,
        consecutive_successes: u32,
        reason: Option<String>,
    },
}

struct BreakerInner {
    phase: BreakerPhase,
    consecutive_failures: u32,
}

pub struct CircuitBreaker {
    key: CircuitKey,
    inner: Mutex<BreakerInner>,
    /// High 32 bits = HalfOpen round; low 32 bits = in-flight probe count.
    /// Packing both in one atomic ensures a late Drop from an older round
    /// never releases a permit belonging to the current round.
    half_open_slots: AtomicU64,
}

/// Holds a HalfOpen probe permit and releases it automatically on Drop, so a
/// cancelled request, client disconnect, or panic can never wedge the breaker.
pub struct HalfOpenPermitGuard {
    breaker: Arc<CircuitBreaker>,
    round: u32,
}

impl Drop for HalfOpenPermitGuard {
    fn drop(&mut self) {
        self.breaker.release_half_open_slot(self.round);
    }
}

/// Handle returned when a target is permitted to serve a request.
pub struct CircuitPermit {
    pub key: CircuitKey,
    pub used_half_open_permit: bool,
    pub fallback_probe: bool,
    _guard: Option<HalfOpenPermitGuard>,
}

fn pack_slots(round: u32, in_flight: u32) -> u64 {
    (u64::from(round) << 32) | u64::from(in_flight)
}

fn unpack_slots(packed: u64) -> (u32, u32) {
    ((packed >> 32) as u32, packed as u32)
}

impl CircuitBreaker {
    fn new(key: CircuitKey) -> Self {
        Self {
            key,
            inner: Mutex::new(BreakerInner {
                phase: BreakerPhase::Closed,
                consecutive_failures: 0,
            }),
            half_open_slots: AtomicU64::new(0),
        }
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, BreakerInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn advance_round(&self) -> u32 {
        let mut current = self.half_open_slots.load(Ordering::Acquire);
        loop {
            let (round, _) = unpack_slots(current);
            let next_round = round.wrapping_add(1).max(1);
            let next = pack_slots(next_round, 0);
            match self.half_open_slots.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return next_round,
                Err(observed) => current = observed,
            }
        }
    }

    fn try_acquire_half_open_slot(&self, expected_round: u32, max_probes: u32) -> bool {
        let limit = max_probes.max(1);
        let mut current = self.half_open_slots.load(Ordering::Acquire);
        loop {
            let (round, in_flight) = unpack_slots(current);
            if round != expected_round || in_flight >= limit {
                return false;
            }
            let next = pack_slots(round, in_flight + 1);
            match self.half_open_slots.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return true,
                Err(observed) => current = observed,
            }
        }
    }

    fn release_half_open_slot(&self, expected_round: u32) {
        let mut current = self.half_open_slots.load(Ordering::Acquire);
        loop {
            let (round, in_flight) = unpack_slots(current);
            if round != expected_round || in_flight == 0 {
                return;
            }
            let next = pack_slots(round, in_flight - 1);
            match self.half_open_slots.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return,
                Err(observed) => current = observed,
            }
        }
    }

    /// Availability check at `now`. Transitions expired Open/Cooldown entries.
    fn is_available_at(&self, now: Instant) -> bool {
        let mut inner = self.lock_inner();
        match &inner.phase {
            BreakerPhase::Closed | BreakerPhase::HalfOpen { .. } => true,
            BreakerPhase::Cooldown { until, .. } => {
                if now >= *until {
                    inner.phase = BreakerPhase::Closed;
                    true
                } else {
                    false
                }
            }
            BreakerPhase::Open { until, reason, .. } => {
                if now >= *until {
                    let round = self.advance_round();
                    let reason = reason.clone();
                    inner.phase = BreakerPhase::HalfOpen {
                        round,
                        consecutive_successes: 0,
                        reason,
                    };
                    true
                } else {
                    false
                }
            }
        }
    }

    /// Earliest instant at which this target opened / cooled down, used to pick
    /// the oldest target as a single fallback probe when every target is open.
    fn blocked_since(&self) -> Option<Instant> {
        let inner = self.lock_inner();
        match inner.phase {
            BreakerPhase::Open { opened_at, .. } => Some(opened_at),
            BreakerPhase::Cooldown { started_at, .. } => Some(started_at),
            BreakerPhase::Closed | BreakerPhase::HalfOpen { .. } => None,
        }
    }

    fn acquire_permit(
        self: &Arc<Self>,
        now: Instant,
        max_probes: u32,
        force_fallback: bool,
    ) -> Option<CircuitPermit> {
        let mut inner = self.lock_inner();
        match &inner.phase {
            BreakerPhase::Closed => Some(CircuitPermit {
                key: self.key.clone(),
                used_half_open_permit: false,
                fallback_probe: false,
                _guard: None,
            }),
            BreakerPhase::Cooldown { until, .. } => {
                if now >= *until {
                    inner.phase = BreakerPhase::Closed;
                    Some(CircuitPermit {
                        key: self.key.clone(),
                        used_half_open_permit: false,
                        fallback_probe: false,
                        _guard: None,
                    })
                } else if force_fallback {
                    Some(CircuitPermit {
                        key: self.key.clone(),
                        used_half_open_permit: false,
                        fallback_probe: true,
                        _guard: None,
                    })
                } else {
                    None
                }
            }
            BreakerPhase::Open { until, reason, .. } => {
                if now >= *until {
                    let round = self.advance_round();
                    let reason = reason.clone();
                    inner.phase = BreakerPhase::HalfOpen {
                        round,
                        consecutive_successes: 0,
                        reason,
                    };
                    drop(inner);
                    if self.try_acquire_half_open_slot(round, max_probes) {
                        Some(CircuitPermit {
                            key: self.key.clone(),
                            used_half_open_permit: true,
                            fallback_probe: false,
                            _guard: Some(HalfOpenPermitGuard {
                                breaker: Arc::clone(self),
                                round,
                            }),
                        })
                    } else {
                        None
                    }
                } else if force_fallback {
                    Some(CircuitPermit {
                        key: self.key.clone(),
                        used_half_open_permit: false,
                        fallback_probe: true,
                        _guard: None,
                    })
                } else {
                    None
                }
            }
            BreakerPhase::HalfOpen { round, .. } => {
                let round = *round;
                drop(inner);
                if self.try_acquire_half_open_slot(round, max_probes) {
                    Some(CircuitPermit {
                        key: self.key.clone(),
                        used_half_open_permit: true,
                        fallback_probe: false,
                        _guard: Some(HalfOpenPermitGuard {
                            breaker: Arc::clone(self),
                            round,
                        }),
                    })
                } else if force_fallback {
                    Some(CircuitPermit {
                        key: self.key.clone(),
                        used_half_open_permit: false,
                        fallback_probe: true,
                        _guard: None,
                    })
                } else {
                    None
                }
            }
        }
    }

    fn record_success(&self, config: &ResilienceConfig) {
        let mut inner = self.lock_inner();
        inner.consecutive_failures = 0;
        let threshold = config.success_threshold.max(1);
        match &mut inner.phase {
            BreakerPhase::Closed => {}
            BreakerPhase::Cooldown { .. } | BreakerPhase::Open { .. } => {
                // A fallback probe succeeded while open/cooling: recover right away.
                inner.phase = BreakerPhase::Closed;
            }
            BreakerPhase::HalfOpen {
                consecutive_successes,
                ..
            } => {
                *consecutive_successes = consecutive_successes.saturating_add(1);
                if *consecutive_successes >= threshold {
                    inner.phase = BreakerPhase::Closed;
                    let _ = self.advance_round();
                }
            }
        }
    }

    fn record_failure(&self, now: Instant, config: &ResilienceConfig, reason: Option<String>) {
        let mut inner = self.lock_inner();
        inner.consecutive_failures = inner.consecutive_failures.saturating_add(1);
        let threshold = config.failure_threshold.max(1);
        let open_duration = config.open_timeout();
        match &inner.phase {
            BreakerPhase::HalfOpen { .. } => {
                let _ = self.advance_round();
                inner.phase = BreakerPhase::Open {
                    opened_at: now,
                    until: now + open_duration,
                    reason,
                };
            }
            BreakerPhase::Closed | BreakerPhase::Cooldown { .. } => {
                if inner.consecutive_failures >= threshold {
                    inner.phase = BreakerPhase::Open {
                        opened_at: now,
                        until: now + open_duration,
                        reason,
                    };
                }
            }
            BreakerPhase::Open { .. } => {
                // A fallback probe failed again: refresh the cooldown window.
                inner.phase = BreakerPhase::Open {
                    opened_at: now,
                    until: now + open_duration,
                    reason,
                };
            }
        }
    }

    fn record_rate_limit(&self, now: Instant, cooldown: Duration, reason: Option<String>) {
        let mut inner = self.lock_inner();
        match &inner.phase {
            BreakerPhase::Open { .. } => {
                // Keep Open state; do not downgrade a hard outage to short cooldown.
            }
            BreakerPhase::Closed
            | BreakerPhase::Cooldown { .. }
            | BreakerPhase::HalfOpen { .. } => {
                if matches!(inner.phase, BreakerPhase::HalfOpen { .. }) {
                    let _ = self.advance_round();
                }
                inner.phase = BreakerPhase::Cooldown {
                    started_at: now,
                    until: now + cooldown,
                    reason,
                };
            }
        }
    }

    fn reset(&self) {
        let mut inner = self.lock_inner();
        inner.consecutive_failures = 0;
        inner.phase = BreakerPhase::Closed;
        let _ = self.advance_round();
    }

    fn snapshot_at(&self, now: Instant) -> CircuitSnapshot {
        let mut inner = self.lock_inner();
        // Lazily advance expired timers before reporting so the UI never shows 0s Open.
        match &inner.phase {
            BreakerPhase::Cooldown { until, .. } if now >= *until => {
                inner.phase = BreakerPhase::Closed;
            }
            BreakerPhase::Open { until, reason, .. } if now >= *until => {
                let round = self.advance_round();
                let reason = reason.clone();
                inner.phase = BreakerPhase::HalfOpen {
                    round,
                    consecutive_successes: 0,
                    reason,
                };
            }
            _ => {}
        }

        let (state, remaining_secs, reason) = match &inner.phase {
            BreakerPhase::Closed => (CircuitStateKind::Closed, 0, None),
            BreakerPhase::Cooldown { until, reason, .. } => (
                CircuitStateKind::Cooldown,
                until.saturating_duration_since(now).as_secs().max(1),
                reason.clone(),
            ),
            BreakerPhase::Open { until, reason, .. } => (
                CircuitStateKind::Open,
                until.saturating_duration_since(now).as_secs().max(1),
                reason.clone(),
            ),
            BreakerPhase::HalfOpen { reason, .. } => {
                (CircuitStateKind::HalfOpen, 0, reason.clone())
            }
        };

        CircuitSnapshot {
            id: self.key.id(),
            provider: self.key.provider.clone(),
            account: self.key.account.clone(),
            state,
            consecutive_failures: inner.consecutive_failures,
            remaining_secs,
            reason,
        }
    }
}

/// Process-wide map of circuit breakers keyed by `(provider, account)`.
pub struct CircuitRegistry {
    config: RwLock<ResilienceConfig>,
    breakers: RwLock<HashMap<CircuitKey, Arc<CircuitBreaker>>>,
}

impl Default for CircuitRegistry {
    fn default() -> Self {
        Self::new(ResilienceConfig::default())
    }
}

impl CircuitRegistry {
    pub fn new(config: ResilienceConfig) -> Self {
        Self {
            config: RwLock::new(config),
            breakers: RwLock::new(HashMap::new()),
        }
    }

    pub fn update_config(&self, config: ResilienceConfig) {
        *self
            .config
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = config;
    }

    pub fn config(&self) -> ResilienceConfig {
        self.config
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn get_or_create(&self, key: &CircuitKey) -> Arc<CircuitBreaker> {
        {
            let map = self
                .breakers
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(breaker) = map.get(key) {
                return Arc::clone(breaker);
            }
        }
        let mut map = self
            .breakers
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            map.entry(key.clone())
                .or_insert_with(|| Arc::new(CircuitBreaker::new(key.clone()))),
        )
    }

    /// Filter a candidate list to available indices; if every candidate is
    /// currently Open or in 429 Cooldown, return the single oldest-blocked
    /// candidate index marked as `fallback_probe = true` so single-target
    /// routes are never hard-rejected locally.
    pub fn select_indices(&self, keys: &[CircuitKey]) -> (Vec<usize>, bool) {
        self.select_indices_at(keys, Instant::now())
    }

    fn select_indices_at(&self, keys: &[CircuitKey], now: Instant) -> (Vec<usize>, bool) {
        if keys.is_empty() {
            return (Vec::new(), false);
        }

        let mut available = Vec::with_capacity(keys.len());
        let mut oldest_blocked: Option<(usize, Instant)> = None;

        for (idx, key) in keys.iter().enumerate() {
            let breaker = self.get_or_create(key);
            if breaker.is_available_at(now) {
                available.push(idx);
            } else if let Some(since) = breaker.blocked_since() {
                let replace = match oldest_blocked {
                    None => true,
                    Some((_, prev)) => since < prev,
                };
                if replace {
                    oldest_blocked = Some((idx, since));
                }
            }
        }

        if !available.is_empty() {
            return (available, false);
        }

        let fallback_idx = oldest_blocked.map(|(idx, _)| idx).unwrap_or(0);
        (vec![fallback_idx], true)
    }

    /// Acquire a request permit for `key`. When `force_fallback` is true (all
    /// candidates were blocked), always grants a fallback probe permit.
    pub fn acquire(&self, key: &CircuitKey, force_fallback: bool) -> Option<CircuitPermit> {
        let config = self.config();
        let breaker = self.get_or_create(key);
        breaker.acquire_permit(Instant::now(), config.success_threshold, force_fallback)
    }

    pub fn record_success(&self, key: &CircuitKey) {
        let config = self.config();
        let breaker = self.get_or_create(key);
        breaker.record_success(&config);
    }

    pub fn record_failure(&self, key: &CircuitKey, reason: impl Into<String>) {
        let config = self.config();
        let breaker = self.get_or_create(key);
        breaker.record_failure(Instant::now(), &config, Some(reason.into()));
    }

    pub fn record_rate_limit(
        &self,
        key: &CircuitKey,
        retry_after_secs: Option<u64>,
        reason: impl Into<String>,
    ) {
        let config = self.config();
        let cooldown = config.rate_limit_cooldown(retry_after_secs);
        let breaker = self.get_or_create(key);
        breaker.record_rate_limit(Instant::now(), cooldown, Some(reason.into()));
    }

    /// Current snapshots for all non-closed circuits (or all tracked circuits
    /// when `include_closed` is true), sorted deterministically by id.
    pub fn snapshots(&self, include_closed: bool) -> Vec<CircuitSnapshot> {
        let now = Instant::now();
        let breakers: Vec<Arc<CircuitBreaker>> = {
            let map = self
                .breakers
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            map.values().cloned().collect()
        };
        let mut out: Vec<CircuitSnapshot> = breakers
            .into_iter()
            .map(|b| b.snapshot_at(now))
            .filter(|s| include_closed || s.state != CircuitStateKind::Closed)
            .collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    /// Reset either one target (matching `id` or `provider`) or all targets
    /// when `target` is `None`. Returns the number of breakers reset.
    pub fn reset(&self, target: Option<&str>) -> usize {
        let breakers: Vec<Arc<CircuitBreaker>> = {
            let map = self
                .breakers
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            map.values()
                .filter(|b| match target {
                    None => true,
                    Some(t) => b.key.id() == t || b.key.provider == t,
                })
                .cloned()
                .collect()
        };
        let count = breakers.len();
        for breaker in breakers {
            breaker.reset();
        }
        count
    }
}

/// Parse an HTTP `Retry-After` header (integer delta-seconds only).
pub fn parse_retry_after_secs(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|secs| *secs > 0)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn fast_config() -> ResilienceConfig {
        ResilienceConfig {
            failure_threshold: 2,
            success_threshold: 2,
            open_timeout_secs: 60,
            rate_limit_cooldown_secs: 15,
            ..ResilienceConfig::default()
        }
    }

    #[test]
    fn opens_after_threshold_and_recovers_after_half_open_successes() {
        let reg = CircuitRegistry::new(fast_config());
        let key = CircuitKey::new("openai", None);

        reg.record_failure(&key, "502");
        assert_eq!(reg.snapshots(false).len(), 0);

        reg.record_failure(&key, "503");
        let snaps = reg.snapshots(false);
        assert_eq!(snaps.len(), 1);
        assert_eq!(snaps[0].state, CircuitStateKind::Open);

        // Simulate timeout elapsed.
        let breaker = reg.get_or_create(&key);
        let future = Instant::now() + Duration::from_secs(61);
        assert!(breaker.is_available_at(future));

        let p1 = breaker.acquire_permit(future, 2, false).unwrap();
        assert!(p1.used_half_open_permit);
        reg.record_success(&key);
        drop(p1);
        assert_eq!(reg.snapshots(false)[0].state, CircuitStateKind::HalfOpen);

        let p2 = breaker.acquire_permit(future, 2, false).unwrap();
        reg.record_success(&key);
        drop(p2);
        assert!(reg.snapshots(false).is_empty());
    }

    #[test]
    fn half_open_permit_guard_releases_slot_on_drop_without_record() {
        let reg = CircuitRegistry::new(ResilienceConfig {
            failure_threshold: 1,
            success_threshold: 1,
            open_timeout_secs: 10,
            ..ResilienceConfig::default()
        });
        let key = CircuitKey::new("claude", None);
        reg.record_failure(&key, "timeout");

        let breaker = reg.get_or_create(&key);
        let future = Instant::now() + Duration::from_secs(11);
        let permit = breaker.acquire_permit(future, 1, false).unwrap();
        // Second concurrent probe blocked while first is in flight.
        assert!(breaker.acquire_permit(future, 1, false).is_none());
        // Dropping the permit (e.g. client disconnect) frees the slot.
        drop(permit);
        assert!(breaker.acquire_permit(future, 1, false).is_some());
    }

    #[test]
    fn rate_limit_uses_short_cooldown_and_account_granularity() {
        let reg = CircuitRegistry::new(fast_config());
        let seat_a = CircuitKey::new("gemini", Some("gemini:a@example.com".into()));
        let seat_b = CircuitKey::new("gemini", Some("gemini:b@example.com".into()));

        reg.record_rate_limit(&seat_a, Some(10), "429");
        let (indices, fallback) = reg.select_indices(&[seat_a.clone(), seat_b.clone()]);
        assert!(!fallback);
        assert_eq!(indices, vec![1]);

        let snaps = reg.snapshots(false);
        assert_eq!(snaps.len(), 1);
        assert_eq!(snaps[0].state, CircuitStateKind::Cooldown);
        assert!(snaps[0].remaining_secs <= 10);
    }

    #[test]
    fn all_open_falls_back_to_oldest_blocked_target() {
        let reg = CircuitRegistry::new(ResilienceConfig {
            failure_threshold: 1,
            ..fast_config()
        });
        let k1 = CircuitKey::new("p1", None);
        let k2 = CircuitKey::new("p2", None);

        let t0 = Instant::now();
        let t1 = t0 + Duration::from_secs(5);
        reg.get_or_create(&k2)
            .record_failure(t0, &reg.config(), Some("500".into()));
        reg.get_or_create(&k1)
            .record_failure(t1, &reg.config(), Some("500".into()));

        let (indices, fallback) = reg.select_indices_at(&[k1, k2], t1 + Duration::from_secs(1));
        assert!(fallback);
        // k2 failed earlier (t0 < t1), so k2 is selected as the oldest fallback probe.
        assert_eq!(indices, vec![1]);
    }

    #[test]
    fn reset_by_provider_clears_all_seats() {
        let reg = CircuitRegistry::new(ResilienceConfig {
            failure_threshold: 1,
            ..fast_config()
        });
        let s1 = CircuitKey::new("copilot", Some("copilot:u1".into()));
        let s2 = CircuitKey::new("copilot", Some("copilot:u2".into()));
        let other = CircuitKey::new("openai", None);

        reg.record_failure(&s1, "500");
        reg.record_failure(&s2, "500");
        reg.record_failure(&other, "500");

        assert_eq!(reg.reset(Some("copilot")), 2);
        let remaining = reg.snapshots(false);
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].provider, "openai");
    }
}
