import { useMemo, useState } from "react";
import { useI18n } from "@any-converter/core";
import { Button, Input } from "@any-converter/ui";

import {
  PLUGIN_CATALOG,
  PRESET_ALIASES,
  PROVIDER_PRESETS,
  SUBSCRIPTION_PRESETS,
  type PresetKind,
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
import { VendorProviderModal } from "./VendorProviderModal";
import { accountForTask, useProvidersStrings } from "./strings";

/**
 * On-demand onboarding dialog: sign in to a subscription, install-and-sign-in
 * to a plugin, or configure a vendor/relay API key.
 */
export function AddProviderSheet({
  accounts,
  onChanged,
  onClose,
}: {
  accounts: AccountEntry[];
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const s = useProvidersStrings();
  const { describeError } = useServerRequest();
  const [query, setQuery] = useState("");

  // the one flow/form the sheet has open, if any
  const [subscription, setSubscription] = useState<string>();
  const [pluginEntry, setPluginEntry] = useState<InstalledPlugin | "installing" | undefined>();
  const [pluginSpec, setPluginSpec] = useState("");
  const [presetId, setPresetId] = useState<string>();
  const [error, setError] = useState<string>();

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (parts: (string | undefined)[]) =>
    words.length === 0 || words.every((word) => parts.some((part) => part?.toLowerCase().includes(word)));

  const vendorPresets = useMemo(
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

  const close = () => {
    setSubscription(undefined);
    setPluginEntry(undefined);
    setPresetId(undefined);
    setError(undefined);
  };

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

  const hasChildDialog =
    subscription !== undefined ||
    presetId !== undefined ||
    (pluginEntry !== undefined && pluginEntry !== "installing" && !pluginEntry.error);

  return (
    <Dialog wide title={s.addTitle} onClose={onClose} escape={!hasChildDialog}>
      <div className="grid gap-5" data-testid="add-provider-sheet">
        <Input
          value={query}
          placeholder={s.addSearch}
          onChange={(event) => setQuery(event.target.value)}
          data-testid="add-provider-search"
        />

        {/* subscriptions: sign in, no key */}
        <SheetSection title={s.sectionSubs} hint={s.sectionSubsHint}>
          {SUBSCRIPTION_PRESETS.filter((preset) =>
            matches([preset.label, preset.id, t(preset.noteKey)]),
          ).map((preset) => (
            <button
              key={preset.id}
              type="button"
              title={t(preset.noteKey)}
              className="flex items-center gap-2.5 rounded-lg border bg-card px-3 py-2 text-left text-[13px] transition-colors hover:border-primary/50"
              data-testid={`sub-${preset.id}`}
              onClick={() => {
                setPluginEntry(undefined);
                setPresetId(undefined);
                setSubscription((current) => (current === preset.id ? undefined : preset.id));
              }}
            >
              <ProviderIcon id={preset.id} name={preset.label} size="sm" />
              <span className="flex flex-col items-start gap-0.5">
                <span className="font-medium leading-tight">{preset.label}</span>
                <span className="text-xs text-muted-foreground leading-tight">{preset.id}</span>
              </span>
            </button>
          ))}
        </SheetSection>

        {/* plugins: installed for you when picked */}
        <SheetSection title={s.sectionPlugins} hint={s.sectionPluginsHint}>
          {PLUGIN_CATALOG.filter((entry) => matches([entry.label, entry.spec])).map((entry) => (
            <button
              key={entry.spec}
              type="button"
              className="flex flex-col items-start gap-0.5 rounded-lg border bg-card px-3 py-2 text-left text-[13px] transition-colors hover:border-primary/50"
              data-testid={`plugin-${entry.label}`}
              title={entry.note}
              onClick={() => {
                setSubscription(undefined);
                setPresetId(undefined);
                void installPlugin(entry.spec);
              }}
            >
              <span className="font-medium">{entry.label}</span>
              <span className="text-xs text-muted-foreground">plugin</span>
            </button>
          ))}
          <div className="flex w-full flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1 max-w-sm">
              <Field label={s.sectionPlugins} help="">
                <Input
                  value={pluginSpec}
                  placeholder={s.pluginSpecPlaceholder}
                  onChange={(event) => setPluginSpec(event.target.value)}
                />
              </Field>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={!pluginSpec.trim()}
              onClick={() => void installPlugin(pluginSpec.trim())}
            >
              {s.installPlugin}
            </Button>
          </div>
        </SheetSection>

        {/* vendor keys */}
        {(["vendor", "relay"] as PresetKind[]).map((kind) => {
          const presets = vendorPresets.filter((preset) => preset.kind === kind);
          if (presets.length === 0) return null;
          return (
            <SheetSection
              key={kind}
              title={kind === "vendor" ? s.sectionVendors : s.sectionRelays}
              hint={kind === "vendor" ? s.sectionVendorsHint : s.sectionRelaysHint}
            >
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="flex items-center gap-2.5 rounded-lg border bg-card px-3 py-2 text-left text-[13px] transition-colors hover:border-primary/50"
                  data-testid={`preset-${preset.id}`}
                  onClick={() => {
                    setSubscription(undefined);
                    setPluginEntry(undefined);
                    setPresetId((current) => (current === preset.id ? undefined : preset.id));
                  }}
                >
                  <ProviderIcon
                    id={preset.id}
                    name={preset.label}
                    baseUrl={preset.base_url}
                    size="sm"
                  />
                  <span className="flex flex-col items-start gap-0.5">
                    <span className="font-medium leading-tight">{preset.label}</span>
                    <span className="text-xs text-muted-foreground leading-tight">
                      {preset.kind}
                    </span>
                  </span>
                </button>
              ))}
              <button
                type="button"
                className="flex flex-col items-start gap-0.5 rounded-lg border bg-card px-3 py-2 text-left text-[13px] transition-colors hover:border-primary/50"
                data-testid="preset-custom"
                onClick={() => {
                  setSubscription(undefined);
                  setPluginEntry(undefined);
                  setPresetId((current) => (current === "custom" ? undefined : "custom"));
                }}
              >
                <span className="font-medium">{s.addCustom}</span>
                <span className="text-xs text-muted-foreground">{s.addCustomHint}</span>
              </button>
            </SheetSection>
          );
        })}

        {error && <ErrorBanner message={error} />}

        {/* stacked child flows */}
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

        {pluginEntry !== undefined && (
          <div className="grid gap-3 border-t pt-4" data-testid="plugin-flow">
            {pluginEntry === "installing" ? (
              <p className="text-[13px] text-muted-foreground">{s.installing}</p>
            ) : pluginEntry.error ? (
              <ErrorBanner message={`${s.installFailed}: ${pluginEntry.error}`} />
            ) : (
              <>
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
              </>
            )}
          </div>
        )}

        {presetId && (
          <VendorProviderModal
            key={presetId}
            presetId={presetId}
            onDone={async () => {
              close();
              await onChanged();
              onClose();
            }}
            onClose={close}
          />
        )}
      </div>
    </Dialog>
  );

  /// The shared finish for sign-ins: bind the account to a provider named
  /// after it (creating the provider when absent) and offer default routes.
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
      const existing = current.providers.find(
        (provider) => provider.accounts.includes(account.id),
      );
      if (existing) {
        await onChanged();
        return;
      }
      // A provider named after the subscription, bound to the account.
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

/** One titled group of tiles. */
function SheetSection({
  title,
  hint,
  children,
}: {
  title: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <section className="grid gap-2">
      <div className="flex items-baseline gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        <span className="text-xs text-muted-foreground">{hint}</span>
      </div>
      <div className="flex flex-wrap gap-2">{children}</div>
    </section>
  );
}

