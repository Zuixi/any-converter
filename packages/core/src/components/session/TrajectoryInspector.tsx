import { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { formatCostUsd, formatTimestamp } from "@any-converter/shared";
import { AlertBanner, Badge, Button, SegmentedControl } from "@any-converter/ui";

import { useI18n } from "../../i18n";
import {
  formatThroughput,
  formatTimingMs,
  tryPrettyJson,
  type TrajectoryRequestMeta,
  type TrajectoryRow,
} from "./trajectory-model";

type InspectorTab = "overview" | "rendered" | "raw" | "input" | "output";

export type InspectorTarget =
  | { type: "row"; row: TrajectoryRow }
  | { type: "request"; request: TrajectoryRequestMeta };

export interface TrajectoryInspectorProps {
  target: InspectorTarget | null;
  onClose: () => void;
  onSelectRequest?: (request: TrajectoryRequestMeta) => void;
}

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={() => void copy()}>
      {copied ? t("logs.inspector.copied") : t("logs.inspector.copy")}
    </Button>
  );
}

function CodePayload({
  text,
  truncatedChars = 0,
  isError = false,
}: {
  text: string;
  truncatedChars?: number;
  isError?: boolean;
}) {
  const { t } = useI18n();
  const [wrap, setWrap] = useState(true);
  const formatted = useMemo(() => tryPrettyJson(text) ?? text, [text]);

  return (
    <div className="grid gap-1.5">
      <div className="flex items-center justify-end gap-1">
        <Button
          size="sm"
          variant={wrap ? "secondary" : "ghost"}
          className="h-6 px-2 text-[11px]"
          onClick={() => setWrap((v) => !v)}
        >
          {t("logs.inspector.wrap")}
        </Button>
        <CopyButton text={formatted} />
      </div>
      <pre
        className={`max-h-[60vh] overflow-auto rounded-lg border p-3 font-mono text-xs leading-relaxed ${
          wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"
        } ${isError ? "border-drift/40 bg-drift-soft/40 text-drift" : "bg-muted/35 text-foreground"}`}
      >
        {formatted}
      </pre>
      {truncatedChars > 0 && (
        <p className="text-[11px] text-muted-foreground">
          {t("logs.inspector.truncated").replace("{count}", truncatedChars.toLocaleString())}
        </p>
      )}
    </div>
  );
}

export function MarkdownBody({ text, compact = false }: { text: string; compact?: boolean }) {
  return (
    <div
      className={`min-w-0 [overflow-wrap:anywhere] ${
        compact ? "text-xs leading-5" : "text-[13px] leading-6"
      } [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[12px] [&_h1]:mt-3 [&_h1]:font-semibold [&_h2]:mt-3 [&_h2]:font-semibold [&_h3]:mt-2 [&_h3]:font-semibold [&_li]:my-0.5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1.5 [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:bg-muted/50 [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_table]:text-xs [&_td]:border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:bg-muted/50 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 ${
        compact ? "[&_h1]:text-xs [&_h2]:text-xs [&_h3]:text-xs" : "[&_h1]:text-base [&_h2]:text-sm [&_h3]:text-[13px]"
      }`}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </div>
  );
}

function MetricPair({ label, value, tone }: { label: string; value: React.ReactNode; tone?: "ok" | "drift" }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border/60 py-1.5 last:border-b-0">
      <dt className="shrink-0 text-xs text-muted-foreground">{label}</dt>
      <dd
        className={`min-w-0 truncate text-right text-xs font-medium tabular-nums ${
          tone === "drift" ? "text-drift" : tone === "ok" ? "text-ok" : "text-foreground"
        }`}
      >
        {value}
      </dd>
    </div>
  );
}

function tabsFor(target: InspectorTarget): InspectorTab[] {
  if (target.type === "request") {
    return ["overview"];
  }
  switch (target.row.kind) {
    case "assistant":
      return ["overview", "rendered", "raw"];
    case "tool":
      return ["overview", "input", "output"];
    case "user":
    case "system":
      return ["overview", "raw"];
    case "image":
      return ["overview"];
  }
}

/** Local record inspector pane docked to the right of the trajectory table. */
export function TrajectoryInspector({ target, onClose, onSelectRequest }: TrajectoryInspectorProps) {
  const { t, language } = useI18n();
  const [tab, setTab] = useState<InspectorTab>("overview");
  const [thinkingOpen, setThinkingOpen] = useState(false);

  const availableTabs = useMemo(() => (target ? tabsFor(target) : []), [target]);

  useEffect(() => {
    if (!availableTabs.includes(tab)) {
      setTab(availableTabs[0] ?? "overview");
    }
  }, [availableTabs, tab]);

  if (!target) {
    return (
      <aside className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
        {t("logs.inspector.selectHint")}
      </aside>
    );
  }

  const tabLabels: Record<InspectorTab, string> = {
    overview: t("logs.inspector.overview"),
    rendered: t("logs.inspector.rendered"),
    raw: t("logs.inspector.raw"),
    input: t("logs.inspector.input"),
    output: t("logs.inspector.output"),
  };

  if (target.type === "request") {
    const req = target.request;
    const failed = req.status >= 400 || Boolean(req.error);
    const tps = formatThroughput(req.outputTokens, req.flowMs);

    return (
      <aside className="flex h-full min-h-0 flex-col bg-background">
        <div className="flex items-center justify-between gap-2 border-b px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-semibold">
              {t("logs.inspector.request")} #{req.number}
            </span>
            <Badge variant={failed ? "drift" : "ok"}>{req.status}</Badge>
            {req.privacyRedactions > 0 && (
              <Badge variant="secondary">
                {language === "zh-CN"
                  ? `已脱敏 ${req.privacyRedactions} 处`
                  : `Redacted ×${req.privacyRedactions}`}
              </Badge>
            )}
            {req.rectified && (
              <Badge variant="secondary">
                {language === "zh-CN" ? "已整流" : "Rectified"}
              </Badge>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("logs.drawer.close")}
            className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            ✕
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <dl className="rounded-lg border bg-card px-3 py-1">
            <MetricPair label={t("logs.inspector.model")} value={req.model} />
            {req.provider && <MetricPair label={t("logs.inspector.provider")} value={req.provider} />}
            <MetricPair
              label={t("logs.inspector.status")}
              value={`${req.status} · ${failed ? t("logs.inspector.statusError") : t("logs.inspector.statusOk")}`}
              tone={failed ? "drift" : "ok"}
            />
            <MetricPair label={t("logs.table.lastActive")} value={formatTimestamp(req.timestamp)} />
            <MetricPair label={t("logs.inspector.ttft")} value={formatTimingMs(req.ttftMs)} />
            <MetricPair label={t("logs.inspector.generation")} value={formatTimingMs(req.flowMs)} />
            <MetricPair label={t("logs.inspector.totalTime")} value={formatTimingMs(req.totalMs)} />
            {tps && <MetricPair label={t("logs.inspector.throughput")} value={tps} />}
            <MetricPair
              label={t("logs.inspector.tokens")}
              value={`${req.inputTokens.toLocaleString()} / ${req.outputTokens.toLocaleString()}${
                req.cacheReadTokens > 0 ? ` (${t("logs.cacheShort")} ${req.cacheReadTokens.toLocaleString()})` : ""
              }`}
            />
            <MetricPair
              label={t("logs.inspector.cumulativeTokens")}
              value={`${req.cumulativeInputTokens.toLocaleString()} / ${req.cumulativeOutputTokens.toLocaleString()}`}
            />
            {req.costUsd !== undefined && (
              <MetricPair label={t("logs.inspector.cost")} value={formatCostUsd(req.costUsd)} />
            )}
          </dl>

          {req.error && (
            <div className="mt-3">
              <AlertBanner tone="error">{req.error}</AlertBanner>
            </div>
          )}
        </div>
      </aside>
    );
  }

  const { row } = target;
  const req = row.request;
  const tps = row.kind === "assistant" ? formatThroughput(req.outputTokens, req.flowMs) : null;

  const headingTitle =
    row.kind === "tool"
      ? row.name || t("logs.toolCall")
      : row.kind === "assistant"
        ? t("logs.role.assistant")
        : row.kind === "user"
          ? t("logs.role.user")
          : row.kind === "system"
            ? t("logs.systemPrompt")
            : t("logs.image");

  return (
    <aside className="flex h-full min-h-0 flex-col bg-background">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-[13px] font-semibold">{headingTitle}</span>
          <Badge variant={row.isError ? "drift" : "ok"}>
            {row.isError ? t("logs.inspector.statusError") : t("logs.inspector.statusOk")}
          </Badge>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("logs.drawer.close")}
          className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          ✕
        </button>
      </div>

      {/* Tabs */}
      {availableTabs.length > 1 && (
        <div className="border-b px-4 py-2">
          <SegmentedControl
            options={availableTabs.map((id) => ({ value: id, label: tabLabels[id] }))}
            value={tab}
            onChange={setTab}
          />
        </div>
      )}

      {/* Body */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {tab === "overview" && (
          <>
            <dl className="rounded-lg border bg-card px-3 py-1">
              <MetricPair
                label={t("logs.inspector.request")}
                value={
                  onSelectRequest ? (
                    <button
                      type="button"
                      className="text-primary underline-offset-2 hover:underline"
                      onClick={() => onSelectRequest(req)}
                    >
                      #{req.number} · {req.model} →
                    </button>
                  ) : (
                    `#${req.number} · ${req.model}`
                  )
                }
              />
              {row.callId && (
                <MetricPair
                  label={t("logs.inspector.callId")}
                  value={<code className="font-mono text-[11px]">{row.callId}</code>}
                />
              )}
              {row.kind === "assistant" && (
                <>
                  <MetricPair
                    label={t("logs.inspector.tokens")}
                    value={`${req.inputTokens.toLocaleString()} / ${req.outputTokens.toLocaleString()}${
                      req.cacheReadTokens > 0
                        ? ` (${t("logs.cacheShort")} ${req.cacheReadTokens.toLocaleString()})`
                        : ""
                    }`}
                  />
                  <MetricPair
                    label={t("logs.inspector.totalTime")}
                    value={`${formatTimingMs(req.totalMs)}${
                      req.ttftMs > 0 ? ` (TTFT ${formatTimingMs(req.ttftMs)})` : ""
                    }`}
                  />
                  {tps && <MetricPair label={t("logs.inspector.throughput")} value={tps} />}
                  {req.costUsd !== undefined && (
                    <MetricPair label={t("logs.inspector.cost")} value={formatCostUsd(req.costUsd)} />
                  )}
                  {req.privacyRedactions > 0 && (
                    <MetricPair
                      label={language === "zh-CN" ? "隐私脱敏" : "Privacy filter"}
                      value={
                        language === "zh-CN"
                          ? `已脱敏 ${req.privacyRedactions} 处`
                          : `${req.privacyRedactions} redacted`
                      }
                    />
                  )}
                  {req.rectified && (
                    <MetricPair
                      label={language === "zh-CN" ? "思考签名整流" : "Rectifier"}
                      value={language === "zh-CN" ? "已自动剥离并重试" : "Auto-stripped & retried"}
                    />
                  )}
                </>
              )}
              {row.kind === "image" && row.mediaType && (
                <MetricPair label={t("logs.image")} value={row.mediaType} />
              )}
            </dl>

            {/* Assistant thinking + rendered preview */}
            {row.kind === "assistant" && (
              <>
                {row.thinkingText && (
                  <div className="rounded-lg border bg-muted/35 p-3">
                    <button
                      type="button"
                      className="flex w-full items-center justify-between gap-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
                      onClick={() => setThinkingOpen((v) => !v)}
                    >
                      <span>
                        {t("logs.thinking")} · {row.thinkingText.length.toLocaleString()} chars
                      </span>
                      <span>{thinkingOpen ? t("logs.collapse") : t("logs.expand")}</span>
                    </button>
                    {thinkingOpen && (
                      <div className="mt-2 border-t pt-2 text-muted-foreground">
                        <MarkdownBody text={row.thinkingText} compact />
                      </div>
                    )}
                  </div>
                )}
                {row.text && (
                  <div className="rounded-lg border bg-card p-3.5">
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-muted-foreground">
                        {t("logs.role.assistant")}
                      </span>
                      <CopyButton text={row.text} />
                    </div>
                    <MarkdownBody text={row.text} />
                  </div>
                )}
                {req.error && <AlertBanner tone="error">{req.error}</AlertBanner>}
              </>
            )}

            {/* Tool brief input + output */}
            {row.kind === "tool" && (
              <div className="grid gap-3">
                {row.text && (
                  <div className="grid gap-1">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-muted-foreground">
                        {t("logs.inspector.input")}
                      </span>
                      <button
                        type="button"
                        className="text-xs text-primary hover:underline"
                        onClick={() => setTab("input")}
                      >
                        {t("logs.expand")} →
                      </button>
                    </div>
                    <CodePayload text={row.text} truncatedChars={row.truncatedChars} />
                  </div>
                )}

                <div className="grid gap-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-muted-foreground">
                      {t("logs.inspector.output")}
                    </span>
                    {row.outputText && (
                      <button
                        type="button"
                        className="text-xs text-primary hover:underline"
                        onClick={() => setTab("output")}
                      >
                        {t("logs.expand")} →
                      </button>
                    )}
                  </div>
                  {row.outputText !== undefined ? (
                    <CodePayload
                      text={row.outputText}
                      truncatedChars={row.outputTruncatedChars}
                      isError={row.isError}
                    />
                  ) : (
                    <p className="rounded-lg border border-dashed px-3 py-3 text-xs text-muted-foreground">
                      {t("logs.inspector.noOutput")}
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* User / System / Image */}
            {(row.kind === "user" || row.kind === "system" || row.kind === "image") && (
              <div className="rounded-lg border bg-card p-3.5">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-muted-foreground">
                    {headingTitle}
                  </span>
                  <CopyButton text={row.text} />
                </div>
                {row.kind === "user" ? (
                  <MarkdownBody text={row.text} />
                ) : (
                  <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
                    {row.text}
                  </pre>
                )}
              </div>
            )}
          </>
        )}

        {tab === "rendered" && (
          <div className="grid gap-3">
            {row.thinkingText && (
              <details className="rounded-lg border bg-muted/35 p-3">
                <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                  {t("logs.thinking")}
                </summary>
                <div className="mt-2 border-t pt-2 text-muted-foreground">
                  <MarkdownBody text={row.thinkingText} compact />
                </div>
              </details>
            )}
            <div className="rounded-lg border bg-card p-4">
              <div className="mb-2 flex justify-end">
                <CopyButton text={row.text} />
              </div>
              <MarkdownBody text={row.text || "—"} />
            </div>
          </div>
        )}

        {tab === "raw" && (
          <CodePayload
            text={row.thinkingText ? `<thinking>\n${row.thinkingText}\n</thinking>\n\n${row.text}` : row.text}
            truncatedChars={row.truncatedChars}
          />
        )}

        {tab === "input" && <CodePayload text={row.text} truncatedChars={row.truncatedChars} />}

        {tab === "output" &&
          (row.outputText !== undefined ? (
            <CodePayload
              text={row.outputText}
              truncatedChars={row.outputTruncatedChars}
              isError={row.isError}
            />
          ) : (
            <p className="rounded-lg border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
              {t("logs.inspector.noOutput")}
            </p>
          ))}
      </div>
    </aside>
  );
}
