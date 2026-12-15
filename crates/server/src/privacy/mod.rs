//! Outbound protocol-aware privacy filter: redacts curated secrets and
//! high-precision PII from outbound LLM request text before it leaves the
//! gateway, while preserving tool definitions, thinking signatures, tool call
//! arguments, and binary payloads.
//!
//! Pure Rust, zero external regex crates, O(n) single-pass scan, zero
//! allocations when nothing matches.

use std::borrow::Cow;

use any_converter_core::convert::Format;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Optional `[privacy]` configuration in `config.toml`.
///
/// Defaults to disabled (`enabled = false`); individual providers may override
/// via `providers[].privacy = true | false`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrivacyConfig {
    /// Global default for outbound privacy redaction (false by default).
    #[serde(default)]
    pub enabled: bool,
    /// Whether to also scan tool result text blocks (false by default so
    /// code-editing agents do not receive placeholder text in file reads).
    #[serde(default)]
    pub tool_results: bool,
}

impl PrivacyConfig {
    /// Resolve whether privacy redaction is active for a given provider.
    pub fn is_active_for(&self, provider_override: Option<bool>) -> bool {
        provider_override.unwrap_or(self.enabled)
    }
}

/// Summary of one outbound redaction pass.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RedactSummary {
    pub count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Secret,
    Email,
    Phone,
    IdCard,
    BankCard,
    Ip,
}

impl Kind {
    fn placeholder(self) -> &'static str {
        match self {
            Kind::Secret => "[SECRET]",
            Kind::Email => "[EMAIL]",
            Kind::Phone => "[PHONE]",
            Kind::IdCard => "[ID_CARD]",
            Kind::BankCard => "[BANK_CARD]",
            Kind::Ip => "[IP]",
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Span {
    start: usize,
    end: usize,
    kind: Kind,
}

/// Redact secrets and high-precision PII from a single UTF-8 string.
/// Returns `Cow::Borrowed` without allocating when nothing matches.
pub fn redact_text<'a>(text: &'a str) -> (Cow<'a, str>, u32) {
    let mut spans = Vec::new();
    detect_pem_keys(text, &mut spans);
    detect_connection_strings(text, &mut spans);
    detect_prefixed_secrets(text, &mut spans);
    detect_jwts(text, &mut spans);
    detect_emails(text, &mut spans);
    detect_numeric_pii(text, &mut spans);
    detect_public_ipv4(text, &mut spans);

    if spans.is_empty() {
        return (Cow::Borrowed(text), 0);
    }

    let merged = merge_spans(spans);
    let mut out: Option<String> = None;
    let mut prev = 0usize;
    let mut count: u32 = 0;

    for span in merged {
        let placeholder = span.kind.placeholder();
        if &text[span.start..span.end] == placeholder {
            continue;
        }
        let buf = out.get_or_insert_with(|| String::with_capacity(text.len()));
        buf.push_str(&text[prev..span.start]);
        buf.push_str(placeholder);
        prev = span.end;
        count = count.saturating_add(1);
    }

    match out {
        None => (Cow::Borrowed(text), 0),
        Some(mut buf) => {
            buf.push_str(&text[prev..]);
            (Cow::Owned(buf), count)
        }
    }
}

/// Redact an outbound JSON request body according to its wire format.
///
/// Only user-authored text and system instructions are scanned (plus tool
/// result text when `include_tool_results` is true). Tool definitions,
/// thinking/signature blocks, tool call arguments, and images are untouched.
/// Returns `Some((redacted_bytes, summary))` only when at least one hit occurred.
pub fn redact_request_bytes(
    body: &[u8],
    format: Format,
    include_tool_results: bool,
) -> Option<(Vec<u8>, RedactSummary)> {
    let mut value: Value = serde_json::from_slice(body).ok()?;
    let mut total: u32 = 0;

    match format {
        Format::Claude => redact_claude(&mut value, include_tool_results, &mut total),
        Format::OpenAIChat => redact_openai_chat(&mut value, include_tool_results, &mut total),
        Format::OpenAIResponses => {
            redact_openai_responses(&mut value, include_tool_results, &mut total);
        }
        Format::Gemini => {
            // Handle both raw Gemini and Code Assist `{"request": ...}` envelopes.
            if let Some(inner) = value.get_mut("request") {
                redact_gemini(inner, include_tool_results, &mut total);
            } else {
                redact_gemini(&mut value, include_tool_results, &mut total);
            }
        }
    }

    if total == 0 {
        return None;
    }

    let encoded = serde_json::to_vec(&value).ok()?;
    Some((encoded, RedactSummary { count: total }))
}

fn redact_value_string(slot: &mut Value, total: &mut u32) {
    if let Value::String(text) = slot {
        let (redacted, hits) = redact_text(text);
        if hits > 0 {
            *text = redacted.into_owned();
            *total = total.saturating_add(hits);
        }
    }
}

fn redact_claude(body: &mut Value, include_tool_results: bool, total: &mut u32) {
    if let Some(system) = body.get_mut("system") {
        match system {
            Value::String(_) => redact_value_string(system, total),
            Value::Array(items) => {
                for item in items {
                    if item.get("type").and_then(Value::as_str) == Some("text") {
                        if let Some(text) = item.get_mut("text") {
                            redact_value_string(text, total);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    for msg in messages {
        if msg.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        let Some(content) = msg.get_mut("content") else {
            continue;
        };
        redact_claude_content(content, include_tool_results, total);
    }
}

fn redact_claude_content(content: &mut Value, include_tool_results: bool, total: &mut u32) {
    match content {
        Value::String(_) => redact_value_string(content, total),
        Value::Array(blocks) => {
            for block in blocks {
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(text) = block.get_mut("text") {
                            redact_value_string(text, total);
                        }
                    }
                    Some("tool_result") if include_tool_results => {
                        if let Some(inner) = block.get_mut("content") {
                            redact_claude_content(inner, true, total);
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn redact_openai_chat(body: &mut Value, include_tool_results: bool, total: &mut u32) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    for msg in messages {
        let role = msg.get("role").and_then(Value::as_str).unwrap_or_default();
        let should_scan = matches!(role, "system" | "developer" | "user")
            || (role == "tool" && include_tool_results);
        if !should_scan {
            continue;
        }
        let Some(content) = msg.get_mut("content") else {
            continue;
        };
        match content {
            Value::String(_) => redact_value_string(content, total),
            Value::Array(parts) => {
                for part in parts {
                    if matches!(
                        part.get("type").and_then(Value::as_str),
                        Some("text" | "input_text")
                    ) {
                        if let Some(text) = part.get_mut("text") {
                            redact_value_string(text, total);
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

fn redact_openai_responses(body: &mut Value, include_tool_results: bool, total: &mut u32) {
    if let Some(instructions) = body.get_mut("instructions") {
        redact_value_string(instructions, total);
    }

    let Some(input) = body.get_mut("input") else {
        return;
    };
    match input {
        Value::String(_) => redact_value_string(input, total),
        Value::Array(items) => {
            for item in items {
                let item_type = item.get("type").and_then(Value::as_str);
                match item_type {
                    Some("function_call_output") => {
                        if include_tool_results {
                            if let Some(output) = item.get_mut("output") {
                                redact_value_string(output, total);
                            }
                        }
                    }
                    Some("function_call" | "reasoning") => {}
                    _ => {
                        let role = item.get("role").and_then(Value::as_str).unwrap_or("user");
                        if !matches!(role, "user" | "system" | "developer") {
                            continue;
                        }
                        if let Some(content) = item.get_mut("content") {
                            match content {
                                Value::String(_) => redact_value_string(content, total),
                                Value::Array(parts) => {
                                    for part in parts {
                                        if matches!(
                                            part.get("type").and_then(Value::as_str),
                                            Some("input_text" | "text")
                                        ) {
                                            if let Some(text) = part.get_mut("text") {
                                                redact_value_string(text, total);
                                            }
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

fn redact_gemini(body: &mut Value, include_tool_results: bool, total: &mut u32) {
    let sys_key = if body.get("systemInstruction").is_some() {
        Some("systemInstruction")
    } else if body.get("system_instruction").is_some() {
        Some("system_instruction")
    } else {
        None
    };
    if let Some(parts) = sys_key
        .and_then(|key| body.get_mut(key))
        .and_then(|s| s.get_mut("parts"))
        .and_then(Value::as_array_mut)
    {
        for part in parts {
            if let Some(text) = part.get_mut("text") {
                redact_value_string(text, total);
            }
        }
    }

    let Some(contents) = body.get_mut("contents").and_then(Value::as_array_mut) else {
        return;
    };
    for turn in contents {
        let role = turn.get("role").and_then(Value::as_str).unwrap_or("user");
        if role != "user" {
            continue;
        }
        let Some(parts) = turn.get_mut("parts").and_then(Value::as_array_mut) else {
            continue;
        };
        for part in parts {
            if part.get("thought").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            if let Some(text) = part.get_mut("text") {
                redact_value_string(text, total);
            }
            if include_tool_results {
                if let Some(resp) = part
                    .get_mut("functionResponse")
                    .and_then(|fr| fr.get_mut("response"))
                {
                    redact_nested_strings(resp, total);
                }
            }
        }
    }
}

fn redact_nested_strings(value: &mut Value, total: &mut u32) {
    match value {
        Value::String(_) => redact_value_string(value, total),
        Value::Array(items) => {
            for item in items {
                redact_nested_strings(item, total);
            }
        }
        Value::Object(map) => {
            for val in map.values_mut() {
                redact_nested_strings(val, total);
            }
        }
        _ => {}
    }
}

// ── Detectors ───────────────────────────────────────────────────────────────

fn merge_spans(mut spans: Vec<Span>) -> Vec<Span> {
    spans.sort_by(|a, b| a.start.cmp(&b.start).then_with(|| b.end.cmp(&a.end)));
    let mut merged: Vec<Span> = Vec::with_capacity(spans.len());
    for span in spans {
        if let Some(last) = merged.last_mut() {
            if span.start <= last.end {
                if span.end > last.end {
                    last.end = span.end;
                }
                if last.kind != Kind::Secret && span.kind == Kind::Secret {
                    last.kind = Kind::Secret;
                }
                continue;
            }
        }
        merged.push(span);
    }
    merged
}

fn is_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
}

fn is_secret_boundary_before(bytes: &[u8], idx: usize) -> bool {
    idx == 0 || !is_token_byte(bytes[idx - 1])
}

fn detect_pem_keys(text: &str, spans: &mut Vec<Span>) {
    let mut pos = 0usize;
    while let Some(rel) = text[pos..].find("-----BEGIN ") {
        let start = pos + rel;
        let rest = &text[start..];
        let Some(header_end) = rest.find("-----") else {
            break;
        };
        let after_begin = &rest[header_end + 5..];
        let Some(header_close) = after_begin.find("-----") else {
            break;
        };
        let label = &after_begin[..header_close];
        if label.contains("PRIVATE KEY") {
            let end_marker = format!("-----END {label}-----");
            let end = rest
                .find(&end_marker)
                .map(|i| start + i + end_marker.len())
                .unwrap_or(text.len());
            spans.push(Span {
                start,
                end,
                kind: Kind::Secret,
            });
            pos = end;
        } else {
            pos = start + 11;
        }
    }
}

fn detect_connection_strings(text: &str, spans: &mut Vec<Span>) {
    const SCHEMES: &[&str] = &[
        "postgres://",
        "postgresql://",
        "mysql://",
        "mongodb://",
        "mongodb+srv://",
        "redis://",
        "rediss://",
        "amqp://",
        "amqps://",
    ];
    let bytes = text.as_bytes();
    for scheme in SCHEMES {
        let mut pos = 0usize;
        while let Some(rel) = text[pos..].find(scheme) {
            let auth_start = pos + rel + scheme.len();
            let mut end = auth_start;
            while end < bytes.len()
                && !bytes[end].is_ascii_whitespace()
                && !matches!(bytes[end], b'"' | b'\'' | b'`' | b')' | b'>')
            {
                end += 1;
            }
            let authority_and_path = &text[auth_start..end];
            if let Some(at_pos) = authority_and_path.find('@') {
                let userinfo = &authority_and_path[..at_pos];
                if let Some(colon_pos) = userinfo.find(':') {
                    let pass_start = auth_start + colon_pos + 1;
                    let pass_end = auth_start + at_pos;
                    if pass_end > pass_start {
                        spans.push(Span {
                            start: pass_start,
                            end: pass_end,
                            kind: Kind::Secret,
                        });
                    }
                }
            }
            pos = end.max(auth_start);
        }
    }
}

fn detect_prefixed_secrets(text: &str, spans: &mut Vec<Span>) {
    const PREFIXES: &[(&str, usize)] = &[
        ("sk-ant-", 20),
        ("sk-proj-", 20),
        ("sk-live-", 20),
        ("sk_live_", 20),
        ("rk_live_", 20),
        ("sk-", 24),
        ("ghp_", 24),
        ("gho_", 24),
        ("ghu_", 24),
        ("ghs_", 24),
        ("ghr_", 24),
        ("github_pat_", 30),
        ("glpat-", 18),
        ("AIza", 32),
        ("AKIA", 20),
        ("ASIA", 20),
        ("xoxb-", 20),
        ("xoxp-", 20),
        ("xoxa-", 20),
        ("xoxr-", 20),
        ("hf_", 24),
        ("npm_", 24),
        ("pypi-", 24),
        ("SG.", 30),
    ];

    let bytes = text.as_bytes();
    for &(prefix, min_len) in PREFIXES {
        let mut pos = 0usize;
        while let Some(rel) = text[pos..].find(prefix) {
            let start = pos + rel;
            if is_secret_boundary_before(bytes, start) {
                let mut end = start + prefix.len();
                while end < bytes.len() && is_token_byte(bytes[end]) {
                    end += 1;
                }
                let token_len = end - start;
                let suffix = &bytes[start + prefix.len()..end];
                let has_mixed = suffix.iter().any(u8::is_ascii_digit)
                    && suffix.iter().any(u8::is_ascii_alphabetic);
                let exact_aws =
                    matches!(prefix, "AKIA" | "ASIA") && token_len == 20 && suffix.iter().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
                if (token_len >= min_len && has_mixed) || exact_aws {
                    spans.push(Span {
                        start,
                        end,
                        kind: Kind::Secret,
                    });
                }
                pos = end;
            } else {
                pos = start + prefix.len();
            }
        }
    }
}

fn detect_jwts(text: &str, spans: &mut Vec<Span>) {
    let bytes = text.as_bytes();
    let mut pos = 0usize;
    while let Some(rel) = text[pos..].find("eyJ") {
        let start = pos + rel;
        if !is_secret_boundary_before(bytes, start) {
            pos = start + 3;
            continue;
        }
        let mut end = start;
        while end < bytes.len()
            && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'-' | b'_' | b'.'))
        {
            end += 1;
        }
        let candidate = &text[start..end];
        let mut parts = candidate.split('.');
        if let (Some(h), Some(p), Some(s), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        {
            if h.len() >= 10 && p.starts_with("eyJ") && p.len() >= 10 && s.len() >= 10 {
                spans.push(Span {
                    start,
                    end,
                    kind: Kind::Secret,
                });
            }
        }
        pos = end.max(start + 3);
    }
}

fn detect_emails(text: &str, spans: &mut Vec<Span>) {
    let bytes = text.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        if b != b'@' {
            continue;
        }
        let mut start = idx;
        while start > 0 && is_email_local(bytes[start - 1]) {
            start -= 1;
        }
        if start == idx || idx - start > 64 {
            continue;
        }
        if bytes[start] == b'.' || bytes[idx - 1] == b'.' {
            continue;
        }
        // Skip URI userinfo (`scheme://user:pass@host`) so connection strings
        // only redact the password and keep `@host` intact.
        if start > 0 && bytes[start - 1] == b':' {
            let line_prefix = &text[..start];
            let last_ws = line_prefix
                .rfind(|c: char| c.is_ascii_whitespace())
                .map_or(0, |i| i + 1);
            if line_prefix[last_ws..].contains("://") {
                continue;
            }
        }
        let mut end = idx + 1;
        while end < bytes.len() && is_email_domain(bytes[end]) {
            end += 1;
        }
        // Trim trailing punctuation dots.
        while end > idx + 1 && bytes[end - 1] == b'.' {
            end -= 1;
        }
        let domain = &text[idx + 1..end];
        if domain.len() < 4 || !domain.contains('.') {
            continue;
        }
        let tld = domain.rsplit('.').next().unwrap_or_default();
        if tld.len() < 2
            || tld.len() > 12
            || !tld.bytes().all(|c| c.is_ascii_alphabetic())
            || matches!(
                tld.to_ascii_lowercase().as_str(),
                "png" | "jpg" | "jpeg" | "gif" | "svg" | "webp" | "css" | "js" | "ts" | "rs"
            )
        {
            continue;
        }
        spans.push(Span {
            start,
            end,
            kind: Kind::Email,
        });
    }
}

fn is_email_local(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-')
}

fn is_email_domain(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')
}

fn detect_numeric_pii(text: &str, spans: &mut Vec<Span>) {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        if i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_') {
            i += 1;
            continue;
        }

        // Check 18-char China Resident ID first (digits + optional trailing X/x).
        if i + 18 <= bytes.len() && is_valid_cn_id(&bytes[i..i + 18]) {
            let after_ok = i + 18 == bytes.len()
                || (!bytes[i + 18].is_ascii_alphanumeric() && bytes[i + 18] != b'_');
            if after_ok {
                spans.push(Span {
                    start: i,
                    end: i + 18,
                    kind: Kind::IdCard,
                });
                i += 18;
                continue;
            }
        }

        // Check bank card (16-19 digits, optionally grouped by single space or hyphen).
        if let Some(end) = match_bank_card(bytes, i) {
            spans.push(Span {
                start: i,
                end,
                kind: Kind::BankCard,
            });
            i = end;
            continue;
        }

        // Check 11-digit China mobile phone (`1[3-9]\d{9}`).
        if i + 11 <= bytes.len()
            && bytes[i] == b'1'
            && matches!(bytes[i + 1], b'3'..=b'9')
            && bytes[i + 2..i + 11].iter().all(u8::is_ascii_digit)
        {
            let after_ok = i + 11 == bytes.len()
                || (!bytes[i + 11].is_ascii_alphanumeric() && bytes[i + 11] != b'_');
            if after_ok {
                spans.push(Span {
                    start: i,
                    end: i + 11,
                    kind: Kind::Phone,
                });
                i += 11;
                continue;
            }
        }

        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
    }
}

fn is_valid_cn_id(slice: &[u8]) -> bool {
    if slice.len() != 18 || slice[0] == b'0' {
        return false;
    }
    if !slice[..17].iter().all(u8::is_ascii_digit) {
        return false;
    }
    let year = parse_digits(&slice[6..10]);
    let month = parse_digits(&slice[10..12]);
    let day = parse_digits(&slice[12..14]);
    if !(1900..=2099).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return false;
    }
    const WEIGHTS: [u32; 17] = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    const CHECK: [u8; 11] = [
        b'1', b'0', b'X', b'9', b'8', b'7', b'6', b'5', b'4', b'3', b'2',
    ];
    let sum: u32 = slice[..17]
        .iter()
        .zip(WEIGHTS.iter())
        .map(|(b, w)| u32::from(b - b'0') * w)
        .sum();
    let expected = CHECK[(sum % 11) as usize];
    slice[17].to_ascii_uppercase() == expected
}

fn parse_digits(slice: &[u8]) -> u32 {
    slice
        .iter()
        .fold(0u32, |acc, b| acc * 10 + u32::from(b - b'0'))
}

fn match_bank_card(bytes: &[u8], start: usize) -> Option<usize> {
    let mut digits = [0u8; 20];
    let mut digit_count = 0usize;
    let mut pos = start;
    let mut prev_sep = false;

    while pos < bytes.len() && digit_count < 20 {
        let b = bytes[pos];
        if b.is_ascii_digit() {
            digits[digit_count] = b - b'0';
            digit_count += 1;
            prev_sep = false;
            pos += 1;
        } else if matches!(b, b' ' | b'-') && !prev_sep && digit_count > 0 {
            prev_sep = true;
            pos += 1;
        } else {
            break;
        }
    }
    if prev_sep {
        pos -= 1;
    }

    if !(16..=19).contains(&digit_count) {
        return None;
    }
    if pos < bytes.len() && (bytes[pos].is_ascii_alphanumeric() || bytes[pos] == b'_') {
        return None;
    }

    let first2 = digits[0] * 10 + digits[1];
    let known_prefix = digits[0] == 4
        || (51..=55).contains(&first2)
        || first2 == 62
        || first2 == 34
        || first2 == 37;
    if !known_prefix {
        return None;
    }

    if !passes_luhn(&digits[..digit_count]) {
        return None;
    }
    Some(pos)
}

fn passes_luhn(digits: &[u8]) -> bool {
    let mut sum = 0u32;
    let mut double = false;
    for &d in digits.iter().rev() {
        let mut val = u32::from(d);
        if double {
            val *= 2;
            if val > 9 {
                val -= 9;
            }
        }
        sum += val;
        double = !double;
    }
    sum % 10 == 0
}

fn detect_public_ipv4(text: &str, spans: &mut Vec<Span>) {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        if i > 0
            && (bytes[i - 1].is_ascii_alphanumeric()
                || matches!(bytes[i - 1], b'.' | b'_'))
        {
            i += 1;
            continue;
        }

        if let Some((octets, end)) = parse_ipv4(bytes, i) {
            let after_ok = end == bytes.len()
                || (!bytes[end].is_ascii_alphanumeric()
                    && !matches!(bytes[end], b'.' | b'_'));
            if after_ok && is_public_ipv4(octets) {
                spans.push(Span {
                    start: i,
                    end,
                    kind: Kind::Ip,
                });
                i = end;
                continue;
            }
        }

        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
    }
}

fn parse_ipv4(bytes: &[u8], start: usize) -> Option<([u8; 4], usize)> {
    let mut pos = start;
    let mut octets = [0u8; 4];
    for (idx, slot) in octets.iter_mut().enumerate() {
        if idx > 0 {
            if pos >= bytes.len() || bytes[pos] != b'.' {
                return None;
            }
            pos += 1;
        }
        let octet_start = pos;
        let mut val: u16 = 0;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() && pos - octet_start < 4 {
            val = val * 10 + u16::from(bytes[pos] - b'0');
            pos += 1;
        }
        let len = pos - octet_start;
        if len == 0 || len > 3 || val > 255 {
            return None;
        }
        // Reject leading zeros (e.g. "01") which are not canonical IPv4 octets.
        if len > 1 && bytes[octet_start] == b'0' {
            return None;
        }
        *slot = val as u8;
    }
    Some((octets, pos))
}

fn is_public_ipv4(o: [u8; 4]) -> bool {
    match o {
        [0, ..] => false,
        [10, ..] => false,
        [100, b, ..] if (64..=127).contains(&b) => false,
        [127, ..] => false,
        [169, 254, ..] => false,
        [172, b, ..] if (16..=31).contains(&b) => false,
        [192, 0, 0 | 2, _] => false,
        [192, 168, ..] => false,
        [198, 18 | 19, ..] => false,
        [198, 51, 100, _] => false,
        [203, 0, 113, _] => false,
        [a, ..] if a >= 224 => false,
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use serde_json::json;

    use super::*;

    #[test]
    fn redacts_secrets_and_high_precision_pii() {
        let input = "Contact alice@example.com or 13812345678, ID 11010519491231002X, \
                     server 8.8.8.8 (not 127.0.0.1 or 192.168.1.1), \
                     key sk-proj-AbCdEf1234567890GhIjKlMnOpQr, \
                     db postgres://admin:s3cr3tPass@db.internal:5432/app";
        let (out, hits) = redact_text(input);
        assert_eq!(hits, 6);
        assert!(out.contains("[EMAIL]"));
        assert!(out.contains("[PHONE]"));
        assert!(out.contains("[ID_CARD]"));
        assert!(out.contains("[IP]"));
        assert!(out.contains("127.0.0.1"));
        assert!(out.contains("192.168.1.1"));
        assert!(out.contains("[SECRET]"));
        assert!(out.contains("postgres://admin:[SECRET]@db.internal:5432/app"));
    }

    #[test]
    fn clean_text_does_not_allocate() {
        let (out, hits) = redact_text("fn main() { let version = \"v1.2.3.4\"; }");
        assert_eq!(hits, 0);
        assert!(matches!(out, Cow::Borrowed(_)));
    }

    #[test]
    fn claude_request_skips_tools_thinking_and_default_tool_results() {
        let raw = serde_json::to_vec(&json!({
            "model": "claude-sonnet-4",
            "system": "Owner is bob@company.com",
            "tools": [{
                "name": "send_mail",
                "description": "Example: noreply@anthropic.com",
                "input_schema": {}
            }],
            "messages": [
                {
                    "role": "user",
                    "content": [
                        { "type": "text", "text": "My key is ghp_1234567890abcdefghijklmnop" },
                        { "type": "tool_result", "tool_use_id": "tu_1", "content": "file has dev@repo.io" }
                    ]
                },
                {
                    "role": "assistant",
                    "content": [
                        { "type": "thinking", "thinking": "alice@example.com", "signature": "sig" }
                    ]
                }
            ]
        }))
        .unwrap();

        let (redacted, summary) = redact_request_bytes(&raw, Format::Claude, false).unwrap();
        assert_eq!(summary.count, 2);
        let parsed: Value = serde_json::from_slice(&redacted).unwrap();
        assert_eq!(parsed["system"], "Owner is [EMAIL]");
        assert_eq!(
            parsed["tools"][0]["description"],
            "Example: noreply@anthropic.com"
        );
        assert_eq!(
            parsed["messages"][0]["content"][0]["text"],
            "My key is [SECRET]"
        );
        assert_eq!(
            parsed["messages"][0]["content"][1]["content"],
            "file has dev@repo.io"
        );
        assert_eq!(
            parsed["messages"][1]["content"][0]["thinking"],
            "alice@example.com"
        );

        // When tool_results = true, tool_result text is also scanned.
        let (redacted_with_tr, summary_tr) =
            redact_request_bytes(&raw, Format::Claude, true).unwrap();
        assert_eq!(summary_tr.count, 3);
        let parsed_tr: Value = serde_json::from_slice(&redacted_with_tr).unwrap();
        assert_eq!(
            parsed_tr["messages"][0]["content"][1]["content"],
            "file has [EMAIL]"
        );
    }
}
