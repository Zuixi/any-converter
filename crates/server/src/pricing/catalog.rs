//! `models.dev` pricing catalog: embedded offline snapshot, atomic local cache,
//! background refresh, and provider/maker price resolution.
//!
//! To refresh the embedded snapshot from models.dev:
//! ```sh
//! curl -fsS https://models.dev/api.json | python3 -c "
//! import gzip, json, sys
//! src = json.load(sys.stdin)
//! slim = {
//!     pid: {'models': {mid: {'cost': m['cost']} for mid, m in sorted(p.get('models', {}).items())
//!                      if isinstance(m, dict) and isinstance(m.get('cost'), dict)}}
//!     for pid, p in sorted(src.items()) if isinstance(p, dict)
//! }
//! slim = {k: v for k, v in slim.items() if v['models']}
//! raw = json.dumps(slim, separators=(',', ':'), sort_keys=True).encode('utf-8')
//! with open('crates/server/data/models_dev_prices.json.gz', 'wb') as out:
//!     with gzip.GzipFile(filename='', mode='wb', fileobj=out, compresslevel=9, mtime=0) as gz:
//!         gz.write(raw)
//! "
//! ```

use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use atomicwrites::{AllowOverwrite, AtomicFile};
use flate2::read::GzDecoder;
use log::{debug, info, warn};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use super::{Price, PriceTable};
use crate::handlers::LiveConfig;
use crate::storage::SqliteStorage;

/// Live models.dev catalog URL.
pub const MODELS_DEV_URL: &str = "https://models.dev/api.json";

/// Environment variable that disables live network catalog refreshes.
pub const DISABLE_SYNC_ENV: &str = "ANY_CONVERTER_DISABLE_PRICING_SYNC";

/// Embedded compact snapshot of `models.dev/api.json` (providers -> models -> cost).
const BUNDLED_CATALOG_GZ: &[u8] = include_bytes!("../../data/models_dev_prices.json.gz");

/// Timestamp of the bundled snapshot (`2026-11-10T10:11:00Z`), used to decide
/// whether an on-disk cache file is newer than the embedded copy.
const BUNDLED_UNIX_SECS: u64 = 1_794_305_460;

/// Refresh the cached catalog once it is older than 24 hours.
const STALE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

/// When an unpriced model is encountered, allow an out-of-band refresh if the
/// last fetch / cache mtime is at least 6 hours old.
const MISSING_AFTER: Duration = Duration::from_secs(6 * 60 * 60);

/// Background check cadence while the gateway runs.
const FRESH_EVERY: Duration = Duration::from_secs(60 * 60);

/// Initial retry backoff after a transient network failure.
const RETRY_FIRST: Duration = Duration::from_secs(2 * 60);

/// HTTP timeout for fetching `models.dev/api.json`.
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

/// Canonical model-maker provider IDs on models.dev, preferred when building
/// the cross-provider fallback index (`by_maker`).
const MAKER_PROVIDERS: &[&str] = &[
    "anthropic",
    "openai",
    "google",
    "deepseek",
    "xai",
    "mistral",
    "cohere",
    "moonshotai",
    "zhipuai",
    "minimax",
    "alibaba",
    "alibaba-cn",
    "xiaomi",
    "stepfun",
    "baichuan",
    "yi",
    "amazon-bedrock",
    "google-vertex",
    "azure",
];

/// Maximum entries cached in a catalog snapshot's resolve memo before reset.
const RESOLVE_MEMO_LIMIT: usize = 4096;

#[derive(Debug, Default)]
struct ResolveMemo {
    entries: usize,
    by_provider: HashMap<String, HashMap<String, Option<Price>>>,
}

impl ResolveMemo {
    fn get(&self, provider: &str, model: &str) -> Option<Option<Price>> {
        self.by_provider.get(provider)?.get(model).copied()
    }

    fn insert(&mut self, provider: &str, model: &str, result: Option<Price>) {
        if self.entries >= RESOLVE_MEMO_LIMIT {
            self.by_provider.clear();
            self.entries = 0;
        }
        let models = self.by_provider.entry(provider.to_string()).or_default();
        if models.insert(model.to_string(), result).is_none() {
            self.entries += 1;
        }
    }
}

/// Parsed, indexed pricing catalog from `models.dev`.
#[derive(Debug, Default)]
pub struct PriceCatalog {
    by_provider: HashMap<String, HashMap<String, Price>>,
    by_maker: HashMap<String, Price>,
    by_any: HashMap<String, Price>,
    resolve_memo: RwLock<ResolveMemo>,
    version: String,
    model_count: usize,
}

impl Clone for PriceCatalog {
    fn clone(&self) -> Self {
        Self {
            by_provider: self.by_provider.clone(),
            by_maker: self.by_maker.clone(),
            by_any: self.by_any.clone(),
            resolve_memo: RwLock::new(ResolveMemo::default()),
            version: self.version.clone(),
            model_count: self.model_count,
        }
    }
}

#[derive(Debug, Deserialize)]
struct RawProvider {
    #[serde(default)]
    models: HashMap<String, RawModel>,
}

#[derive(Debug, Deserialize)]
struct RawModel {
    cost: Option<RawCost>,
}

#[derive(Debug, Deserialize, Serialize)]
struct RawCost {
    input: Option<f64>,
    output: Option<f64>,
    #[serde(default)]
    cache_read: Option<f64>,
    #[serde(default)]
    cache_write: Option<f64>,
    #[serde(default)]
    cache_write_1h: Option<f64>,
}

#[derive(Debug, Serialize)]
struct CompactProvider {
    models: BTreeMap<String, CompactModel>,
}

#[derive(Debug, Serialize)]
struct CompactModel {
    cost: CompactCost,
}

#[derive(Debug, Serialize)]
struct CompactCost {
    input: f64,
    output: f64,
    #[serde(skip_serializing_if = "is_zero")]
    cache_read: f64,
    #[serde(skip_serializing_if = "is_zero")]
    cache_write: f64,
    #[serde(skip_serializing_if = "is_zero")]
    cache_write_1h: f64,
}

fn is_zero(v: &f64) -> bool {
    *v == 0.0
}

impl PriceCatalog {
    /// Load the offline snapshot embedded in the binary.
    pub fn bundled() -> Self {
        let mut decoder = GzDecoder::new(BUNDLED_CATALOG_GZ);
        let mut raw = Vec::new();
        if let Err(err) = decoder.read_to_end(&mut raw) {
            warn!("failed to decompress bundled pricing catalog: {err}");
            return Self::default();
        }
        match Self::from_models_dev_json(&raw) {
            Ok(catalog) => catalog,
            Err(err) => {
                warn!("failed to parse bundled pricing catalog: {err}");
                Self::default()
            }
        }
    }

    /// Parse either the full `models.dev/api.json` or our compact price cache.
    pub fn from_models_dev_json(bytes: &[u8]) -> Result<Self, serde_json::Error> {
        let raw: HashMap<String, RawProvider> = serde_json::from_slice(bytes)?;
        let mut by_provider: HashMap<String, HashMap<String, Price>> = HashMap::new();
        let mut model_count = 0usize;

        for (provider_id, provider) in raw {
            let pid = provider_id.trim().to_ascii_lowercase();
            if pid.is_empty() {
                continue;
            }
            let mut models = HashMap::new();
            for (model_id, model) in provider.models {
                let Some(cost) = model.cost else {
                    continue;
                };
                let Some(price) = raw_cost_to_price(&model_id, &cost) else {
                    continue;
                };
                let mid = model_id.trim().to_ascii_lowercase();
                if mid.is_empty() {
                    continue;
                }
                models.insert(mid, price);
                model_count += 1;
            }
            if !models.is_empty() {
                by_provider.insert(pid, models);
            }
        }

        let (by_maker, by_any) = build_fallback_indexes(&by_provider);
        let version = compute_catalog_version(&by_provider);
        Ok(Self {
            by_provider,
            by_maker,
            by_any,
            resolve_memo: RwLock::new(ResolveMemo::default()),
            version,
            model_count,
        })
    }

    /// Serialize this catalog into a compact models.dev-compatible JSON file
    /// (cost fields only) for fast local caching.
    pub fn to_compact_json_bytes(&self) -> Result<Vec<u8>, serde_json::Error> {
        let mut out: BTreeMap<String, CompactProvider> = BTreeMap::new();
        for (pid, models) in &self.by_provider {
            let mut compact_models = BTreeMap::new();
            for (mid, price) in models {
                compact_models.insert(
                    mid.clone(),
                    CompactModel {
                        cost: CompactCost {
                            input: price.input,
                            output: price.output,
                            cache_read: price.cache_read,
                            cache_write: price.cache_write,
                            cache_write_1h: price.cache_write_1h,
                        },
                    },
                );
            }
            out.insert(
                pid.clone(),
                CompactProvider {
                    models: compact_models,
                },
            );
        }
        serde_json::to_vec(&out)
    }

    pub fn version(&self) -> &str {
        &self.version
    }

    pub fn model_count(&self) -> usize {
        self.model_count
    }

    pub fn is_empty(&self) -> bool {
        self.model_count == 0
    }

    /// Resolve a price for `(provider, model)` using provider-exact match first,
    /// then maker/global exact match, then delimiter-bounded longest prefix.
    ///
    /// Results (both hits and misses) are memoized per catalog snapshot so
    /// repeated hot-path lookups do zero heap allocation and never re-scan
    /// prefix tables.
    pub fn resolve(&self, provider: &str, model: &str) -> Option<Price> {
        let model_trimmed = model.trim();
        if model_trimmed.is_empty() {
            return None;
        }
        let provider_trimmed = provider.trim();

        if let Some(cached) = self
            .resolve_memo
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(provider_trimmed, model_trimmed)
        {
            return cached;
        }

        let resolved = self.resolve_uncached(provider_trimmed, model_trimmed);
        self.resolve_memo
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(provider_trimmed, model_trimmed, resolved);
        resolved
    }

    fn resolve_uncached(&self, provider: &str, model: &str) -> Option<Price> {
        let normalized_model = model.to_ascii_lowercase();
        if normalized_model.is_empty() {
            return None;
        }

        let variants = model_variants(&normalized_model);
        let providers = provider_candidates(provider, &normalized_model);

        // 1. Provider-exact lookup.
        for pid in &providers {
            if let Some(models) = self.by_provider.get(pid.as_str()) {
                for candidate in &variants {
                    if let Some(price) = models.get(candidate.as_str()) {
                        return Some(*price);
                    }
                }
            }
        }

        // 2. Canonical maker exact lookup across all spelling variants first
        //    (so a third-party reseller's alternate spelling never hijacks a
        //    maker's official list price).
        for candidate in &variants {
            if let Some(price) = self.by_maker.get(candidate.as_str()) {
                return Some(*price);
            }
        }

        // 3. Global provider fallback exact lookup (for open-weight or
        //    aggregator-only models not listed under a canonical maker).
        for candidate in &variants {
            if let Some(price) = self.by_any.get(candidate.as_str()) {
                return Some(*price);
            }
        }

        // 4. Delimiter-bounded longest prefix lookup (maker index first, then global).
        for table in [&self.by_maker, &self.by_any] {
            if let Some(price) = longest_prefix_match(table, &variants) {
                return Some(price);
            }
        }

        None
    }
}

fn longest_prefix_match(table: &HashMap<String, Price>, variants: &[String]) -> Option<Price> {
    let mut best: Option<(usize, Price)> = None;
    for candidate in variants {
        for (key, price) in table {
            if key.len() < 4 || key.len() >= candidate.len() {
                continue;
            }
            if let Some(rest) = candidate.strip_prefix(key.as_str()) {
                let boundary = rest.starts_with('-')
                    || rest.starts_with('.')
                    || rest.starts_with(':')
                    || rest.starts_with('@');
                if boundary && best.is_none_or(|(len, _)| key.len() > len) {
                    best = Some((key.len(), *price));
                }
            }
        }
        if best.is_some() {
            break;
        }
    }
    best.map(|(_, price)| price)
}

fn raw_cost_to_price(model_id: &str, cost: &RawCost) -> Option<Price> {
    if cost.input.is_none() && cost.output.is_none() {
        return None;
    }
    let price = Price {
        input: cost.input.unwrap_or(0.0),
        output: cost.output.unwrap_or(0.0),
        cache_read: cost.cache_read.unwrap_or(0.0),
        cache_write: cost.cache_write.unwrap_or(0.0),
        cache_write_1h: cost.cache_write_1h.unwrap_or(0.0),
    }
    .with_anthropic_1h_default(model_id);
    price.is_sane().then_some(price)
}

fn insert_fallback_entry(index: &mut HashMap<String, Price>, mid: &str, price: Price) {
    let bare = mid.rsplit('/').next().unwrap_or(mid);
    for key in [mid, bare] {
        if key.is_empty() {
            continue;
        }
        match index.get(key) {
            None => {
                index.insert(key.to_string(), price);
            }
            Some(existing) => {
                // Prefer non-zero pricing over $0 aggregator entries.
                let existing_zero = existing.input == 0.0 && existing.output == 0.0;
                let candidate_nonzero = price.input > 0.0 || price.output > 0.0;
                if existing_zero && candidate_nonzero {
                    index.insert(key.to_string(), price);
                }
            }
        }
    }
}

fn build_fallback_indexes(
    by_provider: &HashMap<String, HashMap<String, Price>>,
) -> (HashMap<String, Price>, HashMap<String, Price>) {
    let mut by_maker: HashMap<String, Price> = HashMap::new();
    let mut by_any: HashMap<String, Price> = HashMap::new();

    // First pass: canonical makers in deterministic priority order.
    for maker in MAKER_PROVIDERS {
        if let Some(models) = by_provider.get(*maker) {
            let mut sorted: Vec<(&String, &Price)> = models.iter().collect();
            sorted.sort_by_key(|(a, _)| *a);
            for (mid, price) in sorted {
                insert_fallback_entry(&mut by_maker, mid, *price);
            }
        }
    }

    // Second pass: remaining providers in deterministic alphabetical order.
    let mut provider_ids: Vec<&String> = by_provider.keys().collect();
    provider_ids.sort();
    for pid in provider_ids {
        if MAKER_PROVIDERS.contains(&pid.as_str()) {
            continue;
        }
        if let Some(models) = by_provider.get(pid.as_str()) {
            let mut sorted: Vec<(&String, &Price)> = models.iter().collect();
            sorted.sort_by_key(|(a, _)| *a);
            for (mid, price) in sorted {
                insert_fallback_entry(&mut by_any, mid, *price);
            }
        }
    }

    (by_maker, by_any)
}

fn compute_catalog_version(by_provider: &HashMap<String, HashMap<String, Price>>) -> String {
    const OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;

    let mut hash = OFFSET_BASIS;
    let mut providers: Vec<&String> = by_provider.keys().collect();
    providers.sort();
    for pid in providers {
        if let Some(models) = by_provider.get(pid.as_str()) {
            let mut mids: Vec<&String> = models.keys().collect();
            mids.sort();
            for mid in mids {
                if let Some(price) = models.get(mid.as_str()) {
                    let line = format!(
                        "{pid}/{mid}={},{},{},{},{}\n",
                        price.input,
                        price.output,
                        price.cache_read,
                        price.cache_write,
                        price.cache_write_1h
                    );
                    for byte in line.as_bytes() {
                        hash ^= u64::from(*byte);
                        hash = hash.wrapping_mul(PRIME);
                    }
                }
            }
        }
    }
    format!("catalog:{hash:016x}")
}

fn provider_candidates(provider: &str, normalized_model: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut push_unique = |s: String| {
        if !s.is_empty() && !out.contains(&s) {
            out.push(s);
        }
    };

    let p = provider.trim().to_ascii_lowercase();
    push_unique(p.clone());

    let alias = match p.as_str() {
        "claude" | "claude-code" | "anthropic-api" => Some("anthropic"),
        "gemini" | "gemini-cli" | "code-assist" | "google-ai" => Some("google"),
        "chatgpt" | "codex" | "openai-api" => Some("openai"),
        "zhipu" | "glm" | "bigmodel" => Some("zhipuai"),
        "kimi" | "moonshot" => Some("moonshotai"),
        "qwen" | "dashscope" => Some("alibaba"),
        "bedrock" => Some("amazon-bedrock"),
        "vertex" => Some("google-vertex"),
        "copilot" => Some("github-copilot"),
        _ => None,
    };
    if let Some(alias) = alias {
        push_unique(alias.to_string());
    }

    if let Some((vendor, _)) = normalized_model.split_once('/') {
        push_unique(vendor.to_string());
    }

    out
}

fn push_unique(out: &mut Vec<String>, s: String) {
    if !s.is_empty() && !out.contains(&s) {
        out.push(s);
    }
}

fn model_variants(normalized_model: &str) -> Vec<String> {
    let mut out = Vec::new();
    push_unique(&mut out, normalized_model.to_string());

    if let Some((_, bare)) = normalized_model.rsplit_once('/') {
        push_unique(&mut out, bare.to_string());
    }

    // Add cleaned variants (strip `-latest` / `:latest` / trailing date suffixes)
    // without stripping `:free` so free variants never inherit paid pricing.
    let base_count = out.len();
    for idx in 0..base_count {
        let base = out[idx].clone();
        if let Some(stripped) = strip_date_or_latest(&base) {
            push_unique(&mut out, stripped);
        }
    }

    // Add dot/dash version spelling variants (e.g. `claude-sonnet-4.5` <-> `claude-sonnet-4-5`).
    let pre_punct = out.len();
    for idx in 0..pre_punct {
        let s = out[idx].clone();
        if let Some(alt) = swap_digit_separator(&s, '.', '-') {
            push_unique(&mut out, alt);
        }
        if let Some(alt) = swap_digit_separator(&s, '-', '.') {
            push_unique(&mut out, alt);
        }
    }

    out
}

fn strip_date_or_latest(s: &str) -> Option<String> {
    if let Some(prefix) = s
        .strip_suffix("-latest")
        .or_else(|| s.strip_suffix(":latest"))
    {
        return Some(prefix.to_string());
    }
    // Match trailing `-YYYYMMDD` (8 digits).
    if s.len() > 9 {
        let split = s.len() - 9;
        let bytes = s.as_bytes();
        if bytes[split] == b'-' && bytes[split + 1..].iter().all(u8::is_ascii_digit) {
            return Some(s[..split].to_string());
        }
    }
    // Match trailing `-YYYY-MM-DD` (10 chars after `-`).
    if s.len() > 11 {
        let split = s.len() - 11;
        let bytes = s.as_bytes();
        if bytes[split] == b'-'
            && bytes[split + 1..split + 5].iter().all(u8::is_ascii_digit)
            && bytes[split + 5] == b'-'
            && bytes[split + 6..split + 8].iter().all(u8::is_ascii_digit)
            && bytes[split + 8] == b'-'
            && bytes[split + 9..split + 11].iter().all(u8::is_ascii_digit)
        {
            return Some(s[..split].to_string());
        }
    }
    None
}

/// Swap `from` to `to` only when immediately surrounded by ASCII digits
/// (e.g. `4.5` <-> `4-5`), leaving dates and vendor names intact.
fn swap_digit_separator(s: &str, from: char, to: char) -> Option<String> {
    let chars: Vec<char> = s.chars().collect();
    let mut changed = false;
    let mut out = String::with_capacity(s.len());
    for (i, &ch) in chars.iter().enumerate() {
        let is_between_single_digits = ch == from
            && i > 0
            && i + 1 < chars.len()
            && chars[i - 1].is_ascii_digit()
            && chars[i + 1].is_ascii_digit()
            && !(i >= 2 && chars[i - 2].is_ascii_digit())
            && !(i + 2 < chars.len() && chars[i + 2].is_ascii_digit());
        if is_between_single_digits {
            out.push(to);
            changed = true;
        } else {
            out.push(ch);
        }
    }
    changed.then_some(out)
}

/// Process-wide (or test-isolated) holder of the live `models.dev` catalog.
pub struct PricingCatalogStore {
    catalog: RwLock<Arc<PriceCatalog>>,
    cache_path: RwLock<Option<PathBuf>>,
    sync_active: AtomicBool,
    fetching: AtomicBool,
    last_fetch_secs: AtomicU64,
    wake_tx: RwLock<Option<mpsc::Sender<()>>>,
}

impl PricingCatalogStore {
    /// Process-wide singleton initialized lazily from the embedded snapshot.
    /// Does zero network I/O and zero disk writes until a running server
    /// explicitly enables background sync.
    pub fn global() -> &'static Self {
        static GLOBAL: OnceLock<PricingCatalogStore> = OnceLock::new();
        GLOBAL.get_or_init(|| Self::from_catalog(PriceCatalog::bundled(), None))
    }

    /// Create an isolated store (used by tests) backed by an explicit cache path.
    pub fn new(cache_path: Option<PathBuf>) -> Self {
        let catalog = cache_path
            .as_deref()
            .and_then(load_newer_cache)
            .unwrap_or_else(PriceCatalog::bundled);
        Self::from_catalog(catalog, cache_path)
    }

    /// Create an isolated store with a custom initial catalog (used by tests).
    pub fn from_catalog(catalog: PriceCatalog, cache_path: Option<PathBuf>) -> Self {
        Self {
            catalog: RwLock::new(Arc::new(catalog)),
            cache_path: RwLock::new(cache_path),
            sync_active: AtomicBool::new(false),
            fetching: AtomicBool::new(false),
            last_fetch_secs: AtomicU64::new(0),
            wake_tx: RwLock::new(None),
        }
    }

    /// Point the store at an on-disk cache file and load it if it is newer than
    /// the embedded snapshot.
    pub fn configure_cache(&self, path: PathBuf) {
        if let Some(cached) = load_newer_cache(&path) {
            if let Ok(mut guard) = self.catalog.write() {
                *guard = Arc::new(cached);
            }
        }
        if let Ok(mut guard) = self.cache_path.write() {
            *guard = Some(path);
        }
    }

    pub fn snapshot(&self) -> Arc<PriceCatalog> {
        Arc::clone(
            &self
                .catalog
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        )
    }

    /// Resolve a price for a request or log row.
    ///
    /// Priority:
    /// 1. Explicit `[pricing."..."]` entries from `config.toml` (user overrides always win).
    /// 2. Live/bundled `models.dev` catalog (provider-exact → maker-exact → bounded prefix).
    pub fn resolve(
        &self,
        user_table: &PriceTable,
        provider: &str,
        models: &[&str],
    ) -> Option<(Price, String)> {
        for model in models {
            let trimmed = model.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(price) = user_table.resolve(trimmed) {
                return Some((price, format!("user:{}", user_table.version())));
            }
        }

        let catalog = self.snapshot();
        for model in models {
            let trimmed = model.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(price) = catalog.resolve(provider, trimmed) {
                return Some((price, catalog.version().to_string()));
            }
        }

        None
    }

    /// Signal that a request encountered a model without a known price.
    ///
    /// No-op when background sync is inactive (e.g. in tests) or when a fetch
    /// ran within [`MISSING_AFTER`].
    pub fn notify_unpriced(&self) {
        if !self.sync_active.load(Ordering::Relaxed) {
            return;
        }
        let now = now_unix_secs();
        let last = self.last_fetch_secs.load(Ordering::Relaxed);
        if now.saturating_sub(last) < MISSING_AFTER.as_secs() {
            return;
        }
        if let Some(path) = self.cache_path_clone() {
            if cache_age_secs(&path, now).is_some_and(|age| age < MISSING_AFTER.as_secs()) {
                return;
            }
        }
        if let Ok(guard) = self.wake_tx.read() {
            if let Some(tx) = guard.as_ref() {
                let _ = tx.try_send(());
            }
        }
    }

    /// Whether the local cache file is absent or older than [`STALE_AFTER`].
    pub fn is_stale(&self) -> bool {
        let Some(path) = self.cache_path_clone() else {
            return true;
        };
        cache_age_secs(&path, now_unix_secs()).is_none_or(|age| age >= STALE_AFTER.as_secs())
    }

    /// Download a `models.dev/api.json` payload from `url`, validate it, write
    /// the compact cache file atomically, and swap the in-memory snapshot.
    ///
    /// Returns `Ok(true)` if the catalog version changed, `Ok(false)` if unchanged
    /// or another fetch was already in flight.
    pub async fn sync_from_url(&self, client: &Client, url: &str) -> Result<bool, String> {
        if self
            .fetching
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Ok(false);
        }
        let _guard = FetchGuard(&self.fetching);
        self.last_fetch_secs
            .store(now_unix_secs(), Ordering::Relaxed);

        let response = client
            .get(url)
            .timeout(FETCH_TIMEOUT)
            .send()
            .await
            .map_err(|err| format!("fetch {url}: {err}"))?;

        if !response.status().is_success() {
            return Err(format!("fetch {url}: HTTP {}", response.status()));
        }

        let bytes = response
            .bytes()
            .await
            .map_err(|err| format!("read {url}: {err}"))?;

        let parsed = PriceCatalog::from_models_dev_json(&bytes)
            .map_err(|err| format!("parse {url}: {err}"))?;
        if parsed.is_empty() {
            return Err(format!("parse {url}: catalog contained no priced models"));
        }

        if let Some(path) = self.cache_path_clone() {
            let compact = parsed
                .to_compact_json_bytes()
                .map_err(|err| format!("serialize compact catalog: {err}"))?;
            write_atomic(&path, &compact)
                .map_err(|err| format!("write catalog cache {}: {err}", path.display()))?;
        }

        let new_version = parsed.version().to_string();
        let new_count = parsed.model_count();
        let changed = {
            let mut guard = self
                .catalog
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let prev = guard.version().to_string();
            *guard = Arc::new(parsed);
            prev != new_version
        };

        info!("pricing catalog synced: models={new_count} version={new_version} changed={changed}");
        Ok(changed)
    }

    fn cache_path_clone(&self) -> Option<PathBuf> {
        self.cache_path
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

struct FetchGuard<'a>(&'a AtomicBool);

impl Drop for FetchGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Spawn the background pricing lifecycle task for a running gateway:
/// 1. Offload bundled/cached catalog warmup onto a blocking thread so startup
///    never blocks on disk reads or gzip/JSON parsing.
/// 2. Immediately backfill historical unpriced rows (`cost_usd is null`) in SQLite.
/// 3. Periodically refresh `models.dev/api.json` (24h stale / 6h on-demand when
///    an unpriced model is seen), re-running backfill whenever the catalog updates.
///
/// The returned `JoinHandle` should be aborted on server shutdown.
pub fn spawn_pricing_sync(
    cache_path: Option<PathBuf>,
    client: Client,
    config: LiveConfig,
    sqlite: Option<SqliteStorage>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        // Warm up the singleton and load any newer on-disk cache off the async worker thread.
        let store = match tokio::task::spawn_blocking(move || {
            let store = PricingCatalogStore::global();
            if let Some(path) = cache_path {
                store.configure_cache(path);
            }
            store
        })
        .await
        {
            Ok(store) => store,
            Err(err) => {
                warn!("pricing catalog warmup cancelled/failed: {err}");
                return;
            }
        };

        let (wake_tx, mut wake_rx) = mpsc::channel::<()>(1);
        if let Ok(mut guard) = store.wake_tx.write() {
            *guard = Some(wake_tx);
        }
        store.sync_active.store(true, Ordering::SeqCst);
        let _active_guard = SyncActiveGuard(store);

        // 1. Backfill any historical unpriced rows using bundled/cached catalog + config.
        if let Some(ref storage) = sqlite {
            run_backfill(store, &config, storage.clone()).await;
        }

        if sync_disabled_by_env() {
            debug!("pricing catalog background network sync disabled by {DISABLE_SYNC_ENV}");
            return;
        }

        // 2. Keep the catalog fresh on disk and backfill whenever new prices land.
        let mut retry = Duration::ZERO;
        loop {
            let mut wait = FRESH_EVERY;
            if store.is_stale() {
                match store.sync_from_url(&client, MODELS_DEV_URL).await {
                    Ok(changed) => {
                        retry = Duration::ZERO;
                        if changed {
                            if let Some(ref storage) = sqlite {
                                run_backfill(store, &config, storage.clone()).await;
                            }
                        }
                    }
                    Err(err) => {
                        warn!("pricing catalog refresh failed (using cached/bundled): {err}");
                        retry = next_retry(retry);
                        wait = retry.min(FRESH_EVERY);
                    }
                }
            }

            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                msg = wake_rx.recv() => {
                    if msg.is_none() {
                        break;
                    }
                    match store.sync_from_url(&client, MODELS_DEV_URL).await {
                        Ok(changed) => {
                            retry = Duration::ZERO;
                            if changed {
                                if let Some(ref storage) = sqlite {
                                    run_backfill(store, &config, storage.clone()).await;
                                }
                            }
                        }
                        Err(err) => {
                            warn!("on-demand pricing catalog refresh failed: {err}");
                        }
                    }
                }
            }
        }
    })
}

struct SyncActiveGuard(&'static PricingCatalogStore);

impl Drop for SyncActiveGuard {
    fn drop(&mut self) {
        self.0.sync_active.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = self.0.wake_tx.write() {
            *guard = None;
        }
    }
}

async fn run_backfill(
    store: &'static PricingCatalogStore,
    config: &LiveConfig,
    storage: SqliteStorage,
) {
    let user_table = config.get().pricing.clone();
    let result = tokio::task::spawn_blocking(move || {
        storage.backfill_unpriced_costs(|provider, client_model, upstream_model, served_model| {
            let mut models = Vec::with_capacity(3);
            if let Some(served) = served_model {
                models.push(served);
            }
            models.push(upstream_model);
            models.push(client_model);
            store.resolve(&user_table, provider, &models)
        })
    })
    .await;

    match result {
        Ok(Ok(0)) => {}
        Ok(Ok(updated)) => info!("backfilled pricing for {updated} unpriced request log rows"),
        Ok(Err(err)) => warn!("pricing backfill failed: {err}"),
        Err(err) => warn!("pricing backfill task panicked/cancelled: {err}"),
    }
}

fn sync_disabled_by_env() -> bool {
    std::env::var(DISABLE_SYNC_ENV)
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false)
}

fn next_retry(was: Duration) -> Duration {
    if was.is_zero() {
        RETRY_FIRST
    } else {
        (was * 2).min(FRESH_EVERY)
    }
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn cache_mtime_secs(path: &Path) -> Option<u64> {
    std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs())
}

fn cache_age_secs(path: &Path, now_secs: u64) -> Option<u64> {
    let mtime = cache_mtime_secs(path)?;
    Some(now_secs.saturating_sub(mtime))
}

fn load_newer_cache(path: &Path) -> Option<PriceCatalog> {
    let mtime = cache_mtime_secs(path)?;
    if mtime < BUNDLED_UNIX_SECS {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    let parsed = PriceCatalog::from_models_dev_json(&bytes).ok()?;
    (!parsed.is_empty()).then_some(parsed)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }
    AtomicFile::new(path, AllowOverwrite)
        .write(|file| file.write_all(bytes))
        .map_err(|err| match err {
            atomicwrites::Error::Internal(io_err) | atomicwrites::Error::User(io_err) => io_err,
        })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use super::*;
    use axum::{Router, routing::get};

    #[test]
    fn bundled_catalog_loads_and_resolves_major_models() {
        let catalog = PriceCatalog::bundled();
        assert!(
            catalog.model_count() > 1000,
            "expected >1000 models, got {}",
            catalog.model_count()
        );
        assert!(catalog.version().starts_with("catalog:"));

        let claude = catalog
            .resolve("my-relay", "claude-sonnet-4-5-20250929")
            .expect("claude-sonnet-4-5 should resolve");
        assert!(claude.input > 0.0 && claude.output > 0.0);
        // Anthropic 1-hour cache write defaults to 2x input when cache_write > 0.
        if claude.cache_write > 0.0 {
            assert_eq!(claude.cache_write_1h, 2.0 * claude.input);
        }

        // Dot vs dash version spelling normalizes cleanly.
        let claude_dot = catalog
            .resolve("my-relay", "claude-sonnet-4.5")
            .expect("claude-sonnet-4.5 should resolve");
        assert_eq!(claude_dot.input, claude.input);

        let gpt = catalog
            .resolve("openai", "gpt-4o")
            .expect("gpt-4o should resolve");
        assert!(gpt.input > 0.0 && gpt.output > 0.0);
        assert_eq!(gpt.cache_write_1h, 0.0);

        let prefixed = catalog
            .resolve("custom", "anthropic/claude-haiku-4-5")
            .expect("vendor-prefixed model should resolve");
        assert!(prefixed.input > 0.0);
    }

    #[test]
    fn user_pricing_table_overrides_catalog() {
        let store = PricingCatalogStore::from_catalog(PriceCatalog::bundled(), None);
        let user_table: PriceTable = toml::from_str(
            r#"
["gpt-4o"]
input = 99.0
output = 199.0
"#,
        )
        .unwrap();

        let (price, version) = store
            .resolve(&user_table, "openai", &["gpt-4o"])
            .expect("user override should resolve");
        assert_eq!(price.input, 99.0);
        assert_eq!(price.output, 199.0);
        assert!(version.starts_with("user:"));
    }

    #[test]
    fn provider_exact_beats_maker_and_prefix_respects_boundaries() {
        let json = br#"{
            "openai": {
                "models": {
                    "gpt-4": { "cost": { "input": 30.0, "output": 60.0 } }
                }
            },
            "my-discount-provider": {
                "models": {
                    "gpt-4": { "cost": { "input": 10.0, "output": 20.0 } }
                }
            },
            "openrouter": {
                "models": {
                    "deepseek/deepseek-r1:free": { "cost": { "input": 0.0, "output": 0.0 } }
                }
            },
            "deepseek": {
                "models": {
                    "deepseek-r1": { "cost": { "input": 0.55, "output": 2.19 } }
                }
            }
        }"#;
        let catalog = PriceCatalog::from_models_dev_json(json).unwrap();

        // Provider-exact match wins over maker.
        assert_eq!(
            catalog
                .resolve("my-discount-provider", "gpt-4")
                .unwrap()
                .input,
            10.0
        );
        // Unknown relay falls back to maker.
        assert_eq!(
            catalog.resolve("custom-relay", "gpt-4").unwrap().input,
            30.0
        );
        // Delimiter-bounded prefix matches dated variant, but not `gpt-400`.
        assert_eq!(
            catalog.resolve("custom-relay", "gpt-4-0613").unwrap().input,
            30.0
        );
        assert!(catalog.resolve("custom-relay", "gpt-400").is_none());
        // `:free` on openrouter stays free ($0), never charged paid rate.
        let free = catalog
            .resolve("openrouter", "deepseek/deepseek-r1:free")
            .unwrap();
        assert_eq!(free.input, 0.0);
        assert_eq!(free.output, 0.0);
    }

    #[tokio::test]
    async fn sync_from_url_updates_memory_and_writes_compact_cache() {
        let payload = serde_json::json!({
            "acme": {
                "id": "acme",
                "name": "Acme AI",
                "models": {
                    "acme-pro-1": {
                        "id": "acme-pro-1",
                        "name": "Acme Pro 1",
                        "description": "extra metadata stripped in compact cache",
                        "cost": { "input": 1.25, "output": 5.0, "cache_read": 0.125 }
                    }
                }
            }
        })
        .to_string();

        let body = payload.clone();
        let app = Router::new().route("/api.json", get(move || async move { body.clone() }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let dir = tempfile::tempdir().unwrap();
        let cache_path = dir.path().join("models-dev-prices.json");
        let store =
            PricingCatalogStore::from_catalog(PriceCatalog::default(), Some(cache_path.clone()));
        let client = Client::builder().no_proxy().build().unwrap();
        let url = format!("http://{addr}/api.json");

        let changed = store.sync_from_url(&client, &url).await.unwrap();
        assert!(changed);
        assert!(cache_path.exists());

        // Second sync with identical payload reports unchanged.
        let changed_again = store.sync_from_url(&client, &url).await.unwrap();
        assert!(!changed_again);

        let (price, version) = store
            .resolve(&PriceTable::default(), "any-relay", &["acme-pro-1"])
            .unwrap();
        assert_eq!(price.input, 1.25);
        assert_eq!(price.output, 5.0);
        assert_eq!(price.cache_read, 0.125);
        assert!(version.starts_with("catalog:"));

        // Compact cache on disk omits unrelated fields and round-trips cleanly.
        let cached_bytes = std::fs::read(&cache_path).unwrap();
        let cached_text = String::from_utf8(cached_bytes.clone()).unwrap();
        assert!(!cached_text.contains("extra metadata stripped"));
        let reloaded = PriceCatalog::from_models_dev_json(&cached_bytes).unwrap();
        assert_eq!(reloaded.version(), version);
    }

    #[test]
    fn resolve_memoizes_both_hits_and_misses_with_bounded_capacity() {
        let json = br#"{
            "openai": {
                "models": {
                    "gpt-4o": { "cost": { "input": 2.5, "output": 10.0 } }
                }
            }
        }"#;
        let catalog = PriceCatalog::from_models_dev_json(json).unwrap();

        assert_eq!(catalog.resolve("openai", "gpt-4o").unwrap().input, 2.5);
        assert!(catalog.resolve("custom", "missing-private-model").is_none());

        {
            let memo = catalog.resolve_memo.read().unwrap();
            assert_eq!(memo.entries, 2);
            assert_eq!(memo.get("openai", "gpt-4o").unwrap().unwrap().input, 2.5);
            assert_eq!(memo.get("custom", "missing-private-model"), Some(None));
        }

        // Subsequent lookups return the exact same memoized answers without growing entries.
        assert_eq!(catalog.resolve("openai", "gpt-4o").unwrap().input, 2.5);
        assert!(catalog.resolve("custom", "missing-private-model").is_none());
        assert_eq!(catalog.resolve_memo.read().unwrap().entries, 2);

        // Memo resets cleanly once it reaches `RESOLVE_MEMO_LIMIT`.
        for idx in 0..=RESOLVE_MEMO_LIMIT {
            let _ = catalog.resolve("custom", &format!("model-{idx}"));
        }
        assert!(catalog.resolve_memo.read().unwrap().entries <= RESOLVE_MEMO_LIMIT);
    }
}
