import { Badge, Button } from "@any-converter/ui";

import type { QuotaEntry } from "../../lib/management";
import type { ProviderCardView } from "../../hooks/useProvidersOverview";
import { ProviderIcon } from "./ProviderIcon";
import { useProvidersStrings } from "./strings";

function QuotaStrip({ quota }: { quota: QuotaEntry | undefined }) {
  const s = useProvidersStrings();
  const windows = quota?.windows ?? [];
  if (windows.length === 0) {
    return <span className="text-xs text-muted-foreground">{s.quotaNone}</span>;
  }
  return (
    <span className="inline-flex max-w-56 flex-wrap items-center gap-1.5">
      {windows.slice(0, 3).map((window) => (
        <span
          key={window.name}
          className="inline-flex h-1.5 w-14 overflow-hidden rounded bg-muted"
          title={`${window.name}: ${Math.round(window.used)}%${
            window.resets ? ` · ${s.quotaResets} ${new Date(window.resets).toLocaleString()}` : ""
          }`}
        >
          <span
            className={
              window.used >= 95
                ? "block h-full bg-drift"
                : window.used >= 70
                  ? "block h-full bg-warn"
                  : "block h-full bg-ok"
            }
            style={{ width: `${Math.min(100, Math.max(0, window.used))}%` }}
          />
        </span>
      ))}
    </span>
  );
}

/**
 * Zone 1: one card per provider — name and wire, credential story
 * (key / accounts / plugin), each bound account's quota, and model/route
 * summary. Uses non-nested interactive controls so keyboard navigation and
 * screen readers see a valid card action + separate Delete button.
 */
export function ProviderCard({
  card,
  quotaOf,
  onOpen,
  onDelete,
  onResetCircuit,
}: {
  card: ProviderCardView;
  quotaOf: (accountId: string) => QuotaEntry | undefined;
  onOpen: () => void;
  onDelete: () => void;
  onResetCircuit?: () => void;
}) {
  const s = useProvidersStrings();
  const { provider, accounts, circuits } = card;
  const isPlugin = provider.plugin;
  const usesAccounts = accounts.length > 0;
  const worstCircuit = circuits[0];

  return (
    <article
      className="flex items-start gap-3 rounded-xl border bg-card p-4 transition-colors hover:border-primary/45"
      data-provider-card={provider.name}
    >
      <button
        type="button"
        className="grid min-w-0 flex-1 gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 rounded-md"
        onClick={onOpen}
      >
        <div className="flex flex-wrap items-center gap-2">
          <ProviderIcon
            id={accounts[0]?.provider}
            name={provider.name}
            baseUrl={provider.base_url}
          />
          <span className="text-[13px] font-semibold">{provider.name}</span>
          <Badge variant="secondary">{provider.format}</Badge>
          {isPlugin ? (
            <Badge variant="secondary">{s.pluginBadge}</Badge>
          ) : usesAccounts ? (
            <Badge variant="secondary">
              {s.oauthBadge} ×{accounts.length}
            </Badge>
          ) : provider.api_key_configured ? (
            <Badge variant="ok">{s.keyConfigured}</Badge>
          ) : (
            <Badge variant="drift">{s.keyMissing}</Badge>
          )}
          {provider.privacy_effective && <Badge variant="secondary">{s.privacyBadge}</Badge>}
          {worstCircuit && (
            <Badge variant={worstCircuit.state === "open" ? "drift" : "warn"}>
              {worstCircuit.state === "open"
                ? s.circuitOpen
                : worstCircuit.state === "cooldown"
                  ? s.circuitCooldown
                  : s.circuitHalfOpen}
              {worstCircuit.remaining_secs > 0 ? ` · ${worstCircuit.remaining_secs}s` : ""}
            </Badge>
          )}
          {card.catalog?.status === "ok" && (
            <span className="text-xs font-medium text-ok">
              {s.discoveryOk} · {card.catalog.discovered_count}
            </span>
          )}
          {card.catalog?.status === "error" && (
            <span className="text-xs font-medium text-drift">{s.discoveryFailed}</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {usesAccounts ? (
            <span className="inline-flex flex-wrap items-center gap-2">
              {accounts.slice(0, 2).map((account) => (
                <span key={account.id} className="inline-flex items-center gap-1.5">
                  <span className="max-w-40 truncate" title={account.id}>
                    {s.signedInAs} {account.account || account.id}
                  </span>
                  <QuotaStrip quota={quotaOf(account.id)} />
                </span>
              ))}
              {accounts.length > 2 && <span>+{accounts.length - 2}</span>}
            </span>
          ) : (
            <span className="truncate font-mono">{provider.base_url || "—"}</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {card.exposed.length} {s.modelsCount} · {card.routed} {s.routedCount}
          </span>
          {card.unrouted > 0 && (
            <span className="font-medium text-warn">
              {card.unrouted} {s.cardUnrouted}
            </span>
          )}
        </div>
      </button>

      <div className="flex shrink-0 items-center gap-1">
        {worstCircuit && onResetCircuit && (
          <Button size="sm" variant="outline" onClick={onResetCircuit}>
            {s.circuitReset}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onOpen}>
          {s.detail}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="text-muted-foreground hover:text-drift"
          onClick={onDelete}
        >
          {s.delete}
        </Button>
      </div>
    </article>
  );
}
