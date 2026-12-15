import type { SessionTranscript, TranscriptPart, TranscriptTurn } from "@any-converter/shared";

export type TrajectoryRowKind = "system" | "user" | "assistant" | "tool" | "image";

export interface TrajectoryRequestMeta {
  number: number;
  requestId: string;
  timestamp: string;
  model: string;
  provider: string;
  status: number;
  ttftMs: number;
  flowMs: number;
  totalMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cumulativeInputTokens: number;
  cumulativeOutputTokens: number;
  costUsd?: number;
  error?: string;
  privacyRedactions: number;
  rectified: boolean;
}

export interface TrajectoryRow {
  /** Stable row index (0..N-1) used for timeline mapping and selection. */
  index: number;
  id: string;
  requestNumber: number;
  request: TrajectoryRequestMeta;
  kind: TrajectoryRowKind;
  /** Tool name for `tool` rows, media type for `image`, otherwise undefined. */
  name?: string;
  callId?: string;
  isError: boolean;
  /** Compact one-line summary shown in the 30px table row. */
  preview: string;
  /** Primary text (user/system/assistant final reply, or tool input JSON). */
  text: string;
  /** Reasoning/thinking text attached to an assistant row. */
  thinkingText?: string;
  /** Paired tool output text (matched across turns via `part.id`). */
  outputText?: string;
  mediaType?: string;
  truncatedChars: number;
  outputTruncatedChars: number;
  /** Parent assistant row index when this is a tool call issued by an assistant. */
  parentAssistantIndex?: number;
  /** Searchable lowercase text blob for instant in-session search. */
  searchHaystack: string;
}

export type TimelineLane = 0 | 1 | 2; // 0 = Input, 1 = Model, 2 = Tools

export interface TimelineSpan {
  rowIndex: number;
  requestNumber: number;
  lane: TimelineLane;
  kind: TrajectoryRowKind;
  isError: boolean;
  /** Position in `[0, 1]` along sequence (equal-width) axis. */
  seqStart: number;
  seqEnd: number;
  /** Position in `[0, 1]` along proportional duration axis. */
  durStart: number;
  durEnd: number;
  /** Fraction `[0, 1]` of this span spent in TTFT (Model spans only). */
  ttftFraction: number | null;
  ttftMs: number;
  flowMs: number;
  totalMs: number;
  outputTokens: number;
  label: string;
}

export interface TimelineTurnBoundary {
  requestNumber: number;
  seqPos: number;
  durPos: number;
}

export interface TrajectoryModel {
  requests: TrajectoryRequestMeta[];
  rows: TrajectoryRow[];
  spans: TimelineSpan[];
  boundaries: TimelineTurnBoundary[];
  defaultSelectedIndex: number | null;
}

/** High-signal argument keys extracted from tool JSON for one-line previews. */
const SUMMARY_KEYS = [
  "file_path",
  "path",
  "Path",
  "TargetFile",
  "AbsolutePath",
  "command",
  "CommandLine",
  "cmd",
  "query",
  "Query",
  "pattern",
  "Pattern",
  "url",
  "Url",
  "uri",
  "filename",
  "name",
  "tool",
  "description",
  "Prompt",
  "prompt",
] as const;

/** Collapse markdown/whitespace into a single compact line for 30px rows. */
export function compactPreview(text: string, maxChars = 160): string {
  const flat = text
    .slice(0, 1024)
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(/[#>*_`~]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= maxChars) {
    return flat;
  }
  return `${flat.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Extract a human-readable one-line summary from a tool_use JSON payload. */
export function summarizeToolArgs(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "{}") {
    return "";
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of SUMMARY_KEYS) {
        const value = record[key];
        if (typeof value === "string" && value.trim() !== "") {
          return compactPreview(value, 140);
        }
      }
      // Fallback: first short string field in the object.
      for (const [key, value] of Object.entries(record)) {
        if (typeof value === "string" && value.trim() !== "") {
          return compactPreview(`${key}: ${value}`, 140);
        }
      }
    }
  } catch {
    // Non-JSON or truncated JSON — fall through to plain preview.
  }
  return compactPreview(trimmed, 140);
}

/** Format throughput (`tok/s`) when flow duration and output tokens are valid. */
export function formatThroughput(outputTokens: number, flowMs: number): string | null {
  if (outputTokens <= 0 || flowMs <= 0) {
    return null;
  }
  const seconds = flowMs / 1000;
  if (seconds < 0.01) {
    return null;
  }
  return `${(outputTokens / seconds).toFixed(1)} tok/s`;
}

/** Format millisecond timing cleanly (`340 ms` / `1.42 s`). */
export function formatTimingMs(ms: number): string {
  if (ms <= 0) {
    return "—";
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

/** Try to pretty-print JSON; returns null when text is not valid JSON object/array. */
export function tryPrettyJson(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) {
    return null;
  }
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return null;
  }
}

function laneFor(kind: TrajectoryRowKind): TimelineLane {
  if (kind === "assistant") return 1;
  if (kind === "tool") return 2;
  return 0;
}

/**
 * Project a backend `SessionTranscript` into a dsh-style TrajectoryModel:
 * - pairs `tool_use` with its cross-turn `tool_result` by `part.id`
 * - consolidates an assistant turn's `thinking` + `text` into one Assistant row
 * - computes both equal-width (`sequence`) and proportional (`duration`) timelines
 */
export function buildTrajectoryModel(transcript: SessionTranscript): TrajectoryModel {
  // Index every tool_result by call id so tool_use in Turn N pairs with tool_result in Turn N+1.
  const resultsById = new Map<string, TranscriptPart>();
  const matchedResultIds = new Set<string>();
  for (const turn of transcript.turns) {
    for (const part of turn.parts) {
      if (part.kind === "tool_result" && part.id) {
        resultsById.set(part.id, part);
      }
    }
  }

  const requests: TrajectoryRequestMeta[] = [];
  const rows: TrajectoryRow[] = [];
  let cumulativeInputTokens = 0;
  let cumulativeOutputTokens = 0;

  for (let turnIdx = 0; turnIdx < transcript.turns.length; turnIdx += 1) {
    const turn: TranscriptTurn = transcript.turns[turnIdx]!;
    const requestNumber = turnIdx + 1;
    cumulativeInputTokens += turn.input_tokens;
    cumulativeOutputTokens += turn.output_tokens;
    const totalMs = Math.max(turn.ttft_ms + turn.flow_ms, turn.flow_ms, turn.ttft_ms);

    const requestMeta: TrajectoryRequestMeta = {
      number: requestNumber,
      requestId: turn.request_id,
      timestamp: turn.timestamp,
      model: turn.model,
      provider: turn.provider,
      status: turn.status,
      ttftMs: turn.ttft_ms,
      flowMs: turn.flow_ms,
      totalMs,
      inputTokens: turn.input_tokens,
      outputTokens: turn.output_tokens,
      cacheReadTokens: turn.cache_read_tokens,
      cumulativeInputTokens,
      cumulativeOutputTokens,
      costUsd: turn.cost_usd,
      error: turn.error,
      privacyRedactions: turn.privacy_redactions ?? 0,
      rectified: Boolean(turn.rectified),
    };
    requests.push(requestMeta);

    const pushRow = (draft: Omit<TrajectoryRow, "index" | "id" | "requestNumber" | "request">) => {
      const index = rows.length;
      rows.push({
        ...draft,
        index,
        id: `${turn.request_id}:${index}`,
        requestNumber,
        request: requestMeta,
      });
      return index;
    };

    // Track current assistant row in this turn so thinking + text merge cleanly,
    // and tool calls emitted in the same turn link back to their assistant row.
    let currentAssistantIdx: number | undefined;
    const turnToolIndices: number[] = [];

    const appendAssistant = (thinkingPart?: TranscriptPart, textPart?: TranscriptPart) => {
      if (currentAssistantIdx !== undefined) {
        const existing = rows[currentAssistantIdx]!;
        if (thinkingPart) {
          existing.thinkingText = existing.thinkingText
            ? `${existing.thinkingText}\n\n${thinkingPart.text}`
            : thinkingPart.text;
          existing.truncatedChars += thinkingPart.cut ?? 0;
        }
        if (textPart) {
          existing.text = existing.text ? `${existing.text}\n\n${textPart.text}` : textPart.text;
          existing.truncatedChars += textPart.cut ?? 0;
        }
        const previewSource = existing.text || existing.thinkingText || "";
        existing.preview = compactPreview(previewSource);
        existing.searchHaystack = `${existing.request.model} ${existing.text} ${existing.thinkingText ?? ""}`.toLowerCase();
        return;
      }

      const text = textPart?.text ?? "";
      const thinkingText = thinkingPart?.text;
      const previewSource = text || thinkingText || turn.error || "";
      currentAssistantIdx = pushRow({
        kind: "assistant",
        isError: turn.status >= 400 || Boolean(turn.error),
        preview: compactPreview(previewSource),
        text,
        thinkingText,
        truncatedChars: (thinkingPart?.cut ?? 0) + (textPart?.cut ?? 0),
        outputTruncatedChars: 0,
        searchHaystack: `${turn.model} ${turn.provider} ${text} ${thinkingText ?? ""} ${turn.error ?? ""}`.toLowerCase(),
      });
    };

    for (const part of turn.parts) {
      if (part.role === "system") {
        currentAssistantIdx = undefined;
        pushRow({
          kind: "system",
          isError: false,
          preview: compactPreview(part.text),
          text: part.text,
          truncatedChars: part.cut ?? 0,
          outputTruncatedChars: 0,
          searchHaystack: `system ${part.text}`.toLowerCase(),
        });
        continue;
      }

      if (part.kind === "image") {
        pushRow({
          kind: "image",
          name: part.media_type ?? "image",
          mediaType: part.media_type,
          isError: false,
          preview: compactPreview(part.text || part.media_type || "image"),
          text: part.text,
          truncatedChars: part.cut ?? 0,
          outputTruncatedChars: 0,
          searchHaystack: `image ${part.media_type ?? ""} ${part.text}`.toLowerCase(),
        });
        continue;
      }

      if (part.kind === "thinking") {
        appendAssistant(part, undefined);
        continue;
      }

      if (part.kind === "tool_use") {
        // Ensure tool calls always have a parent assistant row in this turn (even if model emitted no text).
        if (currentAssistantIdx === undefined) {
          appendAssistant(undefined, undefined);
        }
        const paired = part.id ? resultsById.get(part.id) : undefined;
        if (part.id && paired) {
          matchedResultIds.add(part.id);
        }
        const toolName = part.name || "tool";
        const argSummary = summarizeToolArgs(part.text);
        const toolIndex = pushRow({
          kind: "tool",
          name: toolName,
          callId: part.id,
          isError: Boolean(paired?.is_error),
          preview: argSummary,
          text: part.text,
          outputText: paired?.text,
          truncatedChars: part.cut ?? 0,
          outputTruncatedChars: paired?.cut ?? 0,
          parentAssistantIndex: currentAssistantIdx,
          searchHaystack: `${toolName} ${part.id ?? ""} ${part.text} ${paired?.text ?? ""}`.toLowerCase(),
        });
        turnToolIndices.push(toolIndex);
        continue;
      }

      if (part.kind === "tool_result") {
        // Paired results are already attached to their originating tool_use row.
        if (part.id && (matchedResultIds.has(part.id) || resultsById.has(part.id))) {
          continue;
        }
        // Orphan tool_result (e.g. its tool_use was before the captured window): keep it visible.
        const toolName = part.name || "tool_result";
        pushRow({
          kind: "tool",
          name: toolName,
          callId: part.id,
          isError: Boolean(part.is_error),
          preview: compactPreview(part.text),
          text: "",
          outputText: part.text,
          truncatedChars: 0,
          outputTruncatedChars: part.cut ?? 0,
          searchHaystack: `${toolName} ${part.id ?? ""} ${part.text}`.toLowerCase(),
        });
        continue;
      }

      if (part.role === "assistant") {
        appendAssistant(undefined, part);
        continue;
      }

      // User text (or fallback role).
      currentAssistantIdx = undefined;
      pushRow({
        kind: "user",
        isError: false,
        preview: compactPreview(part.text),
        text: part.text,
        truncatedChars: part.cut ?? 0,
        outputTruncatedChars: 0,
        searchHaystack: `user ${part.text}`.toLowerCase(),
      });
    }

    // If an assistant row emitted only tool calls and no text/thinking, give it a concise preview.
    if (currentAssistantIdx !== undefined) {
      const assistantRow = rows[currentAssistantIdx]!;
      if (!assistantRow.preview && turnToolIndices.length > 0) {
        const toolNames = [
          ...new Set(turnToolIndices.map((idx) => rows[idx]?.name).filter((n): n is string => Boolean(n))),
        ];
        assistantRow.preview = toolNames.join(", ");
      }
    } else if (turn.status >= 400 || turn.error) {
      // Failed request with no assistant parts at all: surface an error assistant row.
      pushRow({
        kind: "assistant",
        isError: true,
        preview: compactPreview(turn.error || `HTTP ${turn.status}`),
        text: turn.error || `HTTP ${turn.status}`,
        truncatedChars: 0,
        outputTruncatedChars: 0,
        searchHaystack: `${turn.model} ${turn.status} ${turn.error ?? ""}`.toLowerCase(),
      });
    }
  }

  // Build timeline spans (both equal-width sequence and proportional duration projections).
  const count = Math.max(1, rows.length);
  const weights = rows.map((row) => {
    if (row.kind === "assistant") {
      return Math.max(120, row.request.totalMs);
    }
    if (row.kind === "tool") {
      return 180;
    }
    return 90;
  });
  const totalWeight = weights.reduce((acc, w) => acc + w, 0) || 1;

  const spans: TimelineSpan[] = [];
  const boundaries: TimelineTurnBoundary[] = [];
  let accWeight = 0;
  let lastRequestNum = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const weight = weights[i]!;
    const seqStart = i / count;
    const seqEnd = (i + 1) / count;
    const durStart = accWeight / totalWeight;
    accWeight += weight;
    const durEnd = accWeight / totalWeight;

    if (row.requestNumber !== lastRequestNum) {
      if (lastRequestNum !== 0) {
        boundaries.push({
          requestNumber: row.requestNumber,
          seqPos: seqStart,
          durPos: durStart,
        });
      }
      lastRequestNum = row.requestNumber;
    }

    const ttftFraction =
      row.kind === "assistant" && row.request.ttftMs > 0 && row.request.totalMs > 0
        ? Math.min(1, row.request.ttftMs / row.request.totalMs)
        : null;

    spans.push({
      rowIndex: row.index,
      requestNumber: row.requestNumber,
      lane: laneFor(row.kind),
      kind: row.kind,
      isError: row.isError,
      seqStart,
      seqEnd,
      durStart,
      durEnd,
      ttftFraction,
      ttftMs: row.kind === "assistant" ? row.request.ttftMs : 0,
      flowMs: row.kind === "assistant" ? row.request.flowMs : 0,
      totalMs: row.kind === "assistant" ? row.request.totalMs : 0,
      outputTokens: row.kind === "assistant" ? row.request.outputTokens : 0,
      label: row.name ? `${row.name}${row.preview ? ` · ${row.preview}` : ""}` : row.preview || row.kind,
    });
  }

  // Default selection: first error row if any, else last assistant row, else last row.
  const firstError = rows.find((r) => r.isError);
  let defaultSelectedIndex: number | null = null;
  if (firstError) {
    defaultSelectedIndex = firstError.index;
  } else {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i]?.kind === "assistant") {
        defaultSelectedIndex = i;
        break;
      }
    }
    if (defaultSelectedIndex === null && rows.length > 0) {
      defaultSelectedIndex = rows.length - 1;
    }
  }

  return {
    requests,
    rows,
    spans,
    boundaries,
    defaultSelectedIndex,
  };
}
