import { useState } from "react";
import { errorMessage, useI18n, type TranslationKey } from "@any-converter/core";
import { formatCostUsd } from "@any-converter/shared";
import { Badge, Button, PageHeader, SegmentedControl, type BadgeProps } from "@any-converter/ui";

import { AgentUsageList, StatsTiles, TrendChart } from "../components/dashboard/StatsTiles";
import { HealthStrip } from "../components/dashboard/HealthStrip";
import { OnboardingChecklist } from "../components/dashboard/OnboardingChecklist";
import { ErrorBanner } from "../components/layout/ErrorBanner";
import { RANGE_PRESETS, useDashboardOverview, type RangeKey } from "../hooks/useDashboardOverview";
import { api } from "../lib/api";
import { isDesktopApp } from "../lib/platform";
import type { ServerStatus } from "../types";

const STATUS_BADGE_VARIANT: Record<ServerStatus["state"], NonNullable<BadgeProps["variant"]>> = {
  running: "ok",
  attached: "ok",
  starting: "warn",
  stopping: "warn",
  stopped: "secondary",
  failed: "drift",
};

const STATUS_LABEL_KEY: Record<ServerStatus["state"], TranslationKey> = {
  running: "desktop.status.running",
  attached: "desktop.status.attached",
  starting: "desktop.status.starting",
  stopping: "desktop.status.stopping",
  stopped: "desktop.status.stopped",
  failed: "desktop.status.failed",
};

/** "823 ms" / "1.4 s"; null means the window had no timed calls. */
function formatLatency(ms: number | null | undefined): string {
  if (ms === undefined || ms === null) {
    return "—";
  }
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/**
 * The control tower: unified header, health chips, onboarding checklist,
 * KPI strip over the selected range, and list cards for server & catalog.
 */
export function DashboardPage() {
  const { t } = useI18n();
  const [rangeKey, setRangeKey] = useState<RangeKey>("week");
  const rangeDays = RANGE_PRESETS.find((preset) => preset.key === rangeKey)?.days ?? 7;
  const overview = useDashboardOverview(rangeDays);
  const [actionError, setActionError] = useState<string>();
  const [busyAction, setBusyAction] = useState(false);
  const status = overview.status;
  const canManageLifecycle = isDesktopApp() && status?.state !== "attached";

  const run = async (action: () => Promise<ServerStatus>) => {
    setBusyAction(true);
    try {
      await action();
      setActionError(undefined);
      overview.refresh();
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setBusyAction(false);
    }
  };

  const serverHints = [
    status?.host === "0.0.0.0" ? t("desktop.dashboard.lanHint") : undefined,
    status?.state === "attached" ? t("desktop.dashboard.externalHint") : undefined,
    !isDesktopApp() ? t("desktop.dashboard.externalHintBrowser") : undefined,
  ].filter(Boolean);

  const rangeOptions = RANGE_PRESETS.map((preset) => ({
    value: preset.key,
    label: t(`desktop.dashboard.range.${preset.key}`),
  }));

  const isRunning = status?.state === "running";
  const isTransitioning = status?.state === "starting" || status?.state === "stopping";
  const isStopped = status?.state === "stopped";

  return (
    <section className="page-container">
      <PageHeader
        title={t("nav.dashboard")}
        description={
          <>
            <b className="font-semibold text-foreground">{t("desktop.dashboard.intro.lead")}</b>{" "}
            {t("desktop.dashboard.intro.rest")}
          </>
        }
      />
      {actionError && <ErrorBanner message={actionError} />}
      <HealthStrip stats={overview} />
      <OnboardingChecklist stats={overview} />

      <div className="usage-head">
        <SegmentedControl
          options={rangeOptions}
          value={rangeKey}
          onChange={setRangeKey}
          ariaLabel={t("usage.period")}
        />
        <span className="usage-cost">
          ≈<b>{formatCostUsd(overview.costUsd)}</b> {t("desktop.dashboard.costSuffix")}
        </span>
      </div>
      <StatsTiles stats={overview} />
      <TrendChart stats={overview} />

      <div className="grid gap-4 md:grid-cols-2">
        <AgentUsageList stats={overview} />
        <div className="list-card">
          <div className="lc-head">
            {t("desktop.dashboard.server")}
            <Badge
              variant={status ? STATUS_BADGE_VARIANT[status.state] : "secondary"}
              className="ml-auto"
            >
              {status ? t(STATUS_LABEL_KEY[status.state]) : t("common.loading")}
            </Badge>
          </div>
          <div className="lc-row">
            <div className="min-w-0">
              <span className="lc-title">{status ? `${status.host}:${status.port}` : "…"}</span>
              {overview.meanLatencyMs !== undefined && overview.meanLatencyMs !== null && (
                <span className="lc-sub">
                  {t("desktop.dashboard.serverPerf")
                    .replace("{lat}", formatLatency(overview.meanLatencyMs))
                    .replace("{ttft}", formatLatency(overview.meanTtftMs))}
                </span>
              )}
              {status?.last_error && (
                <span className="lc-sub text-drift">{status.last_error}</span>
              )}
              {serverHints.map((hint) => (
                <span key={hint} className="lc-sub">
                  {hint}
                </span>
              ))}
            </div>
            <div className="ml-auto flex flex-wrap justify-end gap-1.5">
              {canManageLifecycle && (
                <>
                  <Button
                    size="sm"
                    disabled={busyAction || isRunning || isTransitioning}
                    onClick={() => void run(api.startServer)}
                  >
                    {t("desktop.dashboard.start")}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyAction || isStopped || isTransitioning}
                    onClick={() => void run(api.stopServer)}
                  >
                    {t("desktop.dashboard.stop")}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyAction || isStopped || isTransitioning}
                    onClick={() => void run(api.restartServer)}
                  >
                    {t("desktop.dashboard.restart")}
                  </Button>
                </>
              )}
              <Button size="sm" variant="outline" onClick={() => overview.refresh()}>
                {t("desktop.dashboard.refresh")}
              </Button>
            </div>
          </div>
        </div>
      </div>

      {overview.providerCount !== undefined && (
        <div>
          <div className="section-label">{t("desktop.dashboard.catalog")}</div>
          <div className="stats">
            <div className="kpi">
              <b>{overview.providerCount}</b>
              <span>{t("desktop.dashboard.providerCount")}</span>
            </div>
            <div className="kpi">
              <b>{overview.exposedModels ?? 0}</b>
              <span>{t("desktop.dashboard.exposedCount")}</span>
            </div>
            <div className="kpi">
              <b>{overview.routableModels ?? 0}</b>
              <span>{t("desktop.dashboard.routableCount")}</span>
            </div>
            <div className="kpi">
              <b className={(overview.unroutedModels ?? 0) > 0 ? "text-warn" : undefined}>
                {overview.unroutedModels ?? 0}
              </b>
              <span>{t("desktop.dashboard.unroutedCount")}</span>
            </div>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">{t("desktop.dashboard.catalogHint")}</p>
        </div>
      )}
    </section>
  );
}
