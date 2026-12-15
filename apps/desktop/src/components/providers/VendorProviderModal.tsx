import { useMemo, useState } from "react";
import { useI18n } from "@any-converter/core";

import {
  Button,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@any-converter/ui";

import { AUTH_SCHEME_OPTIONS, PROVIDER_FORMATS, PROVIDER_PRESETS } from "../../lib/constants";
import {
  management,
  useServerRequest,
  type AuthSchemeOption,
  type ConfigFormat,
  type DiscoveryReport,
} from "../../lib/management";
import { Dialog } from "../layout/Dialog";
import { ErrorBanner } from "../layout/ErrorBanner";
import { Field } from "../layout/Field";
import { ModelPicker, type PickerModel } from "./ModelPicker";
import { ProviderIcon } from "./ProviderIcon";
import { useProvidersStrings } from "./strings";

/** Every format's own URL box, seeded empty. */
type UrlDraft = Record<ConfigFormat, string>;

const EMPTY_URLS: UrlDraft = {
  openai_responses: "",
  openai_chat: "",
  claude: "",
  gemini: "",
};

/** Which URL hint fits a format. */
function urlHint(format: ConfigFormat, s: ReturnType<typeof useProvidersStrings>): string {
  switch (format) {
    case "openai_responses":
      return s.urlHintResponses;
    case "openai_chat":
      return s.urlHintChat;
    case "claude":
      return s.urlHintClaude;
    case "gemini":
      return s.urlHintGemini;
  }
}

export interface VendorProviderFormProps {
  presetId: string;
  /** Called after a successful create; the parent refreshes and closes. */
  onDone: () => Promise<void>;
  onCancel: () => void;
  /** Optional callback to mirror live state into an outer dialog header/footer. */
  onStateChange?: (state: {
    name: string;
    baseUrl: string;
    canAdd: boolean;
    creating: boolean;
  }) => void;
  /** When set, wraps the fields in `<form id={formId}>` so an outer pinned footer can submit it. */
  formId?: string;
}

/**
 * Airy, single-column provider onboarding form. Designed to run in-place inside
 * `AddProviderSheet` (no stacked modal-on-modal), or standalone via `VendorProviderModal`.
 */
export function VendorProviderForm({
  presetId,
  onDone,
  onCancel,
  onStateChange,
  formId,
}: VendorProviderFormProps) {
  const { t } = useI18n();
  const s = useProvidersStrings();
  const { describeError } = useServerRequest();
  const preset = PROVIDER_PRESETS.find((entry) => entry.id === presetId) ?? PROVIDER_PRESETS[0];

  const [name, setName] = useState<string>(preset.name);
  const [format, setFormat] = useState<ConfigFormat>(preset.format);
  const [urls, setUrls] = useState<UrlDraft>(() => ({
    ...EMPTY_URLS,
    [preset.format]: preset.base_url,
  }));
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [scheme, setScheme] = useState<AuthSchemeOption>("auto");

  const [report, setReport] = useState<DiscoveryReport>();
  const [selected, setSelected] = useState<string[]>([]);
  const [probing, setProbing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const [createRoutes, setCreateRoutes] = useState(true);

  const baseUrl = urls[format];
  const canAdd =
    name.trim().length > 0 && baseUrl.trim().length > 0 && selected.length > 0 && !creating;

  const notifyState = (next: {
    name?: string;
    baseUrl?: string;
    selectedCount?: number;
    creating?: boolean;
  }) => {
    const nextName = next.name ?? name;
    const nextUrl = next.baseUrl ?? baseUrl;
    const nextCount = next.selectedCount ?? selected.length;
    const nextCreating = next.creating ?? creating;
    onStateChange?.({
      name: nextName,
      baseUrl: nextUrl,
      canAdd: nextName.trim().length > 0 && nextUrl.trim().length > 0 && nextCount > 0 && !nextCreating,
      creating: nextCreating,
    });
  };

  const updateName = (next: string) => {
    setName(next);
    notifyState({ name: next });
  };

  const updateUrl = (next: string) => {
    setUrls((current) => ({ ...current, [format]: next }));
    notifyState({ baseUrl: next });
  };

  const updateSelected = (next: string[]) => {
    setSelected(next);
    notifyState({ selectedCount: next.length });
  };

  /** A typed URL follows a protocol switch when the target protocol has
   * none of its own; the seed stays behind. */
  const switchFormat = (next: ConfigFormat) => {
    if (next === format) return;
    let nextUrl = urls[next];
    setUrls((current) => {
      const seeded = format === preset.format ? preset.base_url : "";
      if (!current[next] && current[format] && current[format] !== seeded) {
        nextUrl = current[format];
        return { ...current, [next]: current[format], [format]: seeded };
      }
      nextUrl = current[next];
      return current;
    });
    setFormat(next);
    setReport(undefined);
    setSelected([]);
    notifyState({ baseUrl: nextUrl, selectedCount: 0 });
  };

  const discover = async () => {
    setProbing(true);
    setError(undefined);
    try {
      const next = await management.discoverProvider({
        format,
        base_url: baseUrl.trim(),
        api_key: apiKey.trim(),
      });
      setReport(next);
      if (next.status === "ok") {
        const ids = next.models.map((model) => model.id);
        updateSelected(ids);
      }
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setProbing(false);
    }
  };

  const create = async () => {
    if (!canAdd) return;
    setCreating(true);
    notifyState({ creating: true });
    setError(undefined);
    try {
      const current = await management.getConfig();
      const modelMap = Object.fromEntries(selected.map((id) => [id, id]));
      const routes =
        createRoutes && current.model_routes.length === 0
          ? selected.map((pattern) => ({
              pattern,
              providers: [name.trim()],
              upstream_model: null,
              strategy: "priority" as const,
            }))
          : [];
      const provider: {
        name: string;
        format: ConfigFormat;
        base_url: string;
        model_map: Record<string, string>;
        auth_scheme?: AuthSchemeOption;
      } = {
        name: name.trim(),
        format,
        base_url: baseUrl.trim(),
        model_map: modelMap,
      };
      if (scheme !== "auto") {
        provider.auth_scheme = scheme;
      }
      const next = await management.patchConfig(current.revision, {
        upsert_providers: [provider],
        upsert_model_routes: routes,
      });
      if (apiKey.trim()) {
        await management.putProviderSecret(next.revision, name.trim(), apiKey.trim());
      }
      await onDone();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setCreating(false);
      notifyState({ creating: false });
    }
  };

  const enterAdds = (event: React.KeyboardEvent) => {
    if (event.key === "Enter" && canAdd) {
      event.preventDefault();
      void create();
    }
  };

  const pickerModels = useMemo<PickerModel[]>(() => {
    const seen = new Map<string, PickerModel>();
    for (const model of report?.models ?? []) {
      seen.set(model.id, model);
    }
    for (const model of selected) {
      if (!seen.has(model)) {
        seen.set(model, { id: model });
      }
    }
    return [...seen.values()];
  }, [report, selected]);

  const formatOptions = useMemo(
    () => PROVIDER_FORMATS.map((option) => ({ value: option.value, label: option.label })),
    [],
  );

  return (
    <form
      id={formId}
      className="grid gap-5"
      data-testid="vendor-modal"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      {/* 1. Identity & credentials */}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={s.name} help={s.nameHelp}>
          <Input
            value={name}
            placeholder={s.namePlaceholder}
            onChange={(event) => updateName(event.target.value)}
            onKeyDown={enterAdds}
            data-testid="vendor-name"
          />
        </Field>

        <Field label={s.apiKey} help={s.apiKeyHelp}>
          <div className="flex gap-2">
            <Input
              className="min-w-0 flex-1"
              type={showKey ? "text" : "password"}
              value={apiKey}
              placeholder="sk-…"
              onChange={(event) => setApiKey(event.target.value)}
              onKeyDown={enterAdds}
              data-testid="vendor-api-key"
            />
            <Button
              type="button"
              variant="outline"
              className="shrink-0"
              onClick={() => setShowKey((shown) => !shown)}
            >
              {showKey ? s.hideKey : s.showKey}
            </Button>
          </div>
        </Field>
      </div>

      {/* 2. Protocol & endpoint */}
      <div className="grid gap-4 rounded-xl border bg-muted/20 p-4">
        <Field label={s.format} help={s.formatHelp}>
          <div data-testid="vendor-format">
            <SegmentedControl
              options={formatOptions}
              value={format}
              onChange={switchFormat}
              ariaLabel={s.format}
            />
          </div>
        </Field>

        <Field label={s.baseUrl} help={urlHint(format, s)}>
          <div className="flex gap-2">
            <Input
              className="min-w-0 flex-1 bg-background font-mono text-xs"
              value={baseUrl}
              placeholder={preset.base_url || "https://"}
              onChange={(event) => updateUrl(event.target.value)}
              onKeyDown={enterAdds}
              data-testid="vendor-base-url"
            />
            <Button
              type="button"
              variant="outline"
              className="shrink-0"
              disabled={probing || !baseUrl.trim()}
              onClick={() => void discover()}
              data-testid="vendor-probe"
            >
              {probing ? s.probing : s.probe}
            </Button>
          </div>
        </Field>

        {report?.status === "ok" && (
          <p className="text-xs font-medium text-ok">
            {s.discoveryOk} · {report.count} ({report.latency_ms} ms)
          </p>
        )}
        {report && report.status !== "ok" && report.error && (
          <p className="text-xs font-medium text-drift">
            {s.discoveryFailed} — {report.error.message}
            {report.error.hint ? ` (${report.error.hint})` : ""}
          </p>
        )}
        {selected.length === 0 && !probing && !report && (
          <p className="text-xs text-muted-foreground">{s.probeFirstHint}</p>
        )}
      </div>

      {/* 3. Discovered models */}
      {(report?.status === "ok" || pickerModels.length > 0) && (
        <div className="grid gap-2.5 rounded-xl border bg-card p-4">
          <ModelPicker
            models={pickerModels}
            selected={selected}
            onChange={updateSelected}
            labels={{
              search: s.searchModels,
              selectAll: s.selectAll,
              clear: s.clearSelection,
              empty: s.noModelsFound,
              noMatches: s.noMatches,
              selectedCount: s.selectedCount,
            }}
          />
        </div>
      )}

      {/* 4. Route toggle + advanced auth scheme */}
      <div className="grid gap-3">
        <label className="flex cursor-pointer items-center gap-2.5 text-[13px]">
          <input
            type="checkbox"
            className="h-4 w-4 accent-primary"
            checked={createRoutes}
            onChange={(event) => setCreateRoutes(event.target.checked)}
          />
          <span>{s.createRoutes}</span>
        </label>

        <details className="rounded-xl border px-4 py-2.5">
          <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground">
            {s.advanced}
          </summary>
          <div className="grid gap-3 pt-3">
            <Field label={s.authScheme} help={s.authSchemeHelp}>
              <Select value={scheme} onValueChange={(next) => setScheme(next as AuthSchemeOption)}>
                <SelectTrigger className="max-w-sm">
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
        </details>
      </div>

      {error && <ErrorBanner message={error} />}

      {!formId && (
        <div className="flex justify-end gap-2 border-t pt-4">
          <Button type="button" variant="ghost" onClick={onCancel}>
            {s.cancel}
          </Button>
          <Button
            type="submit"
            disabled={!canAdd}
            data-testid="vendor-add"
          >
            {creating ? s.adding : s.addProvider}
          </Button>
        </div>
      )}
    </form>
  );
}

/** Standalone modal wrapper kept for any caller opening a vendor form directly. */
export function VendorProviderModal({
  presetId,
  onDone,
  onClose,
}: {
  presetId: string;
  onDone: () => Promise<void>;
  onClose: () => void;
}) {
  const s = useProvidersStrings();
  const preset = PROVIDER_PRESETS.find((entry) => entry.id === presetId) ?? PROVIDER_PRESETS[0];
  const isCustom = preset.id === "custom";
  const [formState, setFormState] = useState<{
    name: string;
    baseUrl: string;
    canAdd: boolean;
    creating: boolean;
  }>({
    name: preset.name,
    baseUrl: preset.base_url,
    canAdd: false,
    creating: false,
  });
  const formId = "vendor-provider-standalone-form";

  return (
    <Dialog
      size="lg"
      stacked
      title={
        <span className="flex flex-wrap items-center gap-2.5">
          <ProviderIcon
            id={isCustom ? undefined : preset.id}
            name={isCustom ? formState.name || s.addCustom : preset.label}
            baseUrl={formState.baseUrl}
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
        </span>
      }
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onClose}>
            {s.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={!formState.canAdd}
            data-testid="vendor-add"
          >
            {formState.creating ? s.adding : s.addProvider}
          </Button>
        </>
      }
    >
      <VendorProviderForm
        presetId={presetId}
        formId={formId}
        onDone={onDone}
        onCancel={onClose}
        onStateChange={setFormState}
      />
    </Dialog>
  );
}
