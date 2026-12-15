import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";

import type { SessionSummary } from "@any-converter/shared";
import { formatCostUsd } from "@any-converter/shared";
import { AlertBanner, Badge, Button, Input, SegmentedControl, cn } from "@any-converter/ui";

import { useTranscript } from "../../hooks/use-sessions";
import { useI18n } from "../../i18n";
import { TrajectoryInspector, type InspectorTarget } from "./TrajectoryInspector";
import { TrajectoryThreadView } from "./TrajectoryThreadView";
import {
  TrajectoryTimeline,
  rangeMatchingIndices,
  type TimelineRange,
} from "./TrajectoryTimeline";
import {
  buildTrajectoryModel,
  formatTimingMs,
  type TrajectoryRow,
  type TrajectoryRowKind,
} from "./trajectory-model";

type DrawerMode = "trajectory" | "thread";

const MIN_INSPECTOR_PX = 320;
const MAX_INSPECTOR_PX = 680;
const DEFAULT_INSPECTOR_PX = 440;

function RowIcon({ kind }: { kind: TrajectoryRowKind }) {
  switch (kind) {
    case "system":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <circle cx="8" cy="8" r="2.2" />
          <path d="M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.8 3.8l1.1 1.1M11.1 11.1l1.1 1.1M12.2 3.8l-1.1 1.1M4.9 11.1l-1.1 1.1" strokeLinecap="round" />
        </svg>
      );
    case "user":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <circle cx="8" cy="5.2" r="2.5" />
          <path d="M3 13.5c.6-2.4 2.5-3.8 5-3.8s4.4 1.4 5 3.8" strokeLinecap="round" />
        </svg>
      );
    case "assistant":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M8 2l1.6 4.4L14 8l-4.4 1.6L8 14l-1.6-4.4L2 8l4.4-1.6L8 2z" strokeLinejoin="round" />
        </svg>
      );
    case "tool":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M13.5 3.2a3.5 3.5 0 0 1-4.5 4.5L4.3 12.4a1.5 1.5 0 1 1-2.1-2.1L6.9 5.6A3.5 3.5 0 0 1 11.4 1.1L9.3 3.2l2.1 2.1 2.1-2.1Z" />
        </svg>
      );
    case "image":
      return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <rect x="2.2" y="3" width="11.6" height="10" rx="1.5" />
          <circle cx="5.8" cy="6.2" r="1" fill="currentColor" stroke="none" />
          <path d="M3.2 11.5l3.2-3.2 2.2 2.1 2-2 2.2 3.1" strokeLinejoin="round" />
        </svg>
      );
  }
}

export interface SessionDrawerProps {
  session: SessionSummary;
  onClose: () => void;
}

/**
 * Wide slide-over drawer hosting the dsh-style Trajectory inspector
 * (toolbar + 50px 3-lane timeline + 30px compact event table + resizable
 * right inspector) with a one-click toggle to Conversation Reading mode.
 */
export function SessionDrawer({ session, onClose }: SessionDrawerProps) {
  const { t } = useI18n();
  const { transcript, loading, error } = useTranscript(session.client_id, session.session_id);

  const [mode, setMode] = useState<DrawerMode>("trajectory");
  const [actualDuration, setActualDuration] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [timelineRange, setTimelineRange] = useState<TimelineRange | null>(null);
  const [collapsedAssistants, setCollapsedAssistants] = useState<ReadonlySet<number>>(() => new Set());
  const [inspectorTarget, setInspectorTarget] = useState<InspectorTarget | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorWidth, setInspectorWidth] = useState(DEFAULT_INSPECTOR_PX);

  const splitRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());
  const resizeRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);

  const model = useMemo(() => (transcript ? buildTrajectoryModel(transcript) : null), [transcript]);

  // Auto-select first error row (or last assistant row) once transcript loads.
  useEffect(() => {
    if (!model) {
      setInspectorTarget(null);
      return;
    }
    if (model.defaultSelectedIndex !== null) {
      const row = model.rows[model.defaultSelectedIndex];
      if (row) {
        setInspectorTarget({ type: "row", row });
        setInspectorOpen(true);
      }
    }
  }, [model]);

  // ESC closes drawer (or clears timeline range first if one is active).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (timelineRange !== null) {
          setTimelineRange(null);
          return;
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, timelineRange]);

  const assistantIndicesWithTools = useMemo(() => {
    if (!model) return [] as number[];
    const parents = new Set<number>();
    for (const row of model.rows) {
      if (row.kind === "tool" && row.parentAssistantIndex !== undefined) {
        parents.add(row.parentAssistantIndex);
      }
    }
    return [...parents];
  }, [model]);

  const allToolsCollapsed =
    assistantIndicesWithTools.length > 0 &&
    assistantIndicesWithTools.every((idx) => collapsedAssistants.has(idx));

  const toggleAllTools = useCallback(() => {
    setCollapsedAssistants((current) => {
      const next = new Set(current);
      if (allToolsCollapsed) {
        for (const idx of assistantIndicesWithTools) next.delete(idx);
      } else {
        for (const idx of assistantIndicesWithTools) next.add(idx);
      }
      return next;
    });
  }, [allToolsCollapsed, assistantIndicesWithTools]);

  const toggleAssistantTools = useCallback((assistantIdx: number) => {
    setCollapsedAssistants((current) => {
      const next = new Set(current);
      if (next.has(assistantIdx)) next.delete(assistantIdx);
      else next.add(assistantIdx);
      return next;
    });
  }, []);

  // In-session search matches.
  const searchMatches = useMemo<ReadonlySet<number> | null>(() => {
    if (!model) return null;
    const words = searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return null;
    const matches = new Set<number>();
    for (const row of model.rows) {
      if (words.every((w) => row.searchHaystack.includes(w))) {
        matches.add(row.index);
      }
    }
    return matches;
  }, [model, searchQuery]);

  // Timeline drag-selection range matches.
  const rangeMatches = useMemo(
    () => (model ? rangeMatchingIndices(model.spans, timelineRange, actualDuration) : null),
    [model, timelineRange, actualDuration],
  );

  // Visible rows after search & timeline range filters.
  const visibleRows = useMemo(() => {
    if (!model) return [] as TrajectoryRow[];
    return model.rows.filter((row) => {
      if (searchMatches !== null && !searchMatches.has(row.index)) return false;
      if (rangeMatches !== null && !rangeMatches.has(row.index)) return false;
      return true;
    });
  }, [model, searchMatches, rangeMatches]);

  // Group child tools by parent assistant index so collapsed assistants show a crisp summary row.
  const toolsByAssistant = useMemo(() => {
    const map = new Map<number, TrajectoryRow[]>();
    for (const row of visibleRows) {
      if (row.kind === "tool" && row.parentAssistantIndex !== undefined) {
        const list = map.get(row.parentAssistantIndex) ?? [];
        list.push(row);
        map.set(row.parentAssistantIndex, list);
      }
    }
    return map;
  }, [visibleRows]);

  const selectedRowIndex = inspectorTarget?.type === "row" ? inspectorTarget.row.index : null;
  const selectedRequestNum =
    inspectorTarget?.type === "request" ? inspectorTarget.request.number : null;

  const selectAndScrollToRow = useCallback(
    (index: number) => {
      if (!model) return;
      const row = model.rows[index];
      if (!row) return;
      // Ensure collapsed parent tool group opens if jumping straight to a tool row.
      if (row.kind === "tool" && row.parentAssistantIndex !== undefined) {
        setCollapsedAssistants((current) => {
          if (!current.has(row.parentAssistantIndex!)) return current;
          const next = new Set(current);
          next.delete(row.parentAssistantIndex!);
          return next;
        });
      }
      setInspectorTarget({ type: "row", row });
      setInspectorOpen(true);
      window.requestAnimationFrame(() => {
        rowRefs.current.get(index)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
    },
    [model],
  );

  const onResizeDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    resizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: inspectorWidth,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onResizeMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = resizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const splitWidth = splitRef.current?.clientWidth ?? 1100;
    const maxAllowed = Math.min(MAX_INSPECTOR_PX, Math.max(MIN_INSPECTOR_PX, splitWidth - 320));
    const next = Math.round(
      Math.min(maxAllowed, Math.max(MIN_INSPECTOR_PX, drag.startWidth + (drag.startX - event.clientX))),
    );
    setInspectorWidth(next);
  };

  const onResizeUp = (event: PointerEvent<HTMLDivElement>) => {
    if (resizeRef.current?.pointerId === event.pointerId) {
      resizeRef.current = null;
    }
  };

  const roleLabel = (row: TrajectoryRow): string => {
    switch (row.kind) {
      case "system":
        return t("logs.systemPrompt");
      case "user":
        return t("logs.role.user");
      case "assistant":
        return t("logs.role.assistant");
      case "tool":
        return row.name || t("logs.toolCall");
      case "image":
        return t("logs.image");
    }
  };

  const totalTokens = session.input_tokens + session.output_tokens;

  return (
    <div
      className="ac-dialog-overlay fixed inset-0 z-50 flex justify-end bg-black/45"
      role="dialog"
      aria-modal="true"
      aria-label={session.title || t("logs.noPrompt")}
      onClick={onClose}
    >
      <div
        className="ac-drawer-panel flex h-full w-[min(92vw,1360px)] max-w-full flex-col overflow-hidden border-l bg-background text-foreground shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        {/* Top Session Summary Header */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b bg-card px-5 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary">{session.client_id}</Badge>
              <h2 className="min-w-0 truncate text-[15px] font-semibold">
                {session.title || t("logs.noPrompt")}
              </h2>
              {session.errors > 0 && (
                <Badge variant="drift">
                  {session.errors} {t("logs.error")}
                </Badge>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
              <span className="font-mono">{session.model}</span>
              <span>·</span>
              <span>
                {session.requests} {t("logs.requests").toLowerCase()}
              </span>
              <span>·</span>
              <span>
                {totalTokens.toLocaleString()} {t("logs.tokensShort")}
                {session.cache_read_tokens > 0
                  ? ` (${t("logs.cacheShort")} ${session.cache_read_tokens.toLocaleString()})`
                  : ""}
              </span>
              {session.cost_usd > 0 && (
                <>
                  <span>·</span>
                  <span>{formatCostUsd(session.cost_usd)}</span>
                </>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <SegmentedControl
              options={[
                { value: "trajectory" as const, label: t("logs.drawer.mode.trajectory") },
                { value: "thread" as const, label: t("logs.drawer.mode.thread") },
              ]}
              value={mode}
              onChange={setMode}
            />
            <button
              type="button"
              onClick={onClose}
              aria-label={t("logs.drawer.close")}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              ✕
            </button>
          </div>
        </header>

        {/* Loading / Error / Empty states */}
        {loading && (
          <div className="flex flex-1 items-center justify-center text-[13px] text-muted-foreground">
            {t("logs.reading")}
          </div>
        )}
        {!loading && error && (
          <div className="p-5">
            <AlertBanner tone="error">{error}</AlertBanner>
          </div>
        )}
        {!loading && !error && (!model || model.rows.length === 0) && (
          <div className="flex flex-1 items-center justify-center text-[13px] text-muted-foreground">
            {t("logs.nothingSaid")}
          </div>
        )}

        {/* Trajectory Mode (Default) */}
        {!loading && !error && model && model.rows.length > 0 && mode === "trajectory" && (
          <>
            {/* Sticky dsh-style Toolbar */}
            <div className="flex flex-wrap items-center gap-2 border-b bg-card/70 px-4 py-2">
              <Button
                size="sm"
                variant={actualDuration ? "secondary" : "outline"}
                aria-pressed={actualDuration}
                title={t("logs.drawer.durationHint")}
                onClick={() => {
                  setActualDuration((v) => !v);
                  setTimelineRange(null);
                }}
              >
                ⏱ {t("logs.drawer.duration")}
              </Button>

              {assistantIndicesWithTools.length > 0 && (
                <Button
                  size="sm"
                  variant={allToolsCollapsed ? "secondary" : "outline"}
                  aria-pressed={allToolsCollapsed}
                  onClick={toggleAllTools}
                >
                  {allToolsCollapsed ? `⊞ ${t("logs.drawer.expandTools")}` : `⊟ ${t("logs.drawer.collapseTools")}`}
                </Button>
              )}

              {timelineRange !== null && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-primary"
                  onClick={() => setTimelineRange(null)}
                >
                  {t("logs.drawer.clearRange")} ✕
                </Button>
              )}

              <span className="grow" />

              <Input
                className="w-56 max-w-full"
                value={searchQuery}
                placeholder={t("logs.drawer.searchInSession")}
                onChange={(event) => setSearchQuery(event.target.value)}
              />
            </div>

            {/* 50px 3-Lane Overview Timeline */}
            <TrajectoryTimeline
              spans={model.spans}
              boundaries={model.boundaries}
              actualDuration={actualDuration}
              selectedIndex={selectedRowIndex}
              searchMatches={searchMatches}
              range={timelineRange}
              onRangeChange={setTimelineRange}
              onSelectRow={selectAndScrollToRow}
            />

            {/* Split Pane: Compact 30px Event Table + Resizable Right Inspector */}
            <div ref={splitRef} className="flex min-h-0 flex-1 overflow-hidden">
              {/* Left: Compact Event Ledger */}
              <div className="min-w-0 flex-1 overflow-y-auto bg-card">
                {visibleRows.length === 0 ? (
                  <div className="p-8 text-center text-[13px] text-muted-foreground">
                    {t("logs.drawer.noMatches")}
                  </div>
                ) : (
                  <table className="w-full table-fixed border-collapse text-xs">
                    <tbody>
                      {(() => {
                        const elements: React.ReactNode[] = [];
                        let lastReq = 0;

                        for (const row of visibleRows) {
                          // Skip child tools when their parent assistant is collapsed (unless searching).
                          if (
                            searchMatches === null &&
                            row.kind === "tool" &&
                            row.parentAssistantIndex !== undefined &&
                            collapsedAssistants.has(row.parentAssistantIndex)
                          ) {
                            continue;
                          }

                          // Request boundary divider row.
                          if (row.requestNumber !== lastReq) {
                            lastReq = row.requestNumber;
                            const req = row.request;
                            const reqFailed = req.status >= 400 || Boolean(req.error);
                            const reqSelected = selectedRequestNum === req.number;
                            elements.push(
                              <tr
                                key={`req-${req.number}`}
                                onClick={() => {
                                  setInspectorTarget({ type: "request", request: req });
                                  setInspectorOpen(true);
                                }}
                                className={cn(
                                  "cursor-pointer border-y bg-muted/45 text-[11px] transition-colors hover:bg-accent/70",
                                  reqSelected && "bg-primary/10",
                                )}
                              >
                                <td colSpan={3} className="px-3 py-1">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="flex min-w-0 items-center gap-2">
                                      <span className="font-semibold text-foreground">
                                        {t("logs.inspector.request")} #{req.number}
                                      </span>
                                      <span className="truncate font-mono text-muted-foreground">
                                        {req.model}
                                      </span>
                                      {req.provider && (
                                        <span className="hidden truncate text-muted-foreground sm:inline">
                                          · {req.provider}
                                        </span>
                                      )}
                                      {reqFailed && <Badge variant="drift">{req.status}</Badge>}
                                    </span>
                                    <span className="shrink-0 tabular-nums text-muted-foreground">
                                      {req.inputTokens.toLocaleString()}/{req.outputTokens.toLocaleString()}{" "}
                                      · {formatTimingMs(req.totalMs)}
                                      {req.costUsd !== undefined ? ` · ${formatCostUsd(req.costUsd)}` : ""}
                                    </span>
                                  </div>
                                </td>
                              </tr>,
                            );
                          }

                          const isSelected = selectedRowIndex === row.index;
                          const isChildTool =
                            row.kind === "tool" && row.parentAssistantIndex !== undefined;
                          const childTools =
                            row.kind === "assistant" ? toolsByAssistant.get(row.index) : undefined;
                          const isCollapsed =
                            row.kind === "assistant" && collapsedAssistants.has(row.index);

                          elements.push(
                            <tr
                              key={row.id}
                              ref={(el) => {
                                if (el) rowRefs.current.set(row.index, el);
                                else rowRefs.current.delete(row.index);
                              }}
                              onClick={() => {
                                setInspectorTarget({ type: "row", row });
                                setInspectorOpen(true);
                              }}
                              className={cn(
                                "h-[31px] cursor-pointer border-b border-border/60 transition-colors hover:bg-accent/55",
                                isSelected && "bg-primary/10",
                              )}
                            >
                              {/* Kind / Tool column */}
                              <td className="w-[155px] px-3 py-0 align-middle">
                                <div
                                  className={cn(
                                    "flex min-w-0 items-center gap-1.5",
                                    isChildTool && "pl-3.5",
                                  )}
                                >
                                  <span
                                    className={cn(
                                      "shrink-0",
                                      row.isError
                                        ? "text-drift"
                                        : row.kind === "assistant"
                                          ? "text-primary"
                                          : row.kind === "tool"
                                            ? "text-ok"
                                            : "text-muted-foreground",
                                    )}
                                  >
                                    <RowIcon kind={row.kind} />
                                  </span>
                                  <span
                                    className={cn(
                                      "truncate font-medium",
                                      row.kind === "tool" && "font-mono text-[11.5px]",
                                      row.isError && "text-drift",
                                    )}
                                    title={roleLabel(row)}
                                  >
                                    {roleLabel(row)}
                                  </span>
                                </div>
                              </td>

                              {/* Preview column */}
                              <td className="min-w-0 px-2 py-0 align-middle">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  {row.kind === "assistant" && row.thinkingText && (
                                    <span
                                      className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground"
                                      title={t("logs.thinking")}
                                    >
                                      💭
                                    </span>
                                  )}
                                  <span
                                    className={cn(
                                      "min-w-0 truncate text-muted-foreground",
                                      row.kind === "tool" && "font-mono text-[11.5px]",
                                      isSelected && "text-foreground",
                                    )}
                                  >
                                    {row.preview || "—"}
                                  </span>
                                </div>
                              </td>

                              {/* Status + Timing/Metric column */}
                              <td className="w-[96px] px-3 py-0 text-right align-middle tabular-nums text-[11px] text-muted-foreground">
                                <span className="inline-flex items-center justify-end gap-1.5">
                                  {row.kind === "assistant" && (
                                    <span>{formatTimingMs(row.request.totalMs)}</span>
                                  )}
                                  {row.kind === "tool" && row.outputText !== undefined && (
                                    <span>{row.outputText.length > 0 ? `${row.outputText.length}c` : "0c"}</span>
                                  )}
                                  <span
                                    aria-hidden="true"
                                    className={cn(
                                      "inline-block h-1.5 w-1.5 rounded-full",
                                      row.isError
                                        ? "bg-drift"
                                        : row.kind === "tool" || row.kind === "assistant"
                                          ? "bg-ok"
                                          : "bg-muted-foreground/40",
                                    )}
                                  />
                                </span>
                              </td>
                            </tr>,
                          );

                          // Collapsed tools summary row right beneath its assistant.
                          if (
                            searchMatches === null &&
                            isCollapsed &&
                            childTools &&
                            childTools.length > 0
                          ) {
                            const names = [
                              ...new Set(childTools.map((c) => c.name).filter(Boolean)),
                            ].join(", ");
                            const hasFailedTool = childTools.some((c) => c.isError);
                            elements.push(
                              <tr
                                key={`${row.id}-collapsed`}
                                onClick={() => toggleAssistantTools(row.index)}
                                className="h-[28px] cursor-pointer border-b border-border/60 bg-muted/25 text-[11px] text-muted-foreground hover:bg-accent/55"
                              >
                                <td colSpan={3} className="px-3 pl-8">
                                  <span className="inline-flex items-center gap-1.5">
                                    <span>⊞</span>
                                    <span className={hasFailedTool ? "font-medium text-drift" : ""}>
                                      {t("logs.thread.toolsSummary").replace(
                                        "{count}",
                                        String(childTools.length),
                                      )}
                                    </span>
                                    {names && <span className="truncate font-mono opacity-80">· {names}</span>}
                                  </span>
                                </td>
                              </tr>,
                            );
                          }
                        }

                        return elements;
                      })()}
                    </tbody>
                  </table>
                )}

                {transcript?.cut && (
                  <p className="border-t px-4 py-2 text-xs text-muted-foreground">{t("logs.cut")}</p>
                )}
              </div>

              {/* Resizable Drag Handle + Right Local Inspector */}
              {inspectorOpen && (
                <>
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    className="w-1 shrink-0 cursor-col-resize bg-border/80 transition-colors hover:bg-primary/60"
                    onPointerDown={onResizeDown}
                    onPointerMove={onResizeMove}
                    onPointerUp={onResizeUp}
                  />
                  <div
                    className="min-h-0 shrink-0 overflow-hidden"
                    style={{ width: `${inspectorWidth}px` }}
                  >
                    <TrajectoryInspector
                      target={inspectorTarget}
                      onClose={() => setInspectorOpen(false)}
                      onSelectRequest={(req) => {
                        setInspectorTarget({ type: "request", request: req });
                        setInspectorOpen(true);
                      }}
                    />
                  </div>
                </>
              )}
            </div>
          </>
        )}

        {/* Conversation Reading Mode */}
        {!loading && !error && model && model.rows.length > 0 && mode === "thread" && (
          <div className="min-h-0 flex-1 overflow-y-auto bg-background">
            <TrajectoryThreadView
              model={model}
              onInspectRow={(index) => {
                setMode("trajectory");
                selectAndScrollToRow(index);
              }}
            />
            {transcript?.cut && (
              <p className="mx-auto max-w-4xl px-6 pb-6 text-xs text-muted-foreground">
                {t("logs.cut")}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
