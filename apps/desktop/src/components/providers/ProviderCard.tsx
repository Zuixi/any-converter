import { Badge, Button } from "@any-converter/ui";

import { PROVIDER_FORMATS } from "../../lib/constants";
import type { QuotaEntry } from "../../lib/management";
import type { ProviderCardView } from "../../hooks/useProvidersOverview";
import { ProviderIcon } from "./ProviderIcon";
import { useProvidersStrings } from "./strings";

function formatShortLabel(value: string): string {
  return PROVIDER_FORMATS.find((item) => item.value === value)?.label ?? value;
}

function compactEndpoint(baseUrl: string): string {
  if (!baseUrl) return "—";
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    const path = parsed.pathname.replace(/\/+$/, "");
    return path && path !== "/" ? `${host}${path}` : host;
  } catch {
    return baseUrl;
  }
}

function QuotaStrip({ quota }: { quota: QuotaEntry | undefined }) {
  const s = useProvidersStrings();
  const windows = quota?.windows ?? [];
  if (windows.length === 0) {
    return <span className="text-xs text-muted-foreground">{s.quotaNone}</span>;
  }
  return (
    <span className="inline-flex max-w-44 flex-wrap items-center gap-1.5">
      {windows.slice(0, 3).map((window) => (
        <span
          key={window.name}
          className="inline-flex h-1.5 w-12 overflow-hidden rounded-full bg-muted"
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
 * Calm 3-tier provider card:
 * 1. Brand icon, name, quiet protocol label, and one primary status signal
 * 2. Endpoint host (or bound accounts + quota bars)
 * 3. Model/route counts + privacy indicator + inline actions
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

  const hasAlert = Boolean(worstCircuit) || (!isPlugin && !usesAccounts && !provider.api_key_configured);

  return (
    <article
      className={`group flex flex-col justify-between gap-3.5 rounded-xl border bg-card p-4 transition-all hover:border-primary/45 hover:shadow-sm ${
        worstCircuit?.state === "open"
          ? "border-drift/40"
          : worstCircuit
            ? "border-warn/40"
            : ""
      }`}
      data-provider-card={provider.name}
    >
      {/* Clickable card body */}
      <button
        type="button"
        className="grid gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 rounded-md"
        onClick={onOpen}
      >
        {/* Tier 1: Identity + Primary Status */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <ProviderIcon
              id={accounts[0]?.provider}
              name={provider.name}
              baseUrl={provider.base_url}
              size="lg"
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-semibold leading-tight">
                  {provider.name}
                </span>
              </div>
              <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                {formatShortLabel(provider.format)}
                {isPlugin
                  ? ` · ${s.pluginBadge}`
                  : usesAccounts
                    ? ` · ${s.oauthBadge} ×${accounts.length}`
                    : ""}
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {worstCircuit ? (
              <Badge variant={worstCircuit.state === "open" ? "drift" : "warn"}>
                {worstCircuit.state === "open"
                  ? s.circuitOpen
                  : worstCircuit.state === "cooldown"
                    ? s.circuitCooldown
                    : s.circuitHalfOpen}
                {worstCircuit.remaining_secs > 0 ? ` · ${worstCircuit.remaining_secs}s` : ""}
              </Badge>
            ) : !isPlugin && !usesAccounts && !provider.api_key_configured ? (
              <Badge variant="drift">{s.keyMissing}</Badge>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-ok-soft/60 px-2 py-0.5 text-[11px] font-medium text-ok">
                <span className="h-1.5 w-1.5 rounded-full bg-ok" aria-hidden="true" />
                {isPlugin ? s.pluginBadge : usesAccounts ? s.oauthBadge : s.keyConfigured}
              </span>
            )}
          </div>
        </div>

        {/* Tier 2: Endpoint or Accounts */}
        <div className="min-w-0 text-xs text-muted-foreground">
          {usesAccounts ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              {accounts.slice(0, 2).map((account) => (
                <span key={account.id} className="inline-flex min-w-0 items-center gap-2">
                  <span className="max-w-44 truncate" title={account.id}>
                    {account.account || account.id}
                  </span>
                  <QuotaStrip quota={quotaOf(account.id)} />
                </span>
              ))}
              {accounts.length > 2 && (
                <span className="text-[11px] tabular-nums">+{accounts.length - 2}</span>
              )}
            </div>
          ) : (
            <span
              className="block truncate font-mono text-[12px] text-muted-foreground"
              title={provider.base_url || undefined}
            >
              {compactEndpoint(provider.base_url)}
            </span>
          )}
        </div>
      </button>

      {/* Tier 3: Footer metadata & quiet actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2.5">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {card.exposed.length} {s.modelsCount} · {card.routed} {s.routedCount}
          </span>
          {card.unrouted > 0 && (
            <span className="font-medium text-warn">
              {card.unrouted} {s.cardUnrouted}
            </span>
          )}
          {provider.privacy_effective && <Badge variant="secondary">{s.privacyBadge}</Badge>}
          {!hasAlert && card.catalog?.status === "error" && (
            <span className="font-medium text-drift">{s.discoveryFailed}</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {worstCircuit && onResetCircuit && (
            <Button size="sm" variant="outline" onClick={onResetCircuit}>
              {s.circuitReset}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onOpen}>
            {s.configure}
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
      </div>
    </article>
  );
}
