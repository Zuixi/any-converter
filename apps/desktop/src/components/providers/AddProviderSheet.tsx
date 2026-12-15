import { useMemo, useState } from "react";
import { useI18n } from "@any-converter/core";
import { Button, Input, SegmentedControl } from "@any-converter/ui";

import {
  PLUGIN_CATALOG,
  PRESET_ALIASES,
  PROVIDER_PRESETS,
  SUBSCRIPTION_PRESETS,
} from "../../lib/constants";
import {
  management,
  useServerRequest,
  type AccountEntry,
  type InstalledPlugin,
  type SignInTask,
} from "../../lib/management";
import { Dialog } from "../layout/Dialog";
import { ErrorBanner } from "../layout/ErrorBanner";
import { Field } from "../layout/Field";
import { ProviderIcon } from "./ProviderIcon";
import { SignInFlow } from "./SignInFlow";
import { VendorProviderForm } from "./VendorProviderModal";
import { accountForTask, useProvidersStrings } from "./strings";

type SheetTab = "api_keys" | "subscriptions" | "custom";

/** Curated visual grouping for the API Keys tab so 19 presets scan effortlessly. */
const POPULAR_IDS = new Set([
  "openai",
  "anthropic",
  "gemini",
  "deepseek",
  "xai",
  "mistral",
  "groq",
  "together",
  "fireworks",
]);
const DOMESTIC_IDS = new Set([
  "moonshot",
  "minimax",
  "zhipu",
  "dashscope",
  "volcengine",
  "siliconflow",
  "stepfun",
]);

function hostLabel(baseUrl: string): string {
  if (!baseUrl) return "";
  try {
    const parsed = new URL(baseUrl);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return baseUrl;
  }
}

/**
 * Spacious 2-step onboarding dialog:
 * - Step 1: pick via calm segmented tabs (`API Keys` / `Subscriptions` / `Custom & Plugins`)
 *   or search across all categories at once.
 * - Step 2: configure an API-key preset in-place inside the SAME dialog with `← Back`
 *   (no stacked modal-on-modal).
 */
export function AddProviderSheet({
  accounts,
  initialPresetId,
  initialSubscription,
  onChanged,
  onClose,
}: {
  accounts: AccountEntry[];
  /** Jump straight into configuring a specific API-key preset (e.g. from empty state). */
  initialPresetId?: string;
  /** Jump straight into a subscription sign-in (e.g. from empty state). */
  initialSubscription?: string;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const s = useProvidersStrings();
  const { describeError } = useServerRequest();

  const [tab, setTab] = useState<SheetTab>("api_keys");
  const [query, setQuery] = useState("");
  const [presetId, setPresetId] = useState<string | undefined>(initialPresetId);
  const [presetState, setPresetState] = useState<{
    name: string;
    baseUrl: string;
    canAdd: boolean;
    creating: boolean;
  } | null>(null);
  const [subscription, setSubscription] = useState<string | undefined>(initialSubscription);
  const [pluginEntry, setPluginEntry] = useState<InstalledPlugin | "installing" | undefined>();
  const [pluginSpec, setPluginSpec] = useState("");
  const [error, setError] = useState<string>();

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searching = words.length > 0;
  const matches = (parts: (string | undefined)[]) =>
    words.length === 0 ||
    words.every((word) => parts.some((part) => part?.toLowerCase().includes(word)));

  const matchedVendors = useMemo(
    () =>
      PROVIDER_PRESETS.filter(
        (preset) =>
          preset.id !== "custom" &&
          matches([
            preset.label,
            preset.name,
            preset.base_url,
            ...(PRESET_ALIASES[preset.id] ?? []),
          ]),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [query],
  );

  const matchedSubs = useMemo(
    () =>
      SUBSCRIPTION_PRESETS.filter((preset) =>
        matches([preset.label, preset.id, t(preset.noteKey)]),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [query, t],
  );

  const vendorGroups = useMemo(() => {
    const popular = matchedVendors.filter((p) => POPULAR_IDS.has(p.id));
    const domestic = matchedVendors.filter((p) => DOMESTIC_IDS.has(p.id));
    const localRelay = matchedVendors.filter(
      (p) => !POPULAR_IDS.has(p.id) && !DOMESTIC_IDS.has(p.id),
    );
    return [
      { key: "popular", title: s.groupPopular, items: popular },
      { key: "domestic", title: s.groupDomestic, items: domestic },
      { key: "localRelay", title: s.groupLocalRelay, items: localRelay },
    ].filter((group) => group.items.length > 0);
  }, [matchedVendors, s.groupPopular, s.groupDomestic, s.groupLocalRelay]);

  const installPlugin = async (spec: string) => {
    setPluginEntry("installing");
    setError(undefined);
    try {
      const installed = await management.installPlugin(spec);
      setPluginEntry(installed);
      if (installed.error) {
        setError(installed.error);
      }
      await onChanged();
    } catch (cause) {
      setPluginEntry(undefined);
      setError(`${s.installFailed}: ${describeError(cause)}`);
    }
  };

  const openPreset = (id: string) => {
    const found = PROVIDER_PRESETS.find((entry) => entry.id === id) ?? PROVIDER_PRESETS[0];
    setSubscription(undefined);
    setPluginEntry(undefined);
    setError(undefined);
    setPresetState({ name: found.name, baseUrl: found.base_url, canAdd: false, creating: false });
    setPresetId(id);
  };

  const backToPicker = () => {
    setPresetId(undefined);
    setPresetState(null);
    setError(undefined);
  };

  // Step 2: In-place vendor / custom configuration with pinned footer (no modal stacking!).
  if (presetId) {
    const preset = PROVIDER_PRESETS.find((entry) => entry.id === presetId) ?? PROVIDER_PRESETS[0];
    const isCustom = preset.id === "custom";
    const iconName = isCustom ? presetState?.name || s.addCustom : preset.label;
    const iconUrl = presetState?.baseUrl ?? preset.base_url;
    const formId = "add-provider-vendor-form";

    return (
      <Dialog
        size="lg"
        title={
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={backToPicker}
              className="inline-flex h-7 items-center gap-1 rounded-lg border bg-card px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              ← {s.back}
            </button>
            <ProviderIcon
              id={isCustom ? undefined : preset.id}
              name={iconName}
              baseUrl={iconUrl}
              size="sm"
            />
            <span>{isCustom ? s.addCustom : preset.label}</span>
            {!isCustom && preset.keys_url && (
              <a
                className="text-xs font-normal text-muted-foreground underline hover:text-foreground"
                href={preset.keys_url}
                target="_blank"
                rel="noreferrer"
              >
                {s.getAKey} ↗
              </a>
            )}
          </div>
        }
        onClose={onClose}
        footer={
          <>
            <Button type="button" variant="ghost" onClick={backToPicker}>
              {s.cancel}
            </Button>
            <Button
              type="submit"
              form={formId}
              disabled={!presetState?.canAdd}
              data-testid="vendor-add"
            >
              {presetState?.creating ? s.adding : s.addProvider}
            </Button>
          </>
        }
      >
        <VendorProviderForm
          key={presetId}
          presetId={presetId}
          formId={formId}
          onStateChange={setPresetState}
          onCancel={backToPicker}
          onDone={async () => {
            await onChanged();
            onClose();
          }}
        />
      </Dialog>
    );
  }

  const hasSignInModal =
    subscription !== undefined ||
    (pluginEntry !== undefined && pluginEntry !== "installing" && !pluginEntry.error);

  const tabOptions = [
    { value: "api_keys" as const, label: s.tabApiKeys, count: PROVIDER_PRESETS.length - 1 },
    { value: "subscriptions" as const, label: s.tabSubscriptions, count: SUBSCRIPTION_PRESETS.length },
    { value: "custom" as const, label: s.tabCustom },
  ];

  return (
    <Dialog
      size="xl"
      title={s.addTitle}
      subtitle={s.subtitle}
      onClose={onClose}
      escape={!hasSignInModal}
    >
      <div className="grid gap-5" data-testid="add-provider-sheet">
        {/* Search + category switcher */}
        <div className="flex flex-wrap items-center gap-3">
          <Input
            className="min-w-[220px] flex-1"
            value={query}
            placeholder={s.addSearch}
            onChange={(event) => setQuery(event.target.value)}
            data-testid="add-provider-search"
          />
          {!searching && (
            <SegmentedControl
              options={tabOptions}
              value={tab}
              onChange={setTab}
              ariaLabel={s.addTitle}
            />
          )}
        </div>

        {/* Unified search results when typing */}
        {searching ? (
          <div className="grid gap-5">
            {matchedSubs.length > 0 && (
              <PickerGroup title={s.sectionSubs}>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {matchedSubs.map((preset) => (
                    <SubscriptionTile
                      key={preset.id}
                      id={preset.id}
                      label={preset.label}
                      note={t(preset.noteKey)}
                      onClick={() => {
                        setPluginEntry(undefined);
                        setSubscription(preset.id);
                      }}
                    />
                  ))}
                </div>
              </PickerGroup>
            )}

            {matchedVendors.length > 0 && (
              <PickerGroup title={s.sectionVendors}>
                <div className="grid gap-2.5 sm:grid-cols-2 md:grid-cols-3">
                  {matchedVendors.map((preset) => (
                    <VendorTile
                      key={preset.id}
                      id={preset.id}
                      label={preset.label}
                      baseUrl={preset.base_url}
                      onClick={() => openPreset(preset.id)}
                    />
                  ))}
                </div>
              </PickerGroup>
            )}

            {matchedSubs.length === 0 && matchedVendors.length === 0 && (
              <div className="grid justify-items-center gap-3 rounded-xl border border-dashed bg-muted/20 px-4 py-8 text-center">
                <p className="text-xs text-muted-foreground">{s.noMatches}</p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => openPreset("custom")}
                  data-testid="preset-custom"
                >
                  {s.addCustom}
                </Button>
              </div>
            )}
          </div>
        ) : tab === "api_keys" ? (
          <div className="grid gap-5">
            {vendorGroups.map((group) => (
              <PickerGroup key={group.key} title={group.title}>
                <div className="grid gap-2.5 sm:grid-cols-2 md:grid-cols-3">
                  {group.items.map((preset) => (
                    <VendorTile
                      key={preset.id}
                      id={preset.id}
                      label={preset.label}
                      baseUrl={preset.base_url}
                      onClick={() => openPreset(preset.id)}
                    />
                  ))}
                </div>
              </PickerGroup>
            ))}
          </div>
        ) : tab === "subscriptions" ? (
          <div className="grid gap-3">
            <p className="text-xs text-muted-foreground">{s.sectionSubsHint}</p>
            <div className="grid gap-2.5 sm:grid-cols-2">
              {SUBSCRIPTION_PRESETS.map((preset) => (
                <SubscriptionTile
                  key={preset.id}
                  id={preset.id}
                  label={preset.label}
                  note={t(preset.noteKey)}
                  onClick={() => {
                    setPluginEntry(undefined);
                    setSubscription(preset.id);
                  }}
                />
              ))}
            </div>
          </div>
        ) : (
          <div className="grid gap-4">
            {/* Custom compatible endpoint */}
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-card p-5">
              <div className="min-w-0 flex-1 space-y-1">
                <h3 className="text-sm font-semibold">{s.customCardTitle}</h3>
                <p className="text-xs text-muted-foreground">{s.customCardDesc}</p>
              </div>
              <Button onClick={() => openPreset("custom")} data-testid="preset-custom">
                {s.addCustom} →
              </Button>
            </div>

            {/* Plugins */}
            <div className="grid gap-4 rounded-xl border bg-card p-5">
              <div className="space-y-1">
                <h3 className="text-sm font-semibold">{s.pluginCardTitle}</h3>
                <p className="text-xs text-muted-foreground">{s.pluginCardDesc}</p>
              </div>
              {PLUGIN_CATALOG.length > 0 && (
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {PLUGIN_CATALOG.map((entry) => (
                    <button
                      key={entry.spec}
                      type="button"
                      className="flex flex-col items-start gap-0.5 rounded-xl border bg-background px-3.5 py-2.5 text-left text-[13px] transition-colors hover:border-primary/50"
                      data-testid={`plugin-${entry.label}`}
                      title={entry.note}
                      onClick={() => {
                        setSubscription(undefined);
                        void installPlugin(entry.spec);
                      }}
                    >
                      <span className="font-medium">{entry.label}</span>
                      <span className="text-xs text-muted-foreground">{entry.spec}</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[220px] flex-1">
                  <Field label={s.sectionPlugins} help="">
                    <Input
                      value={pluginSpec}
                      placeholder={s.pluginSpecPlaceholder}
                      onChange={(event) => setPluginSpec(event.target.value)}
                    />
                  </Field>
                </div>
                <Button
                  variant="outline"
                  disabled={!pluginSpec.trim() || pluginEntry === "installing"}
                  onClick={() => void installPlugin(pluginSpec.trim())}
                >
                  {pluginEntry === "installing" ? s.installing : s.installPlugin}
                </Button>
              </div>
            </div>
          </div>
        )}

        {error && <ErrorBanner message={error} />}

        {/* OAuth sign-in flow */}
        {subscription && (
          <SignInFlow
            key={subscription}
            provider={subscription}
            autoStart
            accounts={accounts}
            onDone={(task) => void finishSubscription(task)}
            onClose={() => setSubscription(undefined)}
          />
        )}

        {pluginEntry !== undefined && pluginEntry !== "installing" && !pluginEntry.error && (
          <div className="grid gap-3 border-t pt-4" data-testid="plugin-flow">
            <p className="text-[13px] text-muted-foreground">
              {pluginEntry.spec} · {pluginEntry.providers.map((served) => served.id).join(", ")}
            </p>
            {pluginEntry.providers.map((served) => (
              <SignInFlow
                key={served.id}
                provider={`plugin:${served.id}`}
                spec={pluginEntry.spec}
                autoStart
                accounts={accounts}
                onDone={(task) => void finishSubscription(task)}
                onClose={() => setPluginEntry(undefined)}
              />
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );

  /** Shared finish for sign-ins: bind account to provider and offer default routes. */
  async function finishSubscription(task: SignInTask) {
    if (task.state !== "done") {
      await onChanged();
      return;
    }
    setError(undefined);
    try {
      const [current, overview] = await Promise.all([
        management.getConfig(),
        management.accountsOverview(),
      ]);
      const account = accountForTask(task, overview.accounts);
      if (!account) {
        await onChanged();
        return;
      }
      const existing = current.providers.find((provider) =>
        provider.accounts.includes(account.id),
      );
      if (existing) {
        await onChanged();
        return;
      }
      const name = task.provider.startsWith("plugin:")
        ? task.provider.slice("plugin:".length)
        : task.provider;
      const routes =
        current.model_routes.length === 0
          ? [{ pattern: "*", providers: [name], upstream_model: null, strategy: "priority" as const }]
          : [];
      await management.patchConfig(current.revision, {
        upsert_providers: [{ name, accounts: [account.id] }],
        upsert_model_routes: routes,
      });
      await onChanged();
    } catch (cause) {
      setError(describeError(cause));
    }
  }
}

function PickerGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-2.5">
      <h3 className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

function VendorTile({
  id,
  label,
  baseUrl,
  onClick,
}: {
  id: string;
  label: string;
  baseUrl: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="group flex items-center gap-3 rounded-xl border bg-card px-3.5 py-2.5 text-left transition-all hover:border-primary/50 hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid={`preset-${id}`}
      onClick={onClick}
    >
      <ProviderIcon id={id} name={label} baseUrl={baseUrl} size="md" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium leading-tight">{label}</span>
        <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">
          {hostLabel(baseUrl)}
        </span>
      </span>
    </button>
  );
}

function SubscriptionTile({
  id,
  label,
  note,
  onClick,
}: {
  id: string;
  label: string;
  note: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="group flex items-start gap-3 rounded-xl border bg-card p-3.5 text-left transition-all hover:border-primary/50 hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid={`sub-${id}`}
      onClick={onClick}
    >
      <ProviderIcon id={id} name={label} size="lg" />
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="block text-[13px] font-semibold leading-tight">{label}</span>
        <span className="block text-xs leading-relaxed text-muted-foreground">{note}</span>
      </span>
    </button>
  );
}
