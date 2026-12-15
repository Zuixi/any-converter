import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

import { useI18n } from "../../i18n";
import {
  formatThroughput,
  formatTimingMs,
  type TimelineSpan,
  type TimelineTurnBoundary,
} from "./trajectory-model";

export interface TimelineRange {
  start: number;
  end: number;
}

export interface TrajectoryTimelineProps {
  spans: readonly TimelineSpan[];
  boundaries: readonly TimelineTurnBoundary[];
  /** `true` = proportional to duration, `false` = equal-width sequence. */
  actualDuration: boolean;
  selectedIndex: number | null;
  searchMatches: ReadonlySet<number> | null;
  range: TimelineRange | null;
  onRangeChange: (range: TimelineRange | null) => void;
  onSelectRow: (index: number) => void;
}

const MIN_DRAG_PX = 4;

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function spanBounds(span: TimelineSpan, actualDuration: boolean): { start: number; end: number } {
  return actualDuration
    ? { start: span.durStart, end: span.durEnd }
    : { start: span.seqStart, end: span.seqEnd };
}

function spanTooltip(span: TimelineSpan): string {
  const parts = [`#${span.requestNumber} · ${span.label}`];
  if (span.totalMs > 0) {
    const timing = [formatTimingMs(span.totalMs)];
    if (span.ttftMs > 0 && span.flowMs > 0) {
      timing.push(`TTFT ${formatTimingMs(span.ttftMs)} + Flow ${formatTimingMs(span.flowMs)}`);
    }
    const tps = formatThroughput(span.outputTokens, span.flowMs);
    if (tps) {
      timing.push(tps);
    }
    parts.push(timing.join(" · "));
  }
  return parts.join("\n");
}

/**
 * 50px 3-lane overview timeline inspired by dsh TrajectoryTimeline:
 * - Lane 0: Input (system/user/image)
 * - Lane 1: Model (assistant; two-tone bar splits TTFT vs Decoding)
 * - Lane 2: Tools (tool calls; red on failure)
 * Click any span to select & jump; drag across the track to filter the table.
 */
export function TrajectoryTimeline({
  spans,
  boundaries,
  actualDuration,
  selectedIndex,
  searchMatches,
  range,
  onRangeChange,
  onSelectRow,
}: TrajectoryTimelineProps) {
  const { t } = useI18n();
  const dragRef = useRef<{
    pointerId: number;
    anchorFrac: number;
    anchorX: number;
    rowIndex: number | null;
  } | null>(null);
  const [draft, setDraft] = useState<TimelineRange | null>(null);
  const [hoverFrac, setHoverFrac] = useState<number | null>(null);

  const activeRange = draft ?? range;

  const fractionOf = (event: PointerEvent<HTMLDivElement>): number => {
    const rect = event.currentTarget.getBoundingClientRect();
    return clamp01((event.clientX - rect.left) / Math.max(1, rect.width));
  };

  const rowIndexOf = (event: PointerEvent<HTMLDivElement>): number | null => {
    const el = (event.target as Element | null)?.closest<HTMLElement>("[data-span-row]");
    if (!el?.dataset.spanRow) return null;
    const parsed = Number(el.dataset.spanRow);
    return Number.isFinite(parsed) ? parsed : null;
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button === 2) {
      onRangeChange(null);
      return;
    }
    if (event.button !== 0) return;
    const frac = fractionOf(event);
    dragRef.current = {
      pointerId: event.pointerId,
      anchorFrac: frac,
      anchorX: event.clientX,
      rowIndex: rowIndexOf(event),
    };
    if (typeof event.currentTarget.setPointerCapture === "function") {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    setDraft({ start: frac, end: frac });
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const frac = fractionOf(event);
    setHoverFrac(frac);
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const start = Math.min(drag.anchorFrac, frac);
    const end = Math.max(drag.anchorFrac, frac);
    setDraft({ start, end });
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    const endFrac = fractionOf(event);
    setDraft(null);

    const movedPx = Math.abs(event.clientX - drag.anchorX);
    if (movedPx < MIN_DRAG_PX) {
      if (drag.rowIndex !== null) {
        onSelectRow(drag.rowIndex);
      } else if (range !== null) {
        onRangeChange(null);
      } else if (spans.length > 0) {
        // Click on empty track: jump to nearest span.
        let nearest = spans[0]!;
        let bestDist = Number.POSITIVE_INFINITY;
        for (const span of spans) {
          const { start, end } = spanBounds(span, actualDuration);
          const dist = endFrac < start ? start - endFrac : endFrac > end ? endFrac - end : 0;
          if (dist < bestDist) {
            bestDist = dist;
            nearest = span;
          }
        }
        onSelectRow(nearest.rowIndex);
      }
      return;
    }

    const start = Math.min(drag.anchorFrac, endFrac);
    const end = Math.max(drag.anchorFrac, endFrac);
    if (end - start > 0.005) {
      onRangeChange({ start, end });
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && range !== null) {
      event.preventDefault();
      event.stopPropagation();
      onRangeChange(null);
    }
  };

  return (
    <div
      className="select-none border-b bg-muted/35"
      title={t("logs.timeline.hint")}
      aria-label={t("logs.timeline")}
    >
      <div className="grid h-[50px] grid-cols-[52px_minmax(0,1fr)]">
        <div className="relative border-r pr-2 text-[10px] font-medium leading-none text-muted-foreground">
          <span className="absolute right-2 top-[7px]">{t("logs.timeline.input")}</span>
          <span className="absolute right-2 top-[21px]">{t("logs.timeline.model")}</span>
          <span className="absolute right-2 top-[35px]">{t("logs.timeline.tools")}</span>
        </div>

        <div
          tabIndex={0}
          className="relative cursor-crosshair overflow-hidden focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => {
            dragRef.current = null;
            setDraft(null);
          }}
          onPointerLeave={() => {
            if (!dragRef.current) setHoverFrac(null);
          }}
          onDoubleClick={() => onRangeChange(null)}
          onContextMenu={(event) => {
            event.preventDefault();
            onRangeChange(null);
          }}
          onKeyDown={onKeyDown}
        >
          {/* Hover crosshair */}
          {hoverFrac !== null && draft === null && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 z-10 w-px bg-foreground/20"
              style={{ left: `${hoverFrac * 100}%` }}
            />
          )}

          {/* Selected time range overlay */}
          {activeRange !== null && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 z-10 border-x border-primary/70 bg-primary/12"
              style={{
                left: `${activeRange.start * 100}%`,
                width: `${Math.max(0.4, (activeRange.end - activeRange.start) * 100)}%`,
              }}
            />
          )}

          {/* Turn/request vertical boundaries */}
          {boundaries.map((boundary) => {
            const pos = actualDuration ? boundary.durPos : boundary.seqPos;
            return (
              <span
                key={boundary.requestNumber}
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 z-[2] w-px bg-border"
                style={{ left: `${pos * 100}%` }}
              />
            );
          })}

          {/* 3-lane spans */}
          {spans.map((span) => {
            const { start, end } = spanBounds(span, actualDuration);
            const leftPct = start * 100;
            const widthPct = Math.max(0.35, (end - start) * 100);
            const topPx = 7 + span.lane * 14;
            const isSelected = selectedIndex === span.rowIndex;
            const dimmedByRange =
              activeRange !== null && (end < activeRange.start || start > activeRange.end);
            const dimmedBySearch = searchMatches !== null && !searchMatches.has(span.rowIndex);
            const dimmed = dimmedByRange || dimmedBySearch;

            let bg = "hsl(var(--muted-foreground) / 0.55)";
            if (span.isError) {
              bg = "var(--drift)";
            } else if (span.lane === 1) {
              if (span.ttftFraction !== null) {
                const split = Math.round(span.ttftFraction * 100);
                bg = `linear-gradient(to right, hsl(var(--primary) / 0.42) 0%, hsl(var(--primary) / 0.42) ${split}%, hsl(var(--primary)) ${split}%, hsl(var(--primary)) 100%)`;
              } else {
                bg = "hsl(var(--primary))";
              }
            } else if (span.lane === 2) {
              bg = "var(--ok)";
            }

            return (
              <span
                key={span.rowIndex}
                data-span-row={span.rowIndex}
                title={spanTooltip(span)}
                className={`absolute z-[5] h-[8px] min-w-[3px] cursor-pointer rounded-[2px] transition-opacity ${
                  isSelected ? "ring-1 ring-foreground ring-offset-1 ring-offset-background" : ""
                } ${dimmed ? "opacity-20" : "opacity-90 hover:opacity-100"}`}
                style={{
                  top: `${topPx}px`,
                  left: `${leftPct}%`,
                  width: `calc(${widthPct}% - 1px)`,
                  background: bg,
                }}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Return row indices overlapping the active timeline fraction range. */
export function rangeMatchingIndices(
  spans: readonly TimelineSpan[],
  range: TimelineRange | null,
  actualDuration: boolean,
): ReadonlySet<number> | null {
  if (range === null) return null;
  const set = new Set<number>();
  for (const span of spans) {
    const { start, end } = spanBounds(span, actualDuration);
    if (end >= range.start && start <= range.end) {
      set.add(span.rowIndex);
    }
  }
  return set;
}
