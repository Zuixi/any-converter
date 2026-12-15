import { useMemo, useState } from "react";
import { useI18n } from "@any-converter/core";
import { AlertBanner, Button, Input, PageHeader, SegmentedControl } from "@any-converter/ui";

import { AddProviderSheet } from "../components/providers/AddProviderSheet";
import { DeleteProviderDialog } from "../components/providers/DeleteProviderDialog";
import { ProviderCard } from "../components/providers/ProviderCard";
import { ProviderDetailDialog } from "../components/providers/ProviderDetailDialog";
import { ProviderIcon } from "../components/providers/ProviderIcon";
import { UnboundSection } from "../components/providers/UnboundSection";
import { useProvidersStrings } from "../components/providers/strings";
import { ConfirmDialog } from "../components/layout/Dialog";
import { ErrorBanner } from "../components/layout/ErrorBanner";
import { RestartBanner } from "../components/layout/RestartBanner";
import { useProvidersOverview } from "../hooks/useProvidersOverview";
import { agentUsesProvider } from "../lib/agents";
import { management, useServerRequest, type AgentSummary } from "../lib/management";

type ProviderFilter = "all" | "api_key" | "oauth" | "alerts";

const EMPTY_QUICK_STARTERS: ReadonlyArray<{
  kind: "preset" | "subscription";
  id: string;
  label: string;
  hint: string;
  baseUrl?: string;
}> = [
  { kind: "preset", id: "openai", label: "OpenAI", hint: "api.openai.com", baseUrl: "https://api.openai.com" },
  { kind: "preset", id: "anthropic", label: "Anthropic", hint: "api.anthropic.com", baseUrl: "https://api.anthropic.com" },
  { kind: "preset", id: "gemini", label: "Google Gemini", hint: "generativelanguage.googleapis.com", baseUrl: "https://generativelanguage.googleapis.com" },
  { kind: "preset", id: "deepseek", label: "DeepSeek", hint: "api.deepseek.com", baseUrl: "https://api.deepseek.com" },
  { kind: "subscription", id: "claude", label: "Claude", hint: "OAuth" },
  { kind: "subscription", id: "copilot", label: "Copilot", hint: "OAuth" },
];

/**
 * Unified Providers page: calm filterable 2-column provider grid, unbound
 * accounts section, quick-start onboarding on empty state, and a 2-step
 * Add Provider dialog.
 */
export function ProvidersPage() {
  const { t } = useI18n();
  const s = useProvidersStrings();
  const { describeError } = useServerRequest();
  const overview = useProvidersOverview(describeError);

  const [filterKind, setFilterKind] = useState<ProviderFilter>("all");
  const [filter, setFilter] = useState("");
  const [openProvider, setOpenProvider] = useState<string>();
  const [addLaunch, setAddLaunch] = useState<
    { open: true; presetId?: string; subscription?: string } | undefined
  >();
  const [actionError, setActionError] = useState<string>();
  const [pendingDelete, setPendingDelete] = useState<{
    provider: string;
    agents: AgentSummary[];
  }>();
  const [deleting, setDeleting] = useState(false);

  const counts = useMemo(() => {
    let apiKey = 0;
    let oauth = 0;
    let alerts = 0;
    for (const card of overview.cards) {
      const usesAccounts = card.accounts.length > 0 || card.provider.plugin;
      if (usesAccounts) oauth += 1;
      else apiKey += 1;
      const missingKey = !usesAccounts && !card.provider.api_key_configured;
      if (card.circuits.length > 0 || missingKey) alerts += 1;
    }
    return { all: overview.cards.length, apiKey, oauth, alerts };
  }, [overview.cards]);

  const cards = useMemo(() => {
    const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return overview.cards.filter((card) => {
      const usesAccounts = card.accounts.length > 0 || card.provider.plugin;
      const hasAlert =
        card.circuits.length > 0 || (!usesAccounts && !card.provider.api_key_configured);
      if (filterKind === "api_key" && usesAccounts) return false;
      if (filterKind === "oauth" && !usesAccounts) return false;
      if (filterKind === "alerts" && !hasAlert) return false;
      if (words.length === 0) return true;
      const text = [
        card.provider.name,
        card.provider.format,
        card.provider.base_url,
        ...card.provider.accounts,
        ...card.exposed,
      ]
        .join(" ")
        .toLowerCase();
      return words.every((word) => text.includes(word));
    });
  }, [overview.cards, filterKind, filter]);

  const open = overview.cards.find((card) => card.provider.name === openProvider);

  const removeProvider = async (name: string) => {
    const current = await management.getConfig();
    const next = await management.patchConfig(current.revision, { remove_providers: [name] });
    await management.deleteProviderSecret(next.revision, name).catch(() => undefined);
    if (openProvider === name) {
      setOpenProvider(undefined);
    }
    await overview.refresh();
  };

  const requestDelete = async (name: string) => {
    setActionError(undefined);
    try {
      const agents = await management.listAgents();
      const wired = agents.filter(
        (agent) =>
          (agent.status === "connected" || agent.status === "drifted") &&
          agentUsesProvider(agent, name),
      );
      setPendingDelete({ provider: name, agents: wired });
    } catch (cause) {
      setActionError(describeError(cause));
    }
  };

  const resetCircuit = async (providerName?: string) => {
    setActionError(undefined);
    try {
      await management.resetResilience(providerName);
      await overview.refresh();
    } catch (cause) {
      setActionError(describeError(cause));
    }
  };

  const confirmDelete = async () => {
    if (!pendingDelete) {
      return;
    }
    setActionError(undefined);
    setDeleting(true);
    try {
      for (const agent of pendingDelete.agents) {
        await management.agentAction(agent.id, "disconnect");
      }
      await removeProvider(pendingDelete.provider);
      setPendingDelete(undefined);
    } catch (cause) {
      setActionError(describeError(cause));
    } finally {
      setDeleting(false);
    }
  };

  const totalExposed = overview.cards.reduce((total, card) => total + card.exposed.length, 0);
  const totalRouted = overview.cards.reduce((total, card) => total + card.routed, 0);
  const totalUnrouted = overview.cards.reduce((total, card) => total + card.unrouted, 0);
  const openCircuits = overview.cards.flatMap((card) => card.circuits);

  const filterOptions = [
    { value: "all" as const, label: s.filterAll, count: counts.all },
    { value: "api_key" as const, label: s.filterApiKey, count: counts.apiKey },
    { value: "oauth" as const, label: s.filterOAuth, count: counts.oauth },
    ...(counts.alerts > 0
      ? [{ value: "alerts" as const, label: s.filterAlerts, count: counts.alerts }]
      : []),
  ];

  return (
    <section className="page-container">
      <PageHeader
        title={t("nav.providers")}
        description={s.subtitle}
        actions={
          <>
            {overview.cards.length > 0 && (
              <span className="hidden text-xs tabular-nums text-muted-foreground sm:inline">
                {totalExposed} {s.summaryExposed} · {totalRouted} {s.summaryRouted}
                {totalUnrouted > 0 && (
                  <span className="ml-1.5 font-medium text-warn">
                    · {totalUnrouted} {s.unroutedWarning}
                  </span>
                )}
              </span>
            )}
            <Button onClick={() => setAddLaunch({ open: true })} data-testid="open-add-provider">
              + {t("providers.addButton")}
            </Button>
          </>
        }
      />

      {(overview.error || actionError) && (
        <ErrorBanner message={overview.error ?? actionError ?? ""} />
      )}
      {overview.config?.restart_required && (
        <RestartBanner
          message={s.restartRequired}
          onRestarted={() => void overview.refresh()}
        />
      )}
      {openCircuits.length > 0 && (
        <AlertBanner tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {s.circuitBannerPrefix}{" "}
              {openCircuits
                .map(
                  (c) =>
                    `${c.provider}${c.remaining_secs > 0 ? ` (${c.remaining_secs}s)` : ""}`,
                )
                .join(", ")}
            </span>
            <Button size="sm" variant="outline" onClick={() => void resetCircuit(undefined)}>
              {s.resetAllCircuits}
            </Button>
          </div>
        </AlertBanner>
      )}

      {/* Filter bar aligned with AgentsPage */}
      {overview.cards.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SegmentedControl
            options={filterOptions}
            value={filterKind}
            onChange={setFilterKind}
            ariaLabel={t("nav.providers")}
          />
          <Input
            className="w-64"
            value={filter}
            placeholder={s.filter}
            onChange={(event) => setFilter(event.target.value)}
            data-testid="provider-filter"
          />
        </div>
      )}

      {/* Zone 1: configured providers or quick-start empty state */}
      {overview.cards.length === 0 && overview.error === undefined ? (
        <div className="grid gap-6 rounded-2xl border bg-card p-6 sm:p-8">
          <div className="space-y-1">
            <h2 className="text-[15px] font-semibold">{s.emptyTitle}</h2>
            <p className="max-w-lg text-xs leading-relaxed text-muted-foreground">
              {s.emptyQuickStart}
            </p>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {EMPTY_QUICK_STARTERS.map((starter) => (
              <button
                key={`${starter.kind}-${starter.id}`}
                type="button"
                className="flex items-center gap-3 rounded-xl border bg-background/60 px-3.5 py-3 text-left transition-all hover:border-primary/50 hover:bg-accent/30"
                onClick={() =>
                  setAddLaunch(
                    starter.kind === "preset"
                      ? { open: true, presetId: starter.id }
                      : { open: true, subscription: starter.id },
                  )
                }
              >
                <ProviderIcon
                  id={starter.id}
                  name={starter.label}
                  baseUrl={starter.baseUrl}
                  size="md"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium leading-tight">
                    {starter.label}
                  </span>
                  <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">
                    {starter.hint}
                  </span>
                </span>
              </button>
            ))}
          </div>

          <div>
            <Button variant="outline" onClick={() => setAddLaunch({ open: true })}>
              {s.emptyBrowseAll} →
            </Button>
          </div>
        </div>
      ) : cards.length === 0 ? (
        <div className="rounded-xl border bg-card px-4 py-10 text-center text-[13px] text-muted-foreground">
          {s.noMatches}
        </div>
      ) : (
        <div className="grid gap-3 xl:grid-cols-2" data-testid="provider-cards">
          {cards.map((card) => (
            <ProviderCard
              key={card.provider.name}
              card={card}
              quotaOf={(id) => overview.quotas[id]}
              onOpen={() => setOpenProvider(card.provider.name)}
              onDelete={() => void requestDelete(card.provider.name)}
              onResetCircuit={() => void resetCircuit(card.provider.name)}
            />
          ))}
        </div>
      )}

      {/* Zone 2: signed-in accounts not attached to a provider */}
      <UnboundSection unbound={overview.unbound} onChanged={overview.refresh} />

      {/* On-demand 2-step onboarding dialog */}
      {addLaunch && (
        <AddProviderSheet
          accounts={overview.accounts}
          initialPresetId={addLaunch.presetId}
          initialSubscription={addLaunch.subscription}
          onChanged={overview.refresh}
          onClose={() => setAddLaunch(undefined)}
        />
      )}

      {pendingDelete && pendingDelete.agents.length > 0 && (
        <DeleteProviderDialog
          provider={pendingDelete.provider}
          agents={pendingDelete.agents}
          busy={deleting}
          onCancel={() => {
            if (!deleting) {
              setPendingDelete(undefined);
            }
          }}
          onConfirm={() => void confirmDelete()}
        />
      )}

      {pendingDelete && pendingDelete.agents.length === 0 && (
        <ConfirmDialog
          title={t("providers.deleteSimpleTitle").replace("{provider}", pendingDelete.provider)}
          description={s.deleteConfirm}
          confirmLabel={deleting ? s.deleting : s.delete}
          cancelLabel={s.cancel}
          destructive
          busy={deleting}
          onCancel={() => {
            if (!deleting) {
              setPendingDelete(undefined);
            }
          }}
          onConfirm={() => void confirmDelete()}
        />
      )}

      {open && (
        <ProviderDetailDialog
          card={open}
          globalPrivacyEnabled={overview.config?.privacy?.enabled ?? false}
          allAccounts={overview.accounts}
          quotaOf={(id) => overview.quotas[id]}
          plugins={overview.plugins}
          onClose={() => setOpenProvider(undefined)}
          onChanged={overview.refresh}
        />
      )}
    </section>
  );
}
