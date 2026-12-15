import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useI18n } from "@any-converter/core";
import {
  Badge,
  Button,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@any-converter/ui";

import { AUTH_SCHEME_OPTIONS, PROVIDER_FORMATS, SUBSCRIPTION_PRESETS } from "../../lib/constants";
import {
  management,
  useServerRequest,
  type AccountEntry,
  type DiscoveryReport,
  type PluginEntry,
  type QuotaEntry,
  type SignInTask,
} from "../../lib/management";
import type { ProviderCardView } from "../../hooks/useProvidersOverview";
import { Dialog } from "../layout/Dialog";
import { ErrorBanner } from "../layout/ErrorBanner";
import { Field } from "../layout/Field";
import { ModelPicker, type PickerModel } from "./ModelPicker";
import { ProviderIcon } from "./ProviderIcon";
import { SignInFlow } from "./SignInFlow";
import { accountForTask, parseManualModels, useProvidersStrings } from "./strings";

type DetailTab = "overview" | "models" | "accounts";

function formatLabel(value: string): string {
  return PROVIDER_FORMATS.find((item) => item.value === value)?.label ?? value;
}

/**
 * Calm, 3-tab provider inspector with pinned header and pinned footer so
 * overview settings, model selection, and account bindings each have room
 * to breathe instead of fighting inside one long scroll.
 */
export function ProviderDetailDialog({
  card,
  globalPrivacyEnabled = false,
  allAccounts,
  quotaOf,
  plugins,
  onClose,
  onChanged,
}: {
  card: ProviderCardView;
  globalPrivacyEnabled?: boolean;
  allAccounts: AccountEntry[];
  quotaOf: (accountId: string) => QuotaEntry | undefined;
  plugins: PluginEntry[];
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const { t } = useI18n();
  const s = useProvidersStrings();
  const { describeError } = useServerRequest();
  const [tab, setTab] = useState<DetailTab>("overview");
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [models, setModels] = useState<string[]>(card.exposed);
  const [report, setReport] = useState<DiscoveryReport>();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [manual, setManual] = useState("");
  const [scheme, setScheme] = useState(card.provider.auth_scheme);
  const [privacyMode, setPrivacyMode] = useState<"default" | "on" | "off">(() =>
    card.provider.privacy === true ? "on" : card.provider.privacy === false ? "off" : "default",
  );
  const [addingAccount, setAddingAccount] = useState<string | undefined>(undefined);

  const { provider } = card;
  const isPlugin = provider.plugin;

  const loadModels = async (refresh: boolean) => {
    setLoading(true);
    setError(undefined);
    try {
      const next = await management.getProviderModels(provider.name, refresh);
      setReport(next);
      if (next.status === "ok") {
        setModels((current) =>
          current.length > 0 ? current : next.models.map((model) => model.id),
        );
      }
      await onChanged();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setLoading(false);
    }
  };

  const pickerModels = useMemo<PickerModel[]>(() => {
    const seen = new Map<string, PickerModel>();
    for (const model of report?.models ?? []) {
      seen.set(model.id, model);
    }
    for (const model of models) {
      if (!seen.has(model)) {
        seen.set(model, { id: model });
      }
    }
    return [...seen.values()];
  }, [report, models]);

  const save = async () => {
    setError(undefined);
    setSaving(true);
    try {
      const current = await management.getConfig();
      const fresh = current.providers.find((entry) => entry.name === provider.name);
      if (!fresh) {
        throw new Error(`provider ${provider.name} no longer exists`);
      }
      const preserved = Object.entries(fresh.model_map).filter(
        ([model]) => model.includes("*") || model.includes("?"),
      );
      const patch: {
        name: string;
        model_map?: Record<string, string>;
        auth_scheme?: typeof provider.auth_scheme;
        accounts?: string[];
        privacy?: boolean | null;
      } = { name: provider.name };
      if (models.length > 0) {
        patch.model_map = Object.fromEntries([
          ...preserved,
          ...models.map((id) => [id, fresh.model_map[id] ?? id] as const),
        ]);
      }
      if (scheme !== fresh.auth_scheme) {
        patch.auth_scheme = scheme;
      }
      const desiredPrivacy = privacyMode === "on" ? true : privacyMode === "off" ? false : null;
      const currentPrivacy = fresh.privacy ?? null;
      if (desiredPrivacy !== currentPrivacy) {
        patch.privacy = desiredPrivacy;
      }
      await management.patchConfig(current.revision, { upsert_providers: [patch] });
      setNotice(s.savedNotice);
      await onChanged();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setSaving(false);
    }
  };

  const copyBaseUrl = async () => {
    if (!provider.base_url) return;
    try {
      await navigator.clipboard.writeText(provider.base_url);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1500);
    } catch {
      setCopiedUrl(false);
    }
  };

  const tabOptions = [
    { value: "overview" as const, label: s.tabOverview },
    { value: "models" as const, label: s.tabModels, count: models.length },
    {
      value: "accounts" as const,
      label: s.tabAccounts,
      count: card.accounts.length > 0 ? card.accounts.length : undefined,
    },
  ];

  const privacyOptions = [
    {
      value: "default" as const,
      label: globalPrivacyEnabled ? s.privacyInheritOn : s.privacyInheritOff,
    },
    { value: "on" as const, label: s.privacyOn },
    { value: "off" as const, label: s.privacyOff },
  ];

  return (
    <Dialog
      size="lg"
      escape={addingAccount === undefined}
      title={
        <div className="flex flex-wrap items-center gap-2.5">
          <ProviderIcon
            id={card.accounts[0]?.provider}
            name={provider.name}
            baseUrl={provider.base_url}
            size="md"
          />
          <span>{provider.name}</span>
          <Badge variant="secondary">{formatLabel(provider.format)}</Badge>
          {provider.privacy_effective && <Badge variant="secondary">{s.privacyBadge}</Badge>}
        </div>
      }
      onClose={onClose}
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          <span className="min-w-0 truncate text-xs font-medium text-ok">{notice ?? ""}</span>
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="ghost" onClick={onClose}>
              {s.close}
            </Button>
            <Button disabled={saving} onClick={() => void save()}>
              {s.saveChanges}
            </Button>
          </div>
        </div>
      }
    >
      <div className="grid gap-5">
        <SegmentedControl
          options={tabOptions}
          value={tab}
          onChange={setTab}
          ariaLabel={provider.name}
        />

        {error && <ErrorBanner message={error} />}

        {/* Tab 1: Overview */}
        {tab === "overview" && (
          <div className="grid gap-4">
            {card.circuits.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/40 bg-warn-soft/30 px-4 py-3 text-xs">
                <span className="font-medium">
                  {card.circuits
                    .map((c) => {
                      const label =
                        c.state === "open"
                          ? s.circuitOpen
                          : c.state === "cooldown"
                            ? s.circuitCooldown
                            : s.circuitHalfOpen;
                      const target = c.account ? c.account : c.provider;
                      return `${target}: ${label}${c.remaining_secs > 0 ? ` (${c.remaining_secs}s)` : ""}`;
                    })
                    .join(" · ")}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void management
                      .resetResilience(provider.name)
                      .then(() => onChanged())
                      .catch((cause) => setError(describeError(cause)))
                  }
                >
                  {s.circuitReset}
                </Button>
              </div>
            )}

            {/* Connection & Auth */}
            <div className="grid gap-4 rounded-xl border bg-card p-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={s.baseUrl} help="">
                  <div className="flex gap-2">
                    <Input
                      className="min-w-0 flex-1 font-mono text-xs"
                      value={provider.base_url || "—"}
                      readOnly
                    />
                    {provider.base_url && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="shrink-0"
                        onClick={() => void copyBaseUrl()}
                      >
                        {copiedUrl ? s.copied : s.copy}
                      </Button>
                    )}
                  </div>
                </Field>

                <Field label={s.authScheme} help="">
                  <Select value={scheme} onValueChange={(next) => setScheme(next as typeof scheme)}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {AUTH_SCHEME_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {t(option.labelKey)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>

              <div className="flex flex-wrap items-center gap-3 border-t pt-3">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={loading}
                  onClick={() => void loadModels(true)}
                >
                  {loading ? s.probing : s.probeAgain}
                </Button>
                {report?.status === "ok" && (
                  <span className="text-xs font-medium text-ok">
                    {s.discoveryOk} · {report.count} ({report.latency_ms} ms)
                  </span>
                )}
                {report && report.status !== "ok" && report.error && (
                  <span className="text-xs font-medium text-drift">
                    {s.discoveryFailed} — {report.error.message}
                    {report.error.hint ? ` (${report.error.hint})` : ""}
                  </span>
                )}
              </div>
            </div>

            {/* Outbound Privacy */}
            <div className="grid gap-2.5 rounded-xl border bg-card p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] font-medium">{s.privacyFilter}</span>
                <SegmentedControl
                  options={privacyOptions}
                  value={privacyMode}
                  onChange={setPrivacyMode}
                  ariaLabel={s.privacyFilter}
                />
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">{s.privacyFilterHelp}</p>
            </div>

            {/* Routes summary */}
            <div className="grid gap-2.5 rounded-xl border bg-card p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-medium">{s.sectionRoutes}</span>
                <Link
                  className="text-xs font-medium text-primary hover:underline"
                  to="/routes"
                  onClick={onClose}
                >
                  {s.gotoRoutes} →
                </Link>
              </div>
              {card.routePatterns.length === 0 ? (
                <p className="text-xs text-muted-foreground">{s.noRoutes}</p>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  {card.routePatterns.map((pattern) => (
                    <code
                      key={pattern}
                      className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs"
                    >
                      {pattern}
                    </code>
                  ))}
                  <span className="text-xs text-muted-foreground">
                    · {card.routePatterns.length} {s.routePatterns}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Tab 2: Models */}
        {tab === "models" && (
          <div className="grid gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">{s.modelsHint}</p>
              <Button
                size="sm"
                variant="outline"
                disabled={loading}
                onClick={() => void loadModels(true)}
              >
                {loading ? s.probing : s.refreshModels}
              </Button>
            </div>

            <ModelPicker
              models={pickerModels}
              selected={models}
              onChange={setModels}
              labels={{
                search: s.searchModels,
                selectAll: s.selectAll,
                clear: s.clearSelection,
                empty: s.noModelsFound,
                noMatches: s.noMatches,
                selectedCount: s.selectedCount,
              }}
            />

            <Field label={s.manualModels} help={s.manualModelsHelp}>
              <Input
                value={manual}
                placeholder="e.g. deepseek-reasoner, gpt-4.1"
                onChange={(event) => {
                  setManual(event.target.value);
                  const ids = parseManualModels(event.target.value);
                  setModels((current) => [...new Set([...current, ...ids])]);
                }}
              />
            </Field>
          </div>
        )}

        {/* Tab 3: Accounts */}
        {tab === "accounts" && (
          <div className="grid gap-4">
            {card.accounts.length > 0 && (
              <div className="grid gap-2">
                <ul className="divide-y overflow-hidden rounded-xl border bg-card">
                  {card.accounts.map((account, index) => (
                    <li
                      key={account.id}
                      className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm"
                      data-account-row={account.id}
                    >
                      <ProviderIcon id={account.provider} name={account.provider} size="sm" />
                      <span className="min-w-0 flex-1 truncate font-medium" title={account.id}>
                        {account.account || account.id}
                      </span>
                      <QuotaInline quota={quotaOf(account.id)} />
                      {index > 0 && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void moveUp(card, account.id, card.accounts)}
                        >
                          ↑ {s.moveUp}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-muted-foreground hover:text-drift"
                        onClick={() => void removeAccount(account.id)}
                      >
                        {s.removeAccount}
                      </Button>
                    </li>
                  ))}
                </ul>
                <p className="text-xs text-muted-foreground">{s.orderHint}</p>
              </div>
            )}

            {isPlugin ? (
              <div className="rounded-xl border bg-card p-4 text-xs text-muted-foreground">
                {s.pluginManaged} ·{" "}
                {plugins.find((entry) =>
                  entry.providers.some((served) => served.id === accountPrefix(card)),
                )?.spec ?? ""}
              </div>
            ) : !addingAccount ? (
              card.accounts.length > 0 ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="w-fit"
                  onClick={() => setAddingAccount(card.accounts[0]?.id.split(":")[0] ?? "gemini")}
                >
                  + {s.addAccount}
                </Button>
              ) : (
                <div className="rounded-xl border bg-card p-4">
                  <div className="max-w-xs">
                    <Field label={s.addAccount} help={s.accessSwitchNote}>
                      <Select value="" onValueChange={(id) => setAddingAccount(id)}>
                        <SelectTrigger>
                          <SelectValue placeholder={s.sectionSubs} />
                        </SelectTrigger>
                        <SelectContent>
                          {SUBSCRIPTION_PRESETS.map((preset) => (
                            <SelectItem key={preset.id} value={preset.id}>
                              {preset.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                  </div>
                </div>
              )
            ) : null}

            {addingAccount && (
              <SignInFlow
                provider={addingAccount}
                accounts={allAccounts}
                onDone={(task) => void attachSignedIn(task)}
                onClose={() => setAddingAccount(undefined)}
              />
            )}
          </div>
        )}
      </div>
    </Dialog>
  );

  async function moveUp(target: ProviderCardView, accountId: string, siblings: AccountEntry[]) {
    const ids = siblings.map((entry) => entry.id);
    const at = ids.indexOf(accountId);
    if (at <= 0) return;
    const above = ids[at - 1];
    const here = ids[at];
    if (above === undefined || here === undefined) return;
    ids[at - 1] = here;
    ids[at] = above;
    setError(undefined);
    try {
      await management.saveAccountOrder(accountId.split(":")[0] ?? target.provider.name, ids);
      await onChanged();
    } catch (cause) {
      setError(describeError(cause));
    }
  }

  async function removeAccount(accountId: string) {
    setError(undefined);
    try {
      await management.removeAccount(accountId);
      await onChanged();
    } catch (cause) {
      setError(describeError(cause));
    }
  }

  async function attachSignedIn(task: SignInTask) {
    if (task.state !== "done") {
      await onChanged();
      return;
    }
    setError(undefined);
    try {
      const current = await management.getConfig();
      const freshAccounts = await management.accountsOverview();
      const account = accountForTask(task, freshAccounts.accounts);
      if (!account) {
        await onChanged();
        return;
      }
      const accounts = [...new Set([...provider.accounts, account.id])];
      await management.patchConfig(current.revision, {
        upsert_providers: [{ name: provider.name, accounts }],
      });
      setAddingAccount(undefined);
      setNotice(s.savedNotice);
      await onChanged();
    } catch (cause) {
      setError(describeError(cause));
    }
  }
}

function accountPrefix(card: ProviderCardView): string {
  return card.provider.accounts[0]?.split(":")[0] ?? "";
}

function QuotaInline({ quota }: { quota: QuotaEntry | undefined }) {
  const s = useProvidersStrings();
  const windows = quota?.windows ?? [];
  if (windows.length === 0) {
    return <span className="text-xs text-muted-foreground">{s.quotaNone}</span>;
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      {windows.slice(0, 2).map((window) => (
        <span
          key={window.name}
          className="inline-flex h-1.5 w-12 overflow-hidden rounded bg-muted"
          title={`${window.name}: ${Math.round(window.used)}%`}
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
