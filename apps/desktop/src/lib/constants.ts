import type { ComponentType, SVGProps } from "react";
import type { TranslationKey } from "@any-converter/core";

import {
  AgentsIcon,
  DashboardIcon,
  LogsIcon,
  PlaygroundIcon,
  ProvidersIcon,
  RoutesIcon,
  UsageIcon,
} from "../components/layout/nav-icons";
import type { AppPath } from "../types";
import type { AuthSchemeOption } from "./management";

export const PROVIDER_FORMATS = [
  { value: "openai_responses", label: "OpenAI Responses" },
  { value: "openai_chat", label: "OpenAI Chat" },
  { value: "claude", label: "Claude" },
  { value: "gemini", label: "Gemini" },
] as const;

/**
 * How a provider key is sent upstream. Most providers follow their API
 * format; this override exists for compatible gateways whose auth header
 * differs from the wire format (e.g. MiniMax's Anthropic route wants
 * `Authorization: Bearer`).
 */
export const AUTH_SCHEME_OPTIONS: ReadonlyArray<{
  value: AuthSchemeOption;
  labelKey: TranslationKey;
}> = [
  { value: "auto", labelKey: "desktop.providers.authScheme.auto" },
  { value: "bearer", labelKey: "desktop.providers.authScheme.bearer" },
  { value: "anthropic", labelKey: "desktop.providers.authScheme.anthropic" },
  { value: "x_api_key", labelKey: "desktop.providers.authScheme.xApiKey" },
  { value: "api_key_header", labelKey: "desktop.providers.authScheme.apiKeyHeader" },
  { value: "google_api_key", labelKey: "desktop.providers.authScheme.googleApiKey" },
  { value: "none", labelKey: "desktop.providers.authScheme.none" },
];

type NavIcon = ComponentType<SVGProps<SVGSVGElement>>;

export interface NavItem {
  path: AppPath;
  label: TranslationKey;
  /** Rendered when the i18n catalog has no entry for `label`. */
  fallback?: string;
  Icon: NavIcon;
}

/**
 * Sidebar sections. The grouping mirrors the product story — overview, who
 * consumes the gateway (connections), what serves it (gateway), what
 * happened (insights) — so future entries (MCP under connections, budgets
 * under insights) land without reshuffling the nav. Settings lives in the
 * sidebar footer, not a group.
 */
export const navGroups: ReadonlyArray<{
  labelKey: TranslationKey;
  /** Rendered when the i18n catalog has no entry for `labelKey`. */
  fallback: string;
  items: readonly NavItem[];
}> = [
  {
    labelKey: "nav.group.overview",
    fallback: "Overview",
    items: [{ path: "/dashboard", label: "nav.dashboard", Icon: DashboardIcon }],
  },
  {
    labelKey: "nav.group.configure",
    fallback: "Configure",
    items: [
      { path: "/providers", label: "nav.providers", Icon: ProvidersIcon },
      { path: "/routes", label: "nav.routes", Icon: RoutesIcon },
      { path: "/agents", label: "nav.agents", Icon: AgentsIcon },
    ],
  },
  {
    labelKey: "nav.group.insights",
    fallback: "Insights",
    items: [
      { path: "/logs", label: "nav.logs", Icon: LogsIcon },
      { path: "/usage", label: "nav.usage", Icon: UsageIcon },
    ],
  },
  {
    labelKey: "nav.group.tools",
    fallback: "Tools",
    items: [{ path: "/playground", label: "nav.playground", Icon: PlaygroundIcon }],
  },
];

/** Where a preset sits in the add sheet; also its credential story. */
export type PresetKind = "vendor" | "relay";

/**
 * Known API-key providers the add sheet offers as tiles. Every base URL
 * must work with the wire's own path (`/v1/chat/completions`,
 * `/v1/messages`, `/v1/responses`) — vendors whose path differs need an
 * `endpoints` override the config API does not carry yet, so they stay out
 * until it does.
 */
export const PROVIDER_PRESETS = [
  { id: "custom", kind: "vendor", label: "Custom", name: "", format: "openai_responses", base_url: "", keys_url: "" },
  { id: "openai", kind: "vendor", label: "OpenAI", name: "openai", format: "openai_responses", base_url: "https://api.openai.com", keys_url: "https://platform.openai.com/api-keys" },
  { id: "anthropic", kind: "vendor", label: "Anthropic", name: "anthropic", format: "claude", base_url: "https://api.anthropic.com", keys_url: "https://console.anthropic.com/settings/keys" },
  { id: "gemini", kind: "vendor", label: "Google Gemini", name: "gemini", format: "gemini", base_url: "https://generativelanguage.googleapis.com", keys_url: "https://aistudio.google.com/apikey" },
  { id: "deepseek", kind: "vendor", label: "DeepSeek", name: "deepseek", format: "openai_chat", base_url: "https://api.deepseek.com", keys_url: "https://platform.deepseek.com/api_keys" },
  { id: "moonshot", kind: "vendor", label: "Moonshot Kimi", name: "moonshot", format: "openai_chat", base_url: "https://api.moonshot.cn", keys_url: "https://platform.moonshot.cn/console/api-keys" },
  { id: "minimax", kind: "vendor", label: "MiniMax", name: "minimax", format: "openai_chat", base_url: "https://api.minimaxi.com", keys_url: "https://platform.minimaxi.com/" },
  { id: "zhipu", kind: "vendor", label: "Zhipu GLM", name: "zhipu", format: "openai_chat", base_url: "https://open.bigmodel.cn/api/paas/v4", keys_url: "https://open.bigmodel.cn/usercenter/apikeys" },
  { id: "dashscope", kind: "vendor", label: "Qwen DashScope", name: "dashscope", format: "openai_chat", base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1", keys_url: "https://dashscope.console.aliyun.com/apiKey" },
  { id: "volcengine", kind: "vendor", label: "Volcengine Ark", name: "volcengine", format: "openai_chat", base_url: "https://ark.cn-beijing.volces.com/api/v3", keys_url: "https://console.volcengine.com/ark" },
  { id: "siliconflow", kind: "vendor", label: "SiliconFlow", name: "siliconflow", format: "openai_chat", base_url: "https://api.siliconflow.cn", keys_url: "https://cloud.siliconflow.cn/account/ak" },
  { id: "stepfun", kind: "vendor", label: "StepFun", name: "stepfun", format: "openai_chat", base_url: "https://api.stepfun.com", keys_url: "https://platform.stepfun.com/interface-key" },
  { id: "xai", kind: "vendor", label: "xAI Grok", name: "xai", format: "openai_chat", base_url: "https://api.x.ai", keys_url: "https://console.x.ai" },
  { id: "mistral", kind: "vendor", label: "Mistral", name: "mistral", format: "openai_chat", base_url: "https://api.mistral.ai", keys_url: "https://console.mistral.ai/api-keys" },
  { id: "groq", kind: "vendor", label: "Groq", name: "groq", format: "openai_chat", base_url: "https://api.groq.com/openai", keys_url: "https://console.groq.com/keys" },
  { id: "together", kind: "vendor", label: "Together AI", name: "together", format: "openai_chat", base_url: "https://api.together.xyz", keys_url: "https://api.together.xyz/settings/api-keys" },
  { id: "fireworks", kind: "vendor", label: "Fireworks AI", name: "fireworks", format: "openai_chat", base_url: "https://api.fireworks.ai/inference", keys_url: "https://fireworks.ai/account/api-keys" },
  { id: "ollama", kind: "vendor", label: "Ollama (Local)", name: "ollama", format: "openai_chat", base_url: "http://127.0.0.1:11434", keys_url: "" },
  { id: "lmstudio", kind: "vendor", label: "LM Studio (Local)", name: "lmstudio", format: "openai_chat", base_url: "http://127.0.0.1:1234", keys_url: "" },
  { id: "openrouter", kind: "relay", label: "OpenRouter", name: "openrouter", format: "openai_chat", base_url: "https://openrouter.ai/api", keys_url: "https://openrouter.ai/keys" },
] as const;

/** Search aliases for the add sheet's filter (localized vendor nicknames). */
export const PRESET_ALIASES: Record<string, string[]> = {
  openai: ["gpt", "chatgpt"],
  anthropic: ["claude"],
  gemini: ["google", "谷歌"],
  deepseek: ["深度求索"],
  moonshot: ["kimi", "月之暗面"],
  minimax: ["稀宇", "海螺"],
  zhipu: ["glm", "智谱", "bigmodel"],
  dashscope: ["qwen", "通义", "千问", "阿里云", "alibaba"],
  volcengine: ["doubao", "豆包", "火山", "方舟", "ark"],
  siliconflow: ["硅基流动", "硅基"],
  stepfun: ["阶跃星辰", "阶跃"],
  xai: ["grok", "马斯克"],
  mistral: ["codestral", "mistralai"],
  groq: ["lpu"],
  together: ["togetherai"],
  fireworks: ["fireworksai"],
  ollama: ["local", "本地"],
  lmstudio: ["local", "本地", "lm-studio"],
  openrouter: ["relay", "中转"],
};

/** One subscribe-by-sign-in provider the add sheet offers. */
export type SubscriptionPreset = {
  /** The `provider` value `POST /v1/accounts/signin` takes. */
  id: string;
  label: string;
  /** Localized note shown under the tile / in the flow. */
  noteKey: TranslationKey;
};

/**
 * Built-in subscription sign-ins ("log in, no key"): the `provider` picker
 * the accounts page had, now tiles in the add dialog.
 */
export const SUBSCRIPTION_PRESETS: SubscriptionPreset[] = [
  { id: "gemini", label: "Gemini", noteKey: "providers.sub.gemini" },
  { id: "antigravity", label: "Antigravity", noteKey: "providers.sub.antigravity" },
  { id: "codex", label: "Codex", noteKey: "providers.sub.codex" },
  { id: "chatgpt-api", label: "ChatGPT", noteKey: "providers.sub.chatgpt-api" },
  { id: "copilot", label: "Copilot", noteKey: "providers.sub.copilot" },
  { id: "claude", label: "Claude", noteKey: "providers.sub.claude" },
];

/** One plugin the add sheet offers to install and sign in to. */
export type PluginCatalogEntry = {
  /** npm spec handed to `POST /v1/accounts/plugins/install`. */
  spec: string;
  label: string;
  /** What signing in through it gives you. */
  note: string;
};

/**
 * The built-in plugin catalog: entries land here as the ecosystem grows,
 * and any npm spec can be typed in directly beside them.
 */
export const PLUGIN_CATALOG: PluginCatalogEntry[] = [];

export const SIDEBAR_COLLAPSED_KEY = "any-converter.desktop.sidebarCollapsed";

/** Set once the user dismisses the dashboard's onboarding checklist. */
export const ONBOARDING_DISMISSED_KEY = "any-converter.desktop.onboardingDismissed";

/** Persisted theme preference; absent value means "system". */
export const THEME_STORAGE_KEY = "any-converter.desktop.theme";
