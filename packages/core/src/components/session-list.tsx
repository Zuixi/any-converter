import { useEffect, useMemo, useState } from "react";

import type { SessionSummary } from "@any-converter/shared";
import { formatCostUsd, formatTimestamp } from "@any-converter/shared";
import { AlertBanner, Badge, Button, Input, SegmentedControl, cn } from "@any-converter/ui";

import { useSessions } from "../hooks/use-sessions";
import { useI18n } from "../i18n";
import { SessionDrawer } from "./session/SessionDrawer";

const ALL_AGENTS = "__all__";

/** Compact relative time (`2m`, `3h`, `4d`), falling back to formatted date. */
function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return new Date(ts).toLocaleDateString();
}

function sessionKey(session: SessionSummary): string {
  return `${session.client_id}\u0000${session.session_id}`;
}

/**
 * Layer 1: Full-width compact Session Index Table.
 * Clicking any row slides open the dsh-style Trajectory Drawer without
 * losing the table's scroll position or active filters.
 */
export function SessionList() {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [agentFilter, setAgentFilter] = useState(ALL_AGENTS);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const { sessions, total, loading, error, loadMore } = useSessions(debounced);

  useEffect(() => {
    const handle = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(handle);
  }, [query]);

  // Distinct agent ids present in the loaded sessions for quick filtering.
  const agentOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const session of sessions) {
      counts.set(session.client_id, (counts.get(session.client_id) ?? 0) + 1);
    }
    const entries = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return [
      { value: ALL_AGENTS, label: t("logs.filter.allAgents"), count: sessions.length },
      ...entries.slice(0, 6).map(([id, count]) => ({ value: id, label: id, count })),
    ];
  }, [sessions, t]);

  // Reset agent filter if the selected agent disappears after a new search.
  useEffect(() => {
    if (agentFilter !== ALL_AGENTS && !sessions.some((s) => s.client_id === agentFilter)) {
      setAgentFilter(ALL_AGENTS);
    }
  }, [agentFilter, sessions]);

  const filtered = useMemo(
    () =>
      sessions.filter((session) => {
        if (agentFilter !== ALL_AGENTS && session.client_id !== agentFilter) return false;
        if (errorsOnly && session.errors === 0) return false;
        return true;
      }),
    [sessions, agentFilter, errorsOnly],
  );

  const selectedSession =
    selectedKey === null
      ? null
      : (sessions.find((session) => sessionKey(session) === selectedKey) ?? null);

  return (
    <>
      <div className="grid min-w-0 gap-4">
        {/* Compact Filter Bar */}
        <div className="flex flex-wrap items-center gap-2.5">
          {agentOptions.length > 2 && (
            <SegmentedControl
              options={agentOptions}
              value={agentFilter}
              onChange={setAgentFilter}
              ariaLabel={t("logs.table.agent")}
            />
          )}

          <Button
            size="sm"
            variant={errorsOnly ? "destructive" : "outline"}
            aria-pressed={errorsOnly}
            onClick={() => setErrorsOnly((v) => !v)}
          >
            {t("logs.filter.errorsOnly")}
          </Button>

          <span className="grow" />

          <span className="text-xs tabular-nums text-muted-foreground">
            {filtered.length === total ? `${total}` : `${filtered.length} / ${total}`}{" "}
            {t("logs.sessions")}
          </span>

          <Input
            id="session-search"
            aria-label={t("logs.search")}
            className="w-64 max-w-full"
            placeholder={t("logs.searchPlaceholder")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>

        {loading && sessions.length === 0 && (
          <div className="rounded-xl border bg-card px-4 py-6 text-[13px] text-muted-foreground">
            {t("logs.loading")}
          </div>
        )}
        {error && <AlertBanner tone="error">{error}</AlertBanner>}

        {/* Full-Width Compact Session Index Table */}
        <div className="min-w-0 overflow-hidden rounded-xl border bg-card">
          {filtered.length === 0 && !loading && !error ? (
            <div className="px-4 py-10 text-center text-[13px] text-muted-foreground">
              {sessions.length === 0 ? t("logs.noLogs") : t("logs.noMatches")}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr className="border-b bg-muted/40 text-left text-[11px] font-semibold uppercase tracking-[0.04em] text-muted-foreground">
                    <th className="w-[132px] px-3.5 py-2">{t("logs.table.agent")}</th>
                    <th className="min-w-[220px] px-3 py-2">{t("logs.table.session")}</th>
                    <th className="w-[180px] px-3 py-2">{t("logs.table.model")}</th>
                    <th className="w-[64px] px-3 py-2 text-right">{t("logs.table.turns")}</th>
                    <th className="w-[136px] px-3 py-2 text-right">{t("logs.table.tokens")}</th>
                    <th className="w-[78px] px-3 py-2 text-right">{t("logs.table.cost")}</th>
                    <th className="w-[74px] px-3 py-2 text-right">{t("logs.table.status")}</th>
                    <th className="w-[88px] px-3.5 py-2 text-right">{t("logs.table.lastActive")}</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((session) => {
                    const key = sessionKey(session);
                    const isSelected = selectedKey === key;
                    const totalTokens = session.input_tokens + session.output_tokens;
                    return (
                      <tr
                        key={key}
                        tabIndex={0}
                        onClick={() => setSelectedKey(key)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            setSelectedKey(key);
                          }
                        }}
                        className={cn(
                          "cursor-pointer border-b border-border/70 transition-colors last:border-b-0 hover:bg-accent/55 focus-visible:bg-accent/55 focus-visible:outline-none",
                          isSelected && "bg-primary/10",
                        )}
                      >
                        <td className="px-3.5 py-2.5 align-middle">
                          <Badge variant="secondary" className="max-w-[116px] truncate">
                            {session.client_id}
                          </Badge>
                        </td>
                        <td className="max-w-[380px] px-3 py-2.5 align-middle">
                          <div className="truncate font-medium text-foreground" title={session.title || t("logs.noPrompt")}>
                            {session.title || t("logs.noPrompt")}
                          </div>
                          {session.session_id && (
                            <div className="truncate font-mono text-[11px] text-muted-foreground">
                              {session.session_id}
                            </div>
                          )}
                        </td>
                        <td className="max-w-[180px] px-3 py-2.5 align-middle">
                          <span className="block truncate font-mono text-xs text-muted-foreground" title={session.model}>
                            {session.model}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-right align-middle tabular-nums">
                          {session.requests}
                        </td>
                        <td className="px-3 py-2.5 text-right align-middle tabular-nums">
                          <div className="text-xs font-medium">{totalTokens.toLocaleString()}</div>
                          {session.cache_read_tokens > 0 && (
                            <div className="text-[10.5px] text-muted-foreground">
                              {t("logs.cacheShort")} {session.cache_read_tokens.toLocaleString()}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right align-middle text-xs tabular-nums text-muted-foreground">
                          {session.cost_usd > 0 ? formatCostUsd(session.cost_usd) : "—"}
                        </td>
                        <td className="px-3 py-2.5 text-right align-middle">
                          {session.errors > 0 ? (
                            <Badge variant="drift">{session.errors}</Badge>
                          ) : (
                            <span
                              className="inline-block h-2 w-2 rounded-full bg-ok"
                              title={t("logs.inspector.statusOk")}
                            />
                          )}
                        </td>
                        <td
                          className="whitespace-nowrap px-3.5 py-2.5 text-right align-middle text-xs tabular-nums text-muted-foreground"
                          title={formatTimestamp(session.last)}
                        >
                          {formatRelativeTime(session.last)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {sessions.length < total && (
          <Button variant="outline" size="sm" className="w-fit" onClick={() => void loadMore()}>
            {t("logs.showMore")}
          </Button>
        )}
      </div>

      {selectedSession && (
        <SessionDrawer session={selectedSession} onClose={() => setSelectedKey(null)} />
      )}
    </>
  );
}
