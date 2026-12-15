import { useMemo, useState } from "react";
import { useI18n } from "@any-converter/core";
import { Button, Input, PageHeader } from "@any-converter/ui";

import { AddProviderSheet } from "../components/providers/AddProviderSheet";
import { DeleteProviderDialog } from "../components/providers/DeleteProviderDialog";
import { ProviderCard } from "../components/providers/ProviderCard";
import { ProviderDetailDialog } from "../components/providers/ProviderDetailDialog";
import { UnboundSection } from "../components/providers/UnboundSection";
import { useProvidersStrings } from "../components/providers/strings";
import { ConfirmDialog } from "../components/layout/Dialog";
import { ErrorBanner } from "../components/layout/ErrorBanner";
import { RestartBanner } from "../components/layout/RestartBanner";
import { useProvidersOverview } from "../hooks/useProvidersOverview";
import { agentUsesProvider } from "../lib/agents";
import { management, useServerRequest, type AgentSummary } from "../lib/management";

/**
 * Unified Providers page: provider cards (Zone 1), unbound accounts (Zone 2),
 * and an on-demand Add Provider dialog launched from the page header.
 */
export function ProvidersPage() {
  const { t } = useI18n();
  const s = useProvidersStrings();
  const { describeError } = useServerRequest();
  const overview = useProvidersOverview(describeError);
  const [filter, setFilter] = useState("");
  const [openProvider, setOpenProvider] = useState<string>();
  const [addOpen, setAddOpen] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [pendingDelete, setPendingDelete] = useState<{
    provider: string;
    agents: AgentSummary[];
  }>();
  const [deleting, setDeleting] = useState(false);

  const cards = useMemo(() => {
    const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      return overview.cards;
    }
    return overview.cards.filter((card) => {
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
  }, [overview.cards, filter]);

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

  /**
   * Always confirm via the unified dialog: if agents are wired to this
   * provider, show the affected agents and disconnect them before removal;
   * otherwise show a clean confirmation dialog (never `window.confirm`).
   */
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

  const resetCircuit = async (providerName: string) => {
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

  return (
    <section className="page-container">
      <PageHeader
        title={t("nav.providers")}
        description={s.subtitle}
        actions={
          <Button onClick={() => setAddOpen(true)} data-testid="open-add-provider">
            + {t("providers.addButton")}
          </Button>
        }
      />

      {(overview.error || actionError) && <ErrorBanner message={overview.error ?? actionError ?? ""} />}
      {overview.config?.restart_required && (
        <RestartBanner
          message={s.restartRequired}
          onRestarted={() => void overview.refresh()}
        />
      )}

      {overview.cards.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {overview.cards.length} {s.summaryProviders} · {totalExposed} {s.summaryExposed} ·{" "}
            {totalRouted} {s.summaryRouted}
          </span>
          {totalUnrouted > 0 && (
            <span className="font-medium text-warn">
              {totalUnrouted} {s.unroutedWarning}
            </span>
          )}
          <span className="grow" />
          <Input
            className="w-64"
            value={filter}
            placeholder={s.filter}
            onChange={(event) => setFilter(event.target.value)}
            data-testid="provider-filter"
          />
        </div>
      )}

      {/* Zone 1: configured providers */}
      {overview.cards.length === 0 && overview.error === undefined ? (
        <div className="grid justify-items-center gap-3 rounded-xl border border-dashed bg-card px-6 py-10 text-center">
          <p className="max-w-md text-[13px] text-muted-foreground">{s.empty}</p>
          <Button onClick={() => setAddOpen(true)}>+ {t("providers.addButton")}</Button>
        </div>
      ) : cards.length === 0 ? (
        <div className="rounded-xl border bg-card px-4 py-8 text-center text-[13px] text-muted-foreground">
          {s.noMatches}
        </div>
      ) : (
        <div className="grid gap-3" data-testid="provider-cards">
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

      {/* On-demand onboarding dialog */}
      {addOpen && (
        <AddProviderSheet
          accounts={overview.accounts}
          onChanged={overview.refresh}
          onClose={() => setAddOpen(false)}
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
