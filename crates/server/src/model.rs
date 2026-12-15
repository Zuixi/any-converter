use any_converter_core::convert::Format;
use serde_json::Value;

pub(crate) fn strip_private_fields(body: &[u8]) -> Vec<u8> {
    if let Ok(mut val) = serde_json::from_slice::<serde_json::Value>(body) {
        if let Some(obj) = val.as_object_mut() {
            obj.retain(|key, _| !key.starts_with('_'));
        }
        serde_json::to_vec(&val).unwrap_or_else(|_| body.to_vec())
    } else {
        body.to_vec()
    }
}

const ANTHROPIC_BILLING_HEADER_PREFIX: &str = "x-anthropic-billing-header:";

fn strip_leading_billing_header_line(text: &str) -> &str {
    if !text.starts_with(ANTHROPIC_BILLING_HEADER_PREFIX) {
        return text;
    }
    let Some(line_end) = text.bytes().position(|b| b == b'\n' || b == b'\r') else {
        return "";
    };
    let bytes = text.as_bytes();
    let mut rest_start = line_end + 1;
    if bytes[line_end] == b'\r' && bytes.get(line_end + 1) == Some(&b'\n') {
        rest_start += 1;
    }
    let rest = &text[rest_start..];
    rest.strip_prefix("\r\n")
        .or_else(|| rest.strip_prefix('\n'))
        .or_else(|| rest.strip_prefix('\r'))
        .unwrap_or(rest)
}

/// Strip Claude Code's rotating `x-anthropic-billing-header:` prefix from
/// Claude request `system` prompts at the proxy edge so cross-format prompt
/// prefix caching stays stable while `any-converter-core` remains a pure
/// format converter.
pub(crate) fn strip_claude_billing_header(body: &[u8]) -> Option<Vec<u8>> {
    // Fast path: avoid JSON parsing when the prefix is absent.
    if !body
        .windows(ANTHROPIC_BILLING_HEADER_PREFIX.len())
        .any(|w| w == ANTHROPIC_BILLING_HEADER_PREFIX.as_bytes())
    {
        return None;
    }
    let mut val: Value = serde_json::from_slice(body).ok()?;
    let obj = val.as_object_mut()?;
    let system = obj.get_mut("system")?;
    let mut changed = false;

    match system {
        Value::String(text) => {
            let stripped = strip_leading_billing_header_line(text);
            if stripped.len() != text.len() {
                changed = true;
                if stripped.is_empty() {
                    obj.remove("system");
                } else {
                    *text = stripped.to_string();
                }
            }
        }
        Value::Array(items) => {
            items.retain_mut(|item| {
                let Some(block) = item.as_object_mut() else {
                    return true;
                };
                let Some(Value::String(text)) = block.get_mut("text") else {
                    return true;
                };
                let stripped = strip_leading_billing_header_line(text);
                if stripped.len() == text.len() {
                    return true;
                }
                changed = true;
                if stripped.is_empty() {
                    false
                } else {
                    *text = stripped.to_string();
                    true
                }
            });
            if changed && items.is_empty() {
                obj.remove("system");
            }
        }
        _ => {}
    }

    if !changed {
        return None;
    }
    serde_json::to_vec(&val).ok()
}

pub(crate) fn extract_model_from_body(body: &[u8]) -> Option<String> {
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v.get("model").and_then(|m| m.as_str()).map(str::to_string))
}

pub(crate) fn patch_model_in_body(
    body: &mut Vec<u8>,
    format: Format,
    model: &str,
) -> Result<(), serde_json::Error> {
    let mut value: Value = serde_json::from_slice(body)?;
    match format {
        Format::Gemini => {
            if value.get("model").is_some() {
                value["model"] = Value::String(model.to_string());
            }
        }
        _ => {
            value["model"] = Value::String(model.to_string());
        }
    }
    *body = serde_json::to_vec(&value)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_strip_private_fields_removes_underscore_keys() {
        let body = br#"{"model":"gpt-4.1","_stream_tokens":true,"messages":[]}"#;
        let result = strip_private_fields(body);
        let parsed: serde_json::Value = serde_json::from_slice(&result).unwrap();
        assert!(parsed.get("model").is_some());
        assert!(parsed.get("messages").is_some());
        assert!(parsed.get("_stream_tokens").is_none());
    }

    #[test]
    fn test_strip_private_fields_preserves_normal_keys() {
        let body = br#"{"model":"gpt-4.1","stream":true}"#;
        let result = strip_private_fields(body);
        let parsed: serde_json::Value = serde_json::from_slice(&result).unwrap();
        assert_eq!(parsed.get("model").unwrap().as_str().unwrap(), "gpt-4.1");
        assert!(parsed.get("stream").unwrap().as_bool().unwrap());
    }

    #[test]
    fn test_strip_claude_billing_header_only_strips_leading_line() {
        let body = br#"{
            "model": "claude-sonnet-4",
            "max_tokens": 1024,
            "system": [
                {"type": "text", "text": "x-anthropic-billing-header: cc_version=2.1; cch=abc123;"},
                {"type": "text", "text": "x-anthropic-billing-header: cch=xyz;\n\nYou are helpful."},
                {"type": "text", "text": "Keep inline mention: x-anthropic-billing-header: literal"}
            ],
            "messages": [{"role": "user", "content": "hi"}]
        }"#;
        let patched = strip_claude_billing_header(body).unwrap();
        let parsed: Value = serde_json::from_slice(&patched).unwrap();
        let blocks = parsed["system"].as_array().unwrap();
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["text"], "You are helpful.");
        assert_eq!(
            blocks[1]["text"],
            "Keep inline mention: x-anthropic-billing-header: literal"
        );
    }

    #[test]
    fn test_strip_claude_billing_header_fast_path_returns_none() {
        let body = br#"{"model":"claude-sonnet-4","system":"You are helpful.","messages":[]}"#;
        assert!(strip_claude_billing_header(body).is_none());
    }
}
