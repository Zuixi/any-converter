import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@any-converter/core";
import { AlertBanner, Button, Card, CardContent, Input, PageHeader, SegmentedControl } from "@any-converter/ui";

import { AgentDiffModal } from "../components/agents/AgentDiffModal";
import { AgentRow, type AgentAction, type AgentActionOptions } from "../components/agents/AgentRow";
import { ConfirmDialog } from "../components/layout/Dialog";
import { agentMeta, STATUS_ORDER } from "../lib/agents";
import {
  management,
  useServerRequest,
  type AgentStatus,
  type AgentSummary,
} from "../lib/management";

type AgentFilter = "all" | "wired" | "available" | "absent";

/** Rows share one list; captions only split the states worth telling apart. */
const GROUPS: ReadonlyArray<{
  key: Exclude<AgentFilter, "all">;
  statuses: AgentStatus[];
  labelKey: "agents.group.wired" | "agents.group.available" | "agents.group.absent";
}> = [
  { key: "wired", statuses: ["connected", "drifted"], labelKey: "agents.group.wired" },
  { key: "available", statuses: ["disconnected"], labelKey: "agents.group.available" },
  { key: "absent", statuses: ["absent"], labelKey: "agents.group.absent" },
];

export function AgentsPage() {
  const { t } = useI18n();
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [models, setModels] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<AgentFilter>("all");
  const [showAbsent, setShowAbsent] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [diffAgent, setDiffAgent] = useState<AgentSummary | null>(null);
  const [pendingDisconnect, setPendingDisconnect] = useState<AgentSummary | null>(null);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const visible = useRef(true);

  const { describeError } = useServerRequest();

  const refresh = useCallback(async () => {
    if (!visible.current) return;
    try {
      const { agents: list, models: ids } = await management.agentsWithModels();
      setAgents(list);
      setModels(ids);
      setError(undefined);
    } catch (cause) {
      setError(describeError(cause));
    }
  }, [describeError]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 10_000);
    const onVisibility = () => {
      visible.current = document.visibilityState === "visible";
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  const executeAction = useCallback(
    async (agent: AgentSummary, action: AgentAction, options?: AgentActionOptions) => {
      setBusy(`${agent.id}:${action}`);
      setNotice(undefined);
      try {
        const report = await management.agentAction(
          agent.id,
          action,
          action === "connect" ? options : undefined,
        );
        const files = report.files_written?.length ?? 0;
        setNotice(
          files > 0
            ? t("agents.notice.files")
                .replace("{agent}", agentMeta(agent.id).label)
                .replace("{status}", report.status)
                .replace("{files}", String(files))
            : t("agents.notice")
                .replace("{agent}", agentMeta(agent.id).label)
                .replace("{status}", report.status),
        );
        await refresh();
      } catch (cause) {
        setError(describeError(cause));
      } finally {
        setBusy(null);
      }
    },
    [refresh, describeError, t],
  );

  const act = useCallback(
    (agent: AgentSummary, action: AgentAction, options?: AgentActionOptions) => {
      if (action === "disconnect") {
        setPendingDisconnect(agent);
        return;
      }
      void executeAction(agent, action, options);
    },
    [executeAction],
  );

  const sorted = useMemo(
    () =>
      [...agents].sort(
        (a, b) =>
          STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
          agentMeta(a.id).label.localeCompare(agentMeta(b.id).label),
      ),
    [agents],
  );

  const counts = useMemo(() => {
    let wired = 0;
    let available = 0;
    let absent = 0;
    for (const agent of agents) {
      if (agent.status === "connected" || agent.status === "drifted") wired += 1;
      else if (agent.status === "disconnected") available += 1;
      else absent += 1;
    }
    return { all: agents.length, wired, available, absent };
  }, [agents]);

  const trimmedQuery = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    const words = trimmedQuery.split(/\s+/).filter(Boolean);
    return sorted.filter((agent) => {
      if (filter === "wired" && agent.status !== "connected" && agent.status !== "drifted") return false;
      if (filter === "available" && agent.status !== "disconnected") return false;
      if (filter === "absent" && agent.status !== "absent") return false;
      if (words.length === 0) return true;
      const haystack = `${agent.id} ${agentMeta(agent.id).label} ${agent.model ?? ""}`.toLowerCase();
      return words.every((word) => haystack.includes(word));
    });
  }, [sorted, filter, trimmedQuery]);

  const hasDrift = agents.some((agent) => agent.status === "drifted");
  // When searching or explicitly filtering `absent`, always expand absent rows.
  const absentExpanded = showAbsent || filter === "absent" || trimmedQuery.length > 0;

  const filterOptions = [
    { value: "all" as const, label: t("agents.filter.all"), count: counts.all },
    { value: "wired" as const, label: t("agents.filter.wired"), count: counts.wired },
    { value: "available" as const, label: t("agents.filter.available"), count: counts.available },
    { value: "absent" as const, label: t("agents.filter.absent"), count: counts.absent },
  ];

  return (
    <>
      <section className="page-container">
        <PageHeader
          title={t("nav.agents")}
          description={t("agents.subtitle")}
          actions={
            <>
              <span className="text-xs text-muted-foreground">
                {models.length > 0
                  ? t("agents.modelCount").replace("{count}", String(models.length))
                  : t("agents.noModels")}
              </span>
              <Button size="sm" variant="outline" onClick={() => void refresh()}>
                {t("agents.refresh")}
              </Button>
            </>
          }
        />

        {error && <AlertBanner tone="error">{error}</AlertBanner>}
        {notice && <AlertBanner tone="ok">{notice}</AlertBanner>}
        {hasDrift && <AlertBanner tone="error">{t("agents.drift_banner")}</AlertBanner>}

        {agents.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SegmentedControl
              options={filterOptions}
              value={filter}
              onChange={setFilter}
              ariaLabel={t("nav.agents")}
            />
            <Input
              className="w-64"
              value={query}
              placeholder={t("agents.searchPlaceholder")}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        )}

        {agents.length === 0 ? (
          <Card>
            <CardContent className="grid justify-items-center gap-1 py-10 text-center">
              <p className="font-medium">{t("agents.empty.title")}</p>
              <p className="max-w-md text-[13px] text-muted-foreground">{t("agents.empty.body")}</p>
            </CardContent>
          </Card>
        ) : filtered.length === 0 ? (
          <div className="rounded-xl border bg-card px-4 py-8 text-center text-[13px] text-muted-foreground">
            {t("agents.noMatches")}
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border bg-card">
            {GROUPS.map((group) => {
              const rows = filtered.filter((agent) => group.statuses.includes(agent.status));
              if (rows.length === 0) return null;
              const isAbsentGroup = group.key === "absent";
              const collapsed = isAbsentGroup && !absentExpanded;
              return (
                <section key={group.labelKey} aria-label={t(group.labelKey)}>
                  <div className="flex items-center justify-between gap-2 border-b bg-muted/40 px-4 py-2">
                    <h2 className="text-[11px] font-semibold uppercase tracking-[0.05em] text-muted-foreground">
                      {t(group.labelKey)}
                      <span className="ml-1.5 tabular-nums opacity-75">({rows.length})</span>
                    </h2>
                    {isAbsentGroup && filter === "all" && trimmedQuery.length === 0 && (
                      <button
                        type="button"
                        onClick={() => setShowAbsent((value) => !value)}
                        className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                      >
                        {showAbsent
                          ? t("agents.group.hideAbsent")
                          : t("agents.group.showAbsent").replace("{count}", String(rows.length))}
                      </button>
                    )}
                  </div>
                  {!collapsed && (
                    <ul className="divide-y">
                      {rows.map((agent) => (
                        <AgentRow
                          key={agent.id}
                          agent={agent}
                          models={models}
                          expanded={openId === agent.id}
                          busy={busy?.startsWith(`${agent.id}:`) ?? false}
                          onToggle={() => setOpenId((current) => (current === agent.id ? null : agent.id))}
                          onAction={(action, options) => act(agent, action, options)}
                          onViewDiff={() => setDiffAgent(agent)}
                        />
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </section>

      {diffAgent && <AgentDiffModal agent={diffAgent} onClose={() => setDiffAgent(null)} />}

      {pendingDisconnect && (
        <ConfirmDialog
          title={t("agents.confirm.disconnectTitle").replace(
            "{agent}",
            agentMeta(pendingDisconnect.id).label,
          )}
          description={t("agents.confirm.disconnect").replace(
            "{agent}",
            agentMeta(pendingDisconnect.id).label,
          )}
          cancelLabel={t("agents.confirm.cancel")}
          confirmLabel={t("agents.restore")}
          destructive
          busy={busy === `${pendingDisconnect.id}:disconnect`}
          onCancel={() => setPendingDisconnect(null)}
          onConfirm={() => {
            const target = pendingDisconnect;
            setPendingDisconnect(null);
            void executeAction(target, "disconnect");
          }}
        />
      )}
    </>
  );
}
