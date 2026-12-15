//! Minimal-invasive thinking signature rectifier for Anthropic / compatible
//! upstreams. When an upstream rejects a request due to an invalid/missing
//! thinking signature or malformed thinking block ordering, strips the
//! offending thinking/signature fields so the proxy can retry once cleanly.

use serde_json::Value;

/// Summary of mutations performed by [`rectify_anthropic_request`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RectifyResult {
    pub applied: bool,
    pub removed_thinking_blocks: usize,
    pub removed_redacted_thinking_blocks: usize,
    pub removed_signature_fields: usize,
    pub removed_top_level_thinking: bool,
}

/// Detect whether an upstream 400/422 error body indicates a thinking signature
/// or thinking block ordering validation error that can be rectified safely.
pub fn should_rectify_thinking_signature(error_message: &str) -> bool {
    let lower = error_message.to_ascii_lowercase();

    // 1. "Invalid 'signature' in 'thinking' block"
    if lower.contains("invalid")
        && lower.contains("signature")
        && lower.contains("thinking")
        && lower.contains("block")
    {
        return true;
    }

    // 2. Gemini / third-party "Thought signature is not valid"
    if lower.contains("thought signature")
        && (lower.contains("not valid") || lower.contains("invalid"))
    {
        return true;
    }

    // 3. "assistant message must start with a thinking block"
    if lower.contains("must start with a thinking block") {
        return true;
    }

    // 4. "Expected `thinking` or `redacted_thinking`, but found `tool_use`"
    if lower.contains("expected")
        && (lower.contains("thinking") || lower.contains("redacted_thinking"))
        && lower.contains("found")
        && lower.contains("tool_use")
    {
        return true;
    }

    // 5. "signature: Field required" / "Extra inputs are not permitted"
    if lower.contains("signature")
        && (lower.contains("field required") || lower.contains("extra inputs are not permitted"))
    {
        return true;
    }

    // 6. "thinking or redacted_thinking blocks ... cannot be modified"
    if (lower.contains("thinking") || lower.contains("redacted_thinking"))
        && lower.contains("cannot be modified")
    {
        return true;
    }

    false
}

/// Mutate an Anthropic Messages JSON body in place to remove invalid thinking
/// blocks and stray signatures while preserving all text and tool blocks.
pub fn rectify_anthropic_request(body: &mut Value) -> RectifyResult {
    let mut result = RectifyResult::default();

    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return result;
    };

    for msg in messages.iter_mut() {
        let Some(content) = msg.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };

        let mut new_content = Vec::with_capacity(content.len());
        let mut modified = false;

        for block in content.iter() {
            match block.get("type").and_then(Value::as_str) {
                Some("thinking") => {
                    result.removed_thinking_blocks += 1;
                    modified = true;
                    continue;
                }
                Some("redacted_thinking") => {
                    result.removed_redacted_thinking_blocks += 1;
                    modified = true;
                    continue;
                }
                _ => {}
            }

            if block.get("signature").is_some() {
                if let Some(mut obj) = block.as_object().cloned() {
                    obj.remove("signature");
                    result.removed_signature_fields += 1;
                    modified = true;
                    new_content.push(Value::Object(obj));
                    continue;
                }
            }

            new_content.push(block.clone());
        }

        if modified {
            result.applied = true;
            *content = new_content;
        }
    }

    if should_remove_top_level_thinking(body) {
        if let Some(obj) = body.as_object_mut() {
            obj.remove("thinking");
            result.removed_top_level_thinking = true;
            result.applied = true;
        }
    }

    result
}

fn should_remove_top_level_thinking(body: &Value) -> bool {
    let thinking_type = body
        .get("thinking")
        .and_then(|t| t.get("type"))
        .and_then(Value::as_str);
    if !matches!(thinking_type, Some("enabled" | "adaptive")) {
        return false;
    }

    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return false;
    };

    // If the latest assistant turn contains tool_use and no longer starts with
    // a thinking block, Anthropic rejects the request unless `thinking` is off.
    let Some(last_assistant) = messages
        .iter()
        .rev()
        .find(|m| m.get("role").and_then(Value::as_str) == Some("assistant"))
    else {
        return false;
    };

    let Some(blocks) = last_assistant.get("content").and_then(Value::as_array) else {
        return false;
    };

    let has_tool_use = blocks
        .iter()
        .any(|b| b.get("type").and_then(Value::as_str) == Some("tool_use"));
    let starts_with_thinking = blocks
        .first()
        .and_then(|b| b.get("type"))
        .and_then(Value::as_str)
        .is_some_and(|t| matches!(t, "thinking" | "redacted_thinking"));

    has_tool_use && !starts_with_thinking
}

/// Convenience helper operating on raw JSON bytes. Returns `Some((new_bytes, result))`
/// only when at least one change was applied.
pub fn rectify_anthropic_bytes(bytes: &[u8]) -> Option<(Vec<u8>, RectifyResult)> {
    let mut value: Value = serde_json::from_slice(bytes).ok()?;
    let result = rectify_anthropic_request(&mut value);
    if !result.applied {
        return None;
    }
    let encoded = serde_json::to_vec(&value).ok()?;
    Some((encoded, result))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use serde_json::json;

    use super::*;

    #[test]
    fn matches_known_signature_errors_and_ignores_unrelated_400s() {
        assert!(should_rectify_thinking_signature(
            "Invalid 'signature' in 'thinking' block"
        ));
        assert!(should_rectify_thinking_signature(
            "Expected `thinking` or `redacted_thinking`, but found `tool_use`"
        ));
        assert!(should_rectify_thinking_signature(
            "Unable to submit request because Thought signature is not valid"
        ));
        assert!(!should_rectify_thinking_signature(
            "max_tokens: must be less than 8192"
        ));
    }

    #[test]
    fn strips_thinking_blocks_stray_signatures_and_top_level_thinking_on_tool_chain() {
        let mut body = json!({
            "model": "claude-sonnet-4",
            "thinking": { "type": "enabled", "budget_tokens": 4096 },
            "messages": [
                { "role": "user", "content": "run ls" },
                {
                    "role": "assistant",
                    "content": [
                        { "type": "thinking", "thinking": "hmm", "signature": "bad-sig" },
                        { "type": "redacted_thinking", "data": "abc" },
                        { "type": "text", "text": "ok", "signature": "stray" },
                        { "type": "tool_use", "id": "tu_1", "name": "bash", "input": {} }
                    ]
                },
                {
                    "role": "user",
                    "content": [{ "type": "tool_result", "tool_use_id": "tu_1", "content": "done" }]
                }
            ]
        });

        let res = rectify_anthropic_request(&mut body);
        assert!(res.applied);
        assert_eq!(res.removed_thinking_blocks, 1);
        assert_eq!(res.removed_redacted_thinking_blocks, 1);
        assert_eq!(res.removed_signature_fields, 1);
        assert!(res.removed_top_level_thinking);
        assert!(body.get("thinking").is_none());

        let content = body["messages"][1]["content"].as_array().unwrap();
        assert_eq!(content.len(), 2);
        assert_eq!(content[0]["type"], "text");
        assert!(content[0].get("signature").is_none());
        assert_eq!(content[1]["type"], "tool_use");
    }
}
