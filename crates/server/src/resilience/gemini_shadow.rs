//! Bounded in-memory shadow cache for Gemini `thoughtSignature` values.
//!
//! Gemini thinking models sign tool-call parts with `thoughtSignature` and
//! reject subsequent turns if that signature is omitted. Non-Gemini clients
//! (Claude Code, OpenAI Chat/Responses) do not preserve Gemini signatures
//! across turns, so the proxy captures them on response and re-injects them on
//! replay into Gemini / Code Assist requests.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use any_converter_core::sse::{is_openai_done, parse_sse_block};
use serde_json::Value;
use sha2::{Digest, Sha256};

const MAX_ENTRIES: usize = 1024;
const ENTRY_TTL: Duration = Duration::from_secs(60 * 60);
/// Shorter TTL for unscoped `(name, args)` fingerprints when no session id is
/// present, limiting cross-session collision risk.
const UNSCOPED_FINGERPRINT_TTL: Duration = Duration::from_secs(5 * 60);

struct CacheEntry {
    signature: String,
    stored_at: Instant,
}

#[derive(Default)]
struct ShadowInner {
    by_call_id: HashMap<String, CacheEntry>,
    by_fingerprint: HashMap<String, CacheEntry>,
}

/// Process-local shadow store for Gemini `thoughtSignature` replay.
#[derive(Default)]
pub struct GeminiShadowCache {
    inner: Mutex<ShadowInner>,
}

impl GeminiShadowCache {
    fn lock_inner(&self) -> std::sync::MutexGuard<'_, ShadowInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn record(
        &self,
        scope: Option<&str>,
        call_id: Option<&str>,
        name: &str,
        args: &Value,
        signature: &str,
    ) {
        if signature.is_empty() {
            return;
        }
        let now = Instant::now();
        let mut inner = self.lock_inner();
        prune_map(&mut inner.by_call_id, now, ENTRY_TTL);
        prune_map(&mut inner.by_fingerprint, now, ENTRY_TTL);

        if let Some(id) = call_id.filter(|s| !s.is_empty()) {
            inner.by_call_id.insert(
                id.to_string(),
                CacheEntry {
                    signature: signature.to_string(),
                    stored_at: now,
                },
            );
        }
        let fp = call_fingerprint(scope, name, args);
        inner.by_fingerprint.insert(
            fp,
            CacheEntry {
                signature: signature.to_string(),
                stored_at: now,
            },
        );
    }

    fn lookup(
        &self,
        scope: Option<&str>,
        call_id: Option<&str>,
        name: &str,
        args: &Value,
    ) -> Option<String> {
        let now = Instant::now();
        let inner = self.lock_inner();
        if let Some(id) = call_id.filter(|s| !s.is_empty()) {
            if let Some(entry) = inner.by_call_id.get(id) {
                if now.saturating_duration_since(entry.stored_at) <= ENTRY_TTL {
                    return Some(entry.signature.clone());
                }
            }
        }
        let ttl = if scope.is_some() {
            ENTRY_TTL
        } else {
            UNSCOPED_FINGERPRINT_TTL
        };
        let fp = call_fingerprint(scope, name, args);
        inner.by_fingerprint.get(&fp).and_then(|entry| {
            (now.saturating_duration_since(entry.stored_at) <= ttl)
                .then(|| entry.signature.clone())
        })
    }

    /// Extract any `functionCall` + `thoughtSignature` pairs from one raw SSE
    /// block emitted by a Gemini (or Code Assist) upstream.
    pub fn capture_gemini_sse_block(&self, block: &str, scope: Option<&str>) {
        if let Some(event) = parse_sse_block(block) {
            if !event.data.is_empty() && !is_openai_done(&event.data) {
                self.capture_gemini_payload(event.data.as_bytes(), scope);
            }
        }
    }

    /// Extract any `functionCall` + `thoughtSignature` pairs from a Gemini (or
    /// Code Assist-unwrapped) JSON response payload or SSE chunk JSON.
    pub fn capture_gemini_payload(&self, json_bytes: &[u8], scope: Option<&str>) {
        let Ok(value) = serde_json::from_slice::<Value>(json_bytes) else {
            return;
        };
        let root = value.get("response").unwrap_or(&value);
        let Some(candidates) = root.get("candidates").and_then(Value::as_array) else {
            return;
        };
        for candidate in candidates {
            let Some(parts) = candidate
                .get("content")
                .and_then(|c| c.get("parts"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            for part in parts {
                let Some(sig) = part.get("thoughtSignature").and_then(Value::as_str) else {
                    continue;
                };
                if let Some(fc) = part.get("functionCall") {
                    let name = fc.get("name").and_then(Value::as_str).unwrap_or_default();
                    let id = fc.get("id").and_then(Value::as_str);
                    let args = fc.get("args").unwrap_or(&Value::Null);
                    self.record(scope, id, name, args, sig);
                }
            }
        }
    }

    /// Re-inject cached `thoughtSignature` fields into a Gemini (or Code Assist
    /// envelope) request body whenever a model `functionCall` part lacks one.
    /// Returns `Some(updated_bytes)` only when at least one signature was injected.
    pub fn inject_into_gemini_request(
        &self,
        json_bytes: &[u8],
        scope: Option<&str>,
    ) -> Option<Vec<u8>> {
        let mut value: Value = serde_json::from_slice(json_bytes).ok()?;
        let mut injected = false;

        let target = if value.get("request").is_some() {
            value.get_mut("request")?
        } else {
            &mut value
        };

        let contents = target.get_mut("contents")?.as_array_mut()?;
        for turn in contents.iter_mut() {
            if turn.get("role").and_then(Value::as_str) != Some("model") {
                continue;
            }
            let Some(parts) = turn.get_mut("parts").and_then(Value::as_array_mut) else {
                continue;
            };
            for part in parts.iter_mut() {
                if part.get("thoughtSignature").is_some() {
                    continue;
                }
                let Some(fc) = part.get("functionCall") else {
                    continue;
                };
                let name = fc.get("name").and_then(Value::as_str).unwrap_or_default();
                let id = fc.get("id").and_then(Value::as_str);
                let args = fc.get("args").unwrap_or(&Value::Null);
                if let Some(sig) = self.lookup(scope, id, name, args) {
                    if let Some(obj) = part.as_object_mut() {
                        obj.insert("thoughtSignature".to_string(), Value::String(sig));
                        injected = true;
                    }
                }
            }
        }

        if !injected {
            return None;
        }
        serde_json::to_vec(&value).ok()
    }
}

fn call_fingerprint(scope: Option<&str>, name: &str, args: &Value) -> String {
    let mut hasher = Sha256::new();
    if let Some(s) = scope {
        hasher.update(s.as_bytes());
    }
    hasher.update(b"\x1f");
    hasher.update(name.as_bytes());
    hasher.update(b":");
    if let Ok(encoded) = serde_json::to_vec(args) {
        hasher.update(&encoded);
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn prune_map(map: &mut HashMap<String, CacheEntry>, now: Instant, ttl: Duration) {
    if map.len() < MAX_ENTRIES {
        return;
    }
    map.retain(|_, entry| now.saturating_duration_since(entry.stored_at) <= ttl);
    if map.len() >= MAX_ENTRIES {
        // Evict the oldest half to keep bounded memory without sorting on every insert.
        let mut ages: Vec<(String, Instant)> = map
            .iter()
            .map(|(k, v)| (k.clone(), v.stored_at))
            .collect();
        ages.sort_by_key(|(_, ts)| *ts);
        let drop_count = ages.len() / 2;
        for (key, _) in ages.into_iter().take(drop_count) {
            map.remove(&key);
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use serde_json::json;

    use super::*;

    #[test]
    fn captures_from_response_and_reinjects_into_next_turn() {
        let cache = GeminiShadowCache::default();
        let response = serde_json::to_vec(&json!({
            "candidates": [{
                "content": {
                    "role": "model",
                    "parts": [{
                        "functionCall": {
                            "id": "call_1",
                            "name": "read_file",
                            "args": { "path": "Cargo.toml" }
                        },
                        "thoughtSignature": "sig-xyz-123"
                    }]
                }
            }]
        }))
        .unwrap();

        cache.capture_gemini_payload(&response, Some("sess-a"));

        // Next turn in the same session arrives without thoughtSignature
        // (and even without call id — scoped fingerprint matches).
        let request = serde_json::to_vec(&json!({
            "contents": [{
                "role": "model",
                "parts": [{
                    "functionCall": {
                        "name": "read_file",
                        "args": { "path": "Cargo.toml" }
                    }
                }]
            }]
        }))
        .unwrap();

        let patched = cache
            .inject_into_gemini_request(&request, Some("sess-a"))
            .unwrap();
        let parsed: Value = serde_json::from_slice(&patched).unwrap();
        assert_eq!(
            parsed["contents"][0]["parts"][0]["thoughtSignature"],
            "sig-xyz-123"
        );

        // A different session issuing the same tool+args must NOT receive
        // sess-a's signature.
        assert!(
            cache
                .inject_into_gemini_request(&request, Some("sess-b"))
                .is_none()
        );
    }
}
