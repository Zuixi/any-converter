//! Query inputs and aggregate results for the usage statistics views.

use serde::{Deserialize, Serialize};

/// Width of the time buckets a usage series is split into.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Granularity {
    Hour,
    Day,
    Week,
    Month,
}

impl Granularity {
    /// The SQL bucket expression applied to `column`, an ISO-8601 text column.
    pub(super) fn bucket_expr(self, column: &str) -> String {
        match self {
            Self::Hour => format!("substr({column},1,13) || ':00:00Z'"),
            Self::Day => format!("substr({column},1,10)"),
            Self::Week => format!("date({column},'weekday 1','-7 days')"),
            Self::Month => format!("substr({column},1,7)"),
        }
    }

    /// Truncates an ISO-8601 timestamp to the hour bucket that contains it. The
    /// rollup's finest grain is one hour, so a range filter must round a sub-hour
    /// bound down instead of dropping the partial first hour.
    pub(super) fn hour_floor(self, ts: &str) -> String {
        // `get` declines a slice that is not a char boundary, so a mangled
        // timestamp passes through instead of panicking.
        match ts.get(..13) {
            Some(prefix) => format!("{prefix}:00:00Z"),
            None => ts.to_owned(),
        }
    }
}

/// A dimension a series point can be broken down by, so a single line becomes a
/// stack: not just "600k on Saturday" but "600k, 400k of it from one provider".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SplitDim {
    Provider,
    /// Matches `client_id`.
    Agent,
    /// Matches `client_model`.
    Model,
    /// Matches `provider_account`, which `rollup_hourly` does not carry.
    Account,
}

impl SplitDim {
    /// The `rollup_hourly` column this dimension lives in, or `None` when the
    /// rollup has no such column and the split cannot be pre-aggregated.
    pub(super) fn rollup_column(self) -> Option<&'static str> {
        match self {
            Self::Provider => Some("provider"),
            Self::Agent => Some("agent"),
            Self::Model => Some("client_model"),
            // An account is a high-cardinality detail-only label.
            Self::Account => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct UsageQuery {
    /// Inclusive, UTC ISO-8601.
    pub from: String,
    /// Exclusive, UTC ISO-8601.
    pub to: String,
    pub granularity: Granularity,
    pub provider: Option<String>,
    /// Matches `client_model`.
    pub model: Option<String>,
    /// Matches `client_id`.
    pub agent: Option<String>,
    /// Matches `provider_account`.
    pub account: Option<String>,
    /// Break every series point down by this dimension. `None` leaves
    /// [`Bucket::by`] empty and skips the extra query entirely.
    pub split_by: Option<SplitDim>,
}

/// The filters a ledger page shares: one range, zero or more equalities, and a
/// free-text search. Every field is optional but the range, so the default filter
/// is "everything in this window".
#[derive(Debug, Clone, Default, Deserialize)]
pub struct LedgerFilter {
    /// Inclusive, UTC ISO-8601.
    pub from: String,
    /// Exclusive, UTC ISO-8601.
    pub to: String,
    /// `YYYY-MM-DD`, restricts the rows to one local day.
    pub day: Option<String>,
    pub provider: Option<String>,
    /// Matches `client_model`.
    pub model: Option<String>,
    /// Matches `client_id`.
    pub agent: Option<String>,
    /// Matches `provider_account`.
    pub account: Option<String>,
    /// Only `response_status >= 400`.
    #[serde(default)]
    pub failed: bool,
    /// Only calls answered after an earlier try failed (`attempt > 0`).
    #[serde(default)]
    pub retried: bool,
    /// Case-insensitive substring over model/provider/session.
    pub query: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Totals {
    pub calls: u64,
    pub errors: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub cache_write_1h: u64,
    /// Prompt tokens of the calls whose vendor counted no cache at all; they are
    /// left out of `hit_rate`'s denominator so "no data" never reads as "a miss".
    pub cache_unknown_tokens: u64,
    pub reasoning_tokens: u64,
    pub latency_sum_ms: u64,
    pub latency_max_ms: u64,
    pub ttft_sum_ms: u64,
    pub ttft_calls: u64,
    /// What the priced calls cost, in USD. It covers only `calls - unpriced` of this
    /// total, so a bare sum is never read as the cost of all the traffic.
    pub cost_usd: f64,
    /// Calls that reported tokens but whose model has no price, so `cost_usd`
    /// covers only the rest.
    pub unpriced: u64,
    /// Requests answered after a try failed first: a success with `attempt > 0`.
    /// Counted as `retried`.
    pub retried: u64,
    /// Of `errors`, those the gateway ended for looping.
    pub loops: u64,
    /// Content time of the streamed replies whose speed was measured, and the
    /// tokens written in that time. `decode_n` counts those replies, so the two
    /// sums are only ever read against it.
    pub decode_ms: u64,
    pub decode_out: u64,
    pub decode_n: u64,
}

impl Serialize for Totals {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;

        let Self {
            calls,
            errors,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
            cache_write_1h,
            cache_unknown_tokens,
            reasoning_tokens,
            latency_sum_ms,
            latency_max_ms,
            ttft_sum_ms,
            ttft_calls,
            cost_usd,
            unpriced,
            retried,
            loops,
            decode_ms,
            decode_out,
            decode_n,
        } = self;

        let mut state = serializer.serialize_struct("Totals", 23)?;
        state.serialize_field("calls", calls)?;
        state.serialize_field("errors", errors)?;
        state.serialize_field("input_tokens", input_tokens)?;
        state.serialize_field("output_tokens", output_tokens)?;
        state.serialize_field("cache_read_tokens", cache_read_tokens)?;
        state.serialize_field("cache_write_tokens", cache_write_tokens)?;
        state.serialize_field("cache_write_1h", cache_write_1h)?;
        state.serialize_field("cache_unknown_tokens", cache_unknown_tokens)?;
        state.serialize_field("reasoning_tokens", reasoning_tokens)?;
        state.serialize_field("latency_sum_ms", latency_sum_ms)?;
        state.serialize_field("latency_max_ms", latency_max_ms)?;
        state.serialize_field("ttft_sum_ms", ttft_sum_ms)?;
        state.serialize_field("ttft_calls", ttft_calls)?;
        state.serialize_field("cost_usd", cost_usd)?;
        state.serialize_field("unpriced", unpriced)?;
        state.serialize_field("retried", retried)?;
        state.serialize_field("loops", loops)?;
        state.serialize_field("decode_ms", decode_ms)?;
        state.serialize_field("decode_out", decode_out)?;
        state.serialize_field("decode_n", decode_n)?;
        state.serialize_field("hit_rate", &self.hit_rate())?;
        state.serialize_field("mean_latency_ms", &self.mean_latency_ms())?;
        state.serialize_field("mean_ttft_ms", &self.mean_ttft_ms())?;
        state.end()
    }
}

impl Totals {
    /// Share of the prompt read from the cache, of the calls whose vendor counted it.
    /// `None` when nothing is left after removing the vendors that count no cache.
    pub fn hit_rate(&self) -> Option<f64> {
        let prompt = (self.input_tokens + self.cache_read_tokens + self.cache_write_tokens)
            .saturating_sub(self.cache_unknown_tokens);
        (prompt > 0).then(|| self.cache_read_tokens as f64 / prompt as f64)
    }

    pub fn mean_latency_ms(&self) -> Option<u64> {
        (self.calls > 0).then(|| self.latency_sum_ms / self.calls)
    }

    pub fn mean_ttft_ms(&self) -> Option<u64> {
        (self.ttft_calls > 0).then(|| self.ttft_sum_ms / self.ttft_calls)
    }

    /// Tokens written per second over the replies whose speed was measured.
    ///
    /// `None` when nothing was measured: a reply that was not streamed has no
    /// content window, and a window of zero milliseconds has no speed rather
    /// than an infinite one.
    pub fn speed(&self) -> Option<f64> {
        if self.decode_n == 0 || self.decode_ms == 0 || self.decode_out == 0 {
            return None;
        }
        Some(self.decode_out as f64 / (self.decode_ms as f64 / 1000.0))
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Bucket {
    pub label: String,
    pub timestamp: String,
    pub totals: Totals,
    /// The point told apart by `split_by`: value → that value's totals at this
    /// point. The 24 with the most tokens over the whole period are kept; the
    /// rest of the point is what remains of `totals`.
    /// A value with no calls in this bucket has no entry, which a chart reads
    /// as zero.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by: Option<std::collections::BTreeMap<String, Totals>>,
}

/// How many split values a series point keeps. A stacked chart cannot tell
/// hundreds of lines apart, so the tail folds back into the point's own totals.
pub const SERIES_KEEP: usize = 24;

#[derive(Debug, Clone, Serialize)]
pub struct Group {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub totals: Totals,
}

#[derive(Debug, Clone, Serialize)]
pub struct UsageSummary {
    pub from: String,
    pub to: String,
    pub granularity: Granularity,
    pub totals: Totals,
    pub series: Vec<Bucket>,
    pub by_provider: Vec<Group>,
    pub by_model: Vec<Group>,
    pub by_agent: Vec<Group>,
    /// Calls grouped by the subscription account that answered them, read
    /// from `request_logs` (not the rollup: an account is a high-cardinality
    /// label the hourly buckets do not need).
    pub by_account: Vec<Group>,
    /// Calls grouped by the client's session id, read from `request_logs`.
    /// Empty when no call named a session.
    pub by_session: Vec<Group>,
}

/// Width of the calendar the heatmap draws: 52 whole weeks behind this one,
/// plus the current week's partial column.
pub const HEATMAP_WEEKS: u32 = 53;

/// One day of the heatmap. Only days with calls are listed.
#[derive(Debug, Clone, serde::Serialize)]
pub struct HeatDay {
    pub date: String, // YYYY-MM-DD, UTC
    pub calls: u64,
    /// Input + output + cache traffic, as the chart counts it.
    pub tokens: u64,
    pub cost_usd: f64,
    /// Calls inside this day with no price, so `cost_usd` covers the rest.
    pub unpriced: u64,
}

/// The last `HeatmapWeeks` weeks, a day each, oldest first.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Heatmap {
    pub from: String, // YYYY-MM-DD of the first Monday shown
    pub to: String,   // YYYY-MM-DD of today
    pub weeks: u32,   // 53
    pub days: Vec<HeatDay>,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::Totals;

    #[test]
    fn totals_serializes_null_derived_metrics_when_empty() {
        let value = serde_json::to_value(Totals::default()).unwrap();
        assert!(value.get("hit_rate").is_some());
        assert!(value["hit_rate"].is_null());
        assert!(value.get("mean_latency_ms").is_some());
        assert!(value["mean_latency_ms"].is_null());
        assert!(value.get("mean_ttft_ms").is_some());
        assert!(value["mean_ttft_ms"].is_null());
    }

    #[test]
    fn totals_serializes_computed_derived_metrics() {
        let totals = Totals {
            calls: 4,
            input_tokens: 150,
            cache_read_tokens: 100,
            cache_write_tokens: 50,
            cache_unknown_tokens: 100,
            latency_sum_ms: 1000,
            latency_max_ms: 400,
            ttft_sum_ms: 360,
            ttft_calls: 3,
            ..Totals::default()
        };
        let value = serde_json::to_value(totals).unwrap();
        assert_eq!(value["hit_rate"].as_f64(), Some(0.5));
        assert_eq!(value["mean_latency_ms"].as_u64(), Some(250));
        assert_eq!(value["mean_ttft_ms"].as_u64(), Some(120));
    }
}
