import { useState } from "react";

import { formatCostUsd } from "@any-converter/shared";
import { AlertBanner, Badge } from "@any-converter/ui";

import { useI18n } from "../../i18n";
import { MarkdownBody } from "./TrajectoryInspector";
import { formatTimingMs, tryPrettyJson, type TrajectoryModel, type TrajectoryRow } from "./trajectory-model";

export interface TrajectoryThreadViewProps {
  model: TrajectoryModel;
  onInspectRow: (rowIndex: number) => void;
}

function ToolStepCard({
  row,
  onInspect,
}: {
  row: TrajectoryRow;
  onInspect: () => void;
}) {
  const { t } = useI18n();
  // Errors auto-expand so failures stand out immediately.
  const [open, setOpen] = useState(row.isError);
  const prettyInput = tryPrettyJson(row.text) ?? row.text;
  const prettyOutput = row.outputText ? (tryPrettyJson(row.outputText) ?? row.outputText) : undefined;

  return (
    <div
      className={`overflow-hidden rounded-lg border ${
        row.isError ? "border-drift/40 bg-drift-soft/25" : "bg-card"
      }`}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span
            className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
              row.isError ? "bg-drift-soft text-drift" : "bg-ok-soft text-ok"
            }`}
            aria-hidden="true"
          >
            {row.isError ? "✕" : "✓"}
          </span>
          <code className="shrink-0 font-mono text-xs font-semibold">{row.name}</code>
          {row.preview && (
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
              {row.preview}
            </span>
          )}
          <span className="shrink-0 text-[11px] text-muted-foreground">{open ? "▾" : "▸"}</span>
        </button>
        <button
          type="button"
          onClick={onInspect}
          className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("logs.drawer.mode.trajectory")} ↗
        </button>
      </div>

      {open && (
        <div className="grid gap-2 border-t bg-muted/25 p-3 text-xs">
          {prettyInput && (
            <div className="grid gap-1">
              <span className="text-[10px] font-semibold uppercase tracking-[0.05em] text-muted-foreground">
                {t("logs.inspector.input")}
              </span>
              <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded-md border bg-background p-2 font-mono text-[11px] leading-relaxed [overflow-wrap:anywhere]">
                {prettyInput}
              </pre>
            </div>
          )}
          {prettyOutput !== undefined && (
            <div className="grid gap-1">
              <span className="text-[10px] font-semibold uppercase tracking-[0.05em] text-muted-foreground">
                {t("logs.inspector.output")}
              </span>
              <pre
                className={`max-h-64 overflow-auto whitespace-pre-wrap rounded-md border p-2 font-mono text-[11px] leading-relaxed [overflow-wrap:anywhere] ${
                  row.isError ? "border-drift/40 bg-drift-soft/40 text-drift" : "bg-background"
                }`}
              >
                {prettyOutput}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Linear "Conversation Reading" view inside the Session Drawer:
 * - System prompts collapsed into a top pill
 * - User messages cleanly framed
 * - Thinking + paired tool calls rendered as structured Agent execution steps
 * - Assistant replies rendered as Markdown with subtle per-turn metrics
 */
export function TrajectoryThreadView({ model, onInspectRow }: TrajectoryThreadViewProps) {
  const { t } = useI18n();
  const [showSystem, setShowSystem] = useState(false);

  const systemRows = model.rows.filter((row) => row.kind === "system");
  const conversationRows = model.rows.filter((row) => row.kind !== "system");

  return (
    <div className="mx-auto grid max-w-4xl gap-4 px-6 py-5">
      {systemRows.length > 0 && (
        <div className="rounded-xl border bg-muted/35">
          <button
            type="button"
            className="flex w-full items-center justify-between px-3.5 py-2 text-xs font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setShowSystem((v) => !v)}
          >
            <span>{t("logs.thread.systemCount").replace("{count}", String(systemRows.length))}</span>
            <span>{showSystem ? t("logs.collapse") : t("logs.expand")}</span>
          </button>
          {showSystem && (
            <div className="grid gap-2 border-t p-3">
              {systemRows.map((row) => (
                <pre
                  key={row.id}
                  className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border bg-background p-3 font-mono text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]"
                >
                  {row.text}
                </pre>
              ))}
            </div>
          )}
        </div>
      )}

      {conversationRows.map((row) => {
        if (row.kind === "user") {
          return (
            <article key={row.id} className="rounded-xl border border-primary/25 bg-primary/5 px-4 py-3">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <Badge variant="default">{t("logs.role.user")}</Badge>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  #{row.requestNumber}
                </span>
              </div>
              <MarkdownBody text={row.text} />
            </article>
          );
        }

        if (row.kind === "image") {
          return (
            <div
              key={row.id}
              className="flex items-center gap-2 rounded-lg border bg-muted/35 px-3 py-2 text-xs text-muted-foreground"
            >
              <Badge variant="outline">{t("logs.image")}</Badge>
              <span>{row.mediaType ?? row.preview}</span>
            </div>
          );
        }

        if (row.kind === "tool") {
          return (
            <div key={row.id} className="pl-3 border-l-2 border-border">
              <ToolStepCard row={row} onInspect={() => onInspectRow(row.index)} />
            </div>
          );
        }

        // Assistant row
        const req = row.request;
        return (
          <article
            key={row.id}
            className={`grid gap-2.5 rounded-xl border bg-card px-4 py-3.5 ${
              row.isError ? "border-drift/45" : ""
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Badge variant={row.isError ? "drift" : "secondary"}>{t("logs.role.assistant")}</Badge>
                <span className="font-mono text-xs text-muted-foreground">{req.model}</span>
                {req.provider && (
                  <span className="text-xs text-muted-foreground">· {req.provider}</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11px] tabular-nums text-muted-foreground">
                <span>{formatTimingMs(req.totalMs)}</span>
                {req.ttftMs > 0 && <span>· TTFT {formatTimingMs(req.ttftMs)}</span>}
                <span>
                  · {req.inputTokens.toLocaleString()}/{req.outputTokens.toLocaleString()} {t("logs.tokensShort")}
                </span>
                {req.costUsd !== undefined && <span>· {formatCostUsd(req.costUsd)}</span>}
              </div>
            </div>

            {row.thinkingText && (
              <details className="rounded-lg border bg-muted/35 px-3 py-2">
                <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                  {t("logs.thinking")} · {row.thinkingText.length.toLocaleString()} chars
                </summary>
                <div className="mt-2 border-t pt-2 text-muted-foreground">
                  <MarkdownBody text={row.thinkingText} compact />
                </div>
              </details>
            )}

            {row.text && <MarkdownBody text={row.text} />}
            {req.error && <AlertBanner tone="error">{req.error}</AlertBanner>}
          </article>
        );
      })}
    </div>
  );
}
