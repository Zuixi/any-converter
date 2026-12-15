/**
 * Official provider brand logos, matching the lightweight static-asset +
 * theme-mask architecture used by `agent-icons.ts`.
 *
 * Resolution priority:
 * 1. Explicit preset / subscription id (e.g. `"deepseek"`, `"copilot"`)
 * 2. `base_url` host / local port (so custom-named providers like `"my-ds"`
 *    pointing at `api.deepseek.com` or `127.0.0.1:11434` still get their icon)
 * 3. Tokenized provider `name` (splitting on `-`, `_`, spaces, etc. so e.g.
 *    `"dark-relay"` never falsely matches `"ark"`)
 * 4. Unicode-safe 2-character monogram fallback for unknown custom relays.
 */

interface BrandRule {
  /** Base filename (without `.svg`). Names ending in `-color` render as `<img>`. */
  icon: string;
  /** Exact token matches against preset id or tokenized provider name. */
  tokens: readonly string[];
  /** Hostname suffix matches (lowercase, matched at dot boundary) or `host:port`. */
  hosts?: readonly string[];
  /** Localhost port match (e.g. `11434` for Ollama). */
  localPort?: string;
}

const BRAND_RULES: readonly BrandRule[] = [
  // Subscription & flagship vendors
  {
    icon: "codex-color",
    tokens: ["codex"],
  },
  {
    icon: "openai",
    tokens: ["openai", "chatgpt", "chatgpt-api"],
    hosts: ["openai.com"],
  },
  {
    icon: "claude-color",
    tokens: ["claude"],
  },
  {
    icon: "anthropic",
    tokens: ["anthropic"],
    hosts: ["anthropic.com"],
  },
  {
    icon: "antigravity-color",
    tokens: ["antigravity", "agy"],
  },
  {
    icon: "gemini-color",
    tokens: ["gemini", "google", "vertex"],
    hosts: [
      "generativelanguage.googleapis.com",
      "aiplatform.googleapis.com",
      "cloudcode-pa.googleapis.com",
    ],
  },
  {
    icon: "githubcopilot",
    tokens: ["copilot", "githubcopilot", "github-copilot"],
    hosts: ["githubcopilot.com"],
  },
  {
    icon: "deepseek-color",
    tokens: ["deepseek"],
    hosts: ["deepseek.com"],
  },
  {
    icon: "kimi",
    tokens: ["moonshot", "kimi"],
    hosts: ["moonshot.cn", "moonshot.ai"],
  },
  {
    icon: "minimax-color",
    tokens: ["minimax", "minimaxi"],
    hosts: ["minimaxi.com", "minimax.chat", "minimax.io"],
  },
  {
    icon: "zhipu-color",
    tokens: ["zhipu", "glm", "chatglm", "bigmodel"],
    hosts: ["bigmodel.cn", "z.ai"],
  },
  {
    icon: "qwen-color",
    tokens: ["dashscope", "qwen", "bailian", "alibaba", "tongyi"],
    hosts: ["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com", "aliyuncs.com"],
  },
  {
    icon: "volcengine-color",
    tokens: ["volcengine", "doubao", "ark", "bytedance"],
    hosts: ["volces.com", "volcengine.com"],
  },
  {
    icon: "siliconflow-color",
    tokens: ["siliconflow"],
    hosts: ["siliconflow.cn", "siliconflow.com"],
  },
  {
    icon: "stepfun-color",
    tokens: ["stepfun"],
    hosts: ["stepfun.com"],
  },
  {
    icon: "xai",
    tokens: ["xai", "grok"],
    hosts: ["x.ai"],
  },
  {
    icon: "mistral-color",
    tokens: ["mistral", "mistralai", "codestral"],
    hosts: ["mistral.ai"],
  },
  {
    icon: "ollama",
    tokens: ["ollama"],
    hosts: ["ollama.com"],
    localPort: "11434",
  },
  {
    icon: "openrouter",
    tokens: ["openrouter"],
    hosts: ["openrouter.ai"],
  },
  // Common clouds & custom endpoints
  {
    icon: "azure-color",
    tokens: ["azure"],
    hosts: ["openai.azure.com", "services.ai.azure.com", "azure.com"],
  },
  {
    icon: "aws",
    tokens: ["aws", "bedrock"],
    hosts: ["amazonaws.com"],
  },
  {
    icon: "cloudflare-color",
    tokens: ["cloudflare", "workers-ai"],
    hosts: ["cloudflare.com"],
  },
  {
    icon: "cohere-color",
    tokens: ["cohere"],
    hosts: ["cohere.com", "cohere.ai"],
  },
  {
    icon: "nvidia-color",
    tokens: ["nvidia", "nim"],
    hosts: ["nvidia.com"],
  },
  {
    icon: "huggingface-color",
    tokens: ["huggingface", "hf"],
    hosts: ["huggingface.co"],
  },
  {
    icon: "perplexity-color",
    tokens: ["perplexity", "pplx"],
    hosts: ["perplexity.ai"],
  },
  {
    icon: "baidu-color",
    tokens: ["baidu", "qianfan", "wenxin", "ernie"],
    hosts: ["baidubce.com"],
  },
  {
    icon: "tencent-color",
    tokens: ["tencent", "hunyuan"],
    hosts: ["hunyuan.cloud.tencent.com", "tencentcloudapi.com"],
  },
  {
    icon: "meta-color",
    tokens: ["meta", "llama"],
    hosts: ["llama.com"],
  },
];

// Merge agent-icons first, then provider-icons so provider-specific SVGs take precedence.
const AGENT_ICON_URLS = import.meta.glob("../assets/agent-icons/*.svg", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>;

const PROVIDER_ICON_URLS = import.meta.glob("../assets/provider-icons/*.svg", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>;

const ICON_URLS = new Map<string, string>([
  ...Object.entries(AGENT_ICON_URLS).map(([path, url]) => [basename(path), url] as const),
  ...Object.entries(PROVIDER_ICON_URLS).map(([path, url]) => [basename(path), url] as const),
]);

function basename(path: string): string {
  const file = path.slice(path.lastIndexOf("/") + 1);
  return file.endsWith(".svg") ? file.slice(0, -4) : file;
}

function tokenize(value: string): string[] {
  return value
    .trim()
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function matchHost(baseUrl: string): string | undefined {
  const trimmed = baseUrl.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port;
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";

  for (const rule of BRAND_RULES) {
    if (isLoopback && rule.localPort && port === rule.localPort) {
      return rule.icon;
    }
    if (
      rule.hosts?.some(
        (candidate) => host === candidate || host.endsWith(`.${candidate}`),
      )
    ) {
      return rule.icon;
    }
  }
  return undefined;
}

function matchTokens(input: string): string | undefined {
  const raw = input.trim().toLowerCase();
  const lower = raw.startsWith("plugin:") ? raw.slice("plugin:".length) : raw;
  if (!lower) return undefined;
  // Exact full-id match first (handles hyphenated ids like `chatgpt-api`).
  for (const rule of BRAND_RULES) {
    if (rule.tokens.includes(lower)) {
      return rule.icon;
    }
  }
  const words = tokenize(lower);
  if (words.length === 0) return undefined;
  for (const rule of BRAND_RULES) {
    if (rule.tokens.some((token) => words.includes(token))) {
      return rule.icon;
    }
  }
  return undefined;
}

/** Unicode-safe 2-character fallback monogram. */
export function providerMonogram(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "?";
  return Array.from(trimmed).slice(0, 2).join("").toUpperCase();
}

export type ProviderIconSource =
  | { kind: "image"; url: string }
  | { kind: "mask"; url: string }
  | { kind: "monogram"; text: string };

export interface ProviderIconLookup {
  /** Preset or subscription id (e.g. `"deepseek"`, `"copilot"`). */
  id?: string;
  /** Display or configured provider name (e.g. `"my-deepseek"`). */
  name: string;
  /** Configured upstream base URL, if any. */
  baseUrl?: string;
}

/** Resolve a provider to its official vendored SVG or a 2-character monogram. */
export function providerIconSource({
  id,
  name,
  baseUrl,
}: ProviderIconLookup): ProviderIconSource {
  const iconName =
    (id ? matchTokens(id) : undefined) ??
    (baseUrl ? matchHost(baseUrl) : undefined) ??
    matchTokens(name);

  if (iconName) {
    const url = ICON_URLS.get(iconName);
    if (url) {
      return { kind: iconName.endsWith("-color") ? "image" : "mask", url };
    }
  }

  return { kind: "monogram", text: providerMonogram(name || id || "") };
}
