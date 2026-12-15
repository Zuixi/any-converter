import { useMemo, useState } from "react";

import type { Granularity, SplitDim, UsageGroup } from "@any-converter/shared";
import { formatCostUsd, formatDuration } from "@any-converter/shared";
import {
  AlertBanner,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  PageHeader,
  SegmentedControl,
} from "@any-converter/ui";
import { UsageChart, UsageHeatmap, useHeatmap, useI18n, useUsage } from "@any-converter/core";
import type { UsageMetric } from "@any-converter/core";

import { LedgerView } from "./LedgerView";

type UsageTab = "overview" | "ledger";
type Preset = "today" | "7d" | "30d" | "all";

const PRESETS = [
  { value: "today", key: "usage.period.today" },
  { value: "7d", key: "usage.period.7d" },
  { value: "30d", key: "usage.period.30d" },
  { value: "all", key: "usage.period.all" },
] as const;

const GRANULARITIES = [
  { value: "hour", key: "usage.granularity.hour" },
  { value: "day", key: "usage.granularity.day" },
  { value: "week", key: "usage.granularity.week" },
  { value: "month", key: "usage.granularity.month" },
] as const;

const DEFAULT_GRANULARITY: Record<Preset, Granularity> = {
  today: "hour",
  "7d": "day",
  "30d": "day",
  all: "week",
};

const METRICS = [
  { value: "tokens", key: "usage.metric.tokens" },
  { value: "cost", key: "usage.metric.cost" },
  { value: "calls", key: "usage.metric.calls" },
  { value: "latency", key: "usage.metric.latency" },
] as const;

type Split = "none" | SplitDim;

const SPLITS = [
  { value: "none", key: "usage.split.none" },
  { value: "provider", key: "usage.split.provider" },
  { value: "model", key: "usage.split.model" },
  { value: "agent", key: "usage.split.agent" },
] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC query bounds for a period preset, truncated to whole seconds. */
function presetRange(preset: Preset): { from: string; to: string } {
  const now = new Date();
  const start = new Date(now.getTime());
  if (preset === "today") {
    start.setUTCHours(0, 0, 0, 0);
  } else if (preset === "7d") {
    start.setTime(now.getTime() - 7 * DAY_MS);
  } else if (preset === "30d") {
    start.setTime(now.getTime() - 30 * DAY_MS);
  } else {
    start.setTime(0);
  }
  return { from: toIsoSeconds(start), to: toIsoSeconds(now) };
}

function toIsoSeconds(date: Date): string {
  return date.toISOString().slice(0, 19) + "Z";
}

export function UsageView() {
  const { t } = useI18n();
  const [tab, setTab] = useState<UsageTab>("overview");
  const [selectedDay, setSelectedDay] = useState<string>();
  const [preset, setPreset] = useState<Preset>("7d");
  const [granularity, setGranularity] = useState<Granularity>(DEFAULT_GRANULARITY["7d"]);
  const [metric, setMetric] = useState<UsageMetric>("tokens");
  const [split, setSplit] = useState<Split>("none");

  const query = useMemo(
    () => ({
      ...presetRange(preset),
      granularity,
      ...(split === "none" ? {} : { split_by: split }),
    }),
    [preset, granularity, split],
  );
  const { summary, loading, error } = useUsage(query);
  const { heatmap } = useHeatmap({ from: query.from, to: query.to });

  const choosePreset = (next: Preset) => {
    setPreset(next);
    setGranularity(DEFAULT_GRANULARITY[next]);
  };

  const handleSelectDay = (date: string) => {
    setSelectedDay(date);
    setTab("ledger");
  };

  const ready = !loading && !error && summary !== null;
  const isEmpty =
    summary !== null &&
    summary.series.length === 0 &&
    summary.by_provider.length === 0 &&
    summary.by_model.length === 0 &&
    (summary.by_account?.length ?? 0) === 0;
  const totals = summary?.totals;
  const notAvailable = t("usage.notAvailable");

  const tabOptions = [
    { value: "overview" as const, label: t("usage.tab.overview") },
    { value: "ledger" as const, label: t("usage.tab.ledger") },
  ];

  return (
    <section className="page-container">
      <PageHeader
        title={t("usage.title")}
        description={t("usage.subtitle")}
        actions={
          <SegmentedControl
            options={tabOptions}
            value={tab}
            onChange={setTab}
            ariaLabel={t("usage.title")}
          />
        }
      />

      {tab === "ledger" ? (
        <LedgerView selectedDay={selectedDay} onClearDay={() => setSelectedDay(undefined)} />
      ) : (
        <div className="grid gap-5">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5 rounded-xl border bg-card px-4 py-3">
            <ControlGroup label={t("usage.period")}>
              <SegmentedControl
                options={PRESETS.map((item) => ({ value: item.value, label: t(item.key) }))}
                value={preset}
                onChange={choosePreset}
                ariaLabel={t("usage.period")}
              />
            </ControlGroup>

            <ControlGroup label={t("usage.granularity")}>
              <SegmentedControl
                options={GRANULARITIES.map((item) => ({ value: item.value, label: t(item.key) }))}
                value={granularity}
                onChange={setGranularity}
                ariaLabel={t("usage.granularity")}
              />
            </ControlGroup>

            <ControlGroup label={t("usage.metric")}>
              <SegmentedControl
                options={METRICS.map((item) => ({ value: item.value, label: t(item.key) }))}
                value={metric}
                onChange={setMetric}
                ariaLabel={t("usage.metric")}
              />
            </ControlGroup>

            <ControlGroup label={t("usage.split")}>
              <SegmentedControl
                options={SPLITS.map((item) => ({ value: item.value, label: t(item.key) }))}
                value={split}
                onChange={setSplit}
                ariaLabel={t("usage.split")}
              />
            </ControlGroup>
          </div>

          {error && <AlertBanner tone="error">{error}</AlertBanner>}
          {loading && !summary && (
            <div className="rounded-xl border bg-card px-4 py-6 text-[13px] text-muted-foreground">
              {t("usage.loading")}
            </div>
          )}
          {ready && isEmpty && (
            <div className="rounded-xl border bg-card px-4 py-8 text-center text-[13px] text-muted-foreground">
              {t("usage.empty")}
            </div>
          )}

          {ready && !isEmpty && totals !== undefined && summary !== null && (
            <>
              <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-4 xl:grid-cols-7">
                <MetricCell
                  title={t("usage.totalTokens")}
                  value={formatNumber(totals.input_tokens + totals.output_tokens)}
                />
                <MetricCell title={t("usage.hitRate")} value={formatHitRate(totals.hit_rate, notAvailable)} />
                <MetricCell
                  title={t("usage.cost")}
                  value={formatCostUsd(totals.cost_usd)}
                  detail={
                    totals.unpriced > 0
                      ? `${formatNumber(totals.unpriced)} ${t("usage.unpricedCalls")}`
                      : undefined
                  }
                />
                <MetricCell
                  title={t("usage.avgLatency")}
                  value={formatLatency(totals.mean_latency_ms, notAvailable)}
                />
                <MetricCell
                  title={t("usage.maxLatency")}
                  value={formatLatency(totals.latency_max_ms, notAvailable)}
                />
                <MetricCell
                  title={t("usage.errors")}
                  value={formatNumber(totals.errors)}
                  attention={totals.errors > 0}
                />
                <MetricCell title={t("usage.retried")} value={formatNumber(totals.retried ?? 0)} />
              </div>

              <UsageChart data={summary.series} metric={metric} stacked={split !== "none"} />

              {heatmap !== null && (
                <div className="grid gap-1.5">
                  <UsageHeatmap
                    data={heatmap}
                    selectedDay={selectedDay}
                    onSelectDay={handleSelectDay}
                  />
                  <p className="text-xs text-muted-foreground">{t("usage.heatmapHint")}</p>
                </div>
              )}

              <RankingTable idLabel={t("usage.byProvider")} title={t("usage.byProvider")} groups={summary.by_provider} />
              <RankingTable idLabel={t("usage.byModel")} title={t("usage.byModel")} groups={summary.by_model} showProvider />
              {summary.by_account !== undefined && summary.by_account.length > 0 && (
                <RankingTable
                  idLabel={t("usage.account")}
                  title={t("usage.byAccount")}
                  groups={summary.by_account}
                  showProvider
                />
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function ControlGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

function MetricCell({
  title,
  value,
  detail,
  attention = false,
}: {
  title: string;
  value: string;
  detail?: string;
  attention?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col bg-card px-3.5 py-3">
      <div className={`truncate text-lg font-semibold leading-tight tabular-nums${attention ? " text-drift" : ""}`}>
        {value}
      </div>
      <div className="mt-1 truncate text-[11px] font-semibold uppercase tracking-[0.05em] text-muted-foreground">
        {title}
      </div>
      {detail !== undefined && (
        <div className="mt-0.5 truncate text-[11px] tabular-nums text-muted-foreground">{detail}</div>
      )}
    </div>
  );
}

function RankingTable({
  title,
  idLabel,
  groups,
  showProvider = false,
}: {
  title: string;
  idLabel: string;
  groups: UsageGroup[];
  showProvider?: boolean;
}) {
  const { t } = useI18n();
  const notAvailable = t("usage.notAvailable");

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        {groups.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">{t("usage.empty")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b text-left text-[11px] uppercase tracking-[0.04em] text-muted-foreground">
                  <th className="py-2 pr-4 font-semibold">{idLabel}</th>
                  <th className="py-2 pr-4 text-right font-semibold">{t("usage.callCount")}</th>
                  <th className="py-2 pr-4 text-right font-semibold">{t("usage.tokens")}</th>
                  <th className="py-2 pr-4 text-right font-semibold">{t("usage.hitRate")}</th>
                  <th className="py-2 text-right font-semibold">{t("usage.avgLatency")}</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((group) => (
                  <tr
                    key={`${group.id}:${group.provider ?? ""}:${group.model ?? ""}`}
                    className="border-b last:border-b-0"
                  >
                    <td className="py-2 pr-4">
                      <div className="font-medium">{group.id}</div>
                      {showProvider && group.provider !== undefined && group.provider !== "" && (
                        <div className="text-xs text-muted-foreground">{group.provider}</div>
                      )}
                    </td>
                    <td className="py-2 pr-4 text-right tabular-nums">{formatNumber(group.totals.calls)}</td>
                    <td className="py-2 pr-4 text-right tabular-nums">
                      {formatNumber(group.totals.input_tokens + group.totals.output_tokens)}
                    </td>
                    <td className="py-2 pr-4 text-right tabular-nums">
                      {formatHitRate(group.totals.hit_rate, notAvailable)}
                    </td>
                    <td className="py-2 text-right tabular-nums">
                      {formatLatency(group.totals.mean_latency_ms, notAvailable)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(Math.round(value));
}

function formatHitRate(value: number | null | undefined, notAvailable: string): string {
  return value == null || !Number.isFinite(value) ? notAvailable : `${(value * 100).toFixed(1)}%`;
}

function formatLatency(value: number | null | undefined, notAvailable: string): string {
  return value == null || !Number.isFinite(value) ? notAvailable : formatDuration(Math.round(value));
}
