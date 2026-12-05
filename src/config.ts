import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import type { CatalogSource } from "./extensions/catalog.js";
import type { PriceTable } from "./usage.js";
import { parsePrices } from "./usage.js";

export type ProviderConfig = {
  id: string;
  label: string;
  baseUrl: string;
  apiKey: string | null;
  models: string[];
};

export type FacebookConfig = {
  pageId: string;
  pageAccessToken: string;
  pageName: string | null;
  graphVersion: string;
  graphBaseUrl: string;
};

export type ImageConfig = {
  /** OpenAI-compatible base URL that serves `images/generations`. */
  baseUrl: string;
  apiKey: string;
  model: string;
  size: string;
  /** Where generated files are written (`IMAGE_DIR`, default `data/images`). */
  outputDir: string;
};

export type VideoConfig = {
  /** Full task endpoint, e.g. https://host/api/v3/contents/generations/tasks. */
  tasksUrl: string;
  apiKey: string;
  model: string;
  resolution: string;
  ratio: string;
  duration: number;
  /** Where downloaded videos are written (`VIDEO_DIR`, default `data/videos`). */
  outputDir: string;
  /** How long one render may take before the tool gives up (`VIDEO_TIMEOUT_MS`). */
  timeoutMs: number;
};

export type TelegramConfig = {
  botToken: string;
  allowedChatIds: string[];
};

export type LineConfig = {
  channelSecret: string;
  channelAccessToken: string;
  /** LINE user/group/room ids allowed to talk to the agent. Empty = nobody. */
  allowedSourceIds: string[];
  /** Office agent that answers LINE; null uses the gateway default. */
  agentId: string | null;
  apiBaseUrl: string;
  webhookPath: string;
};

/** `confirm` queues agent-driven extension changes for operator approval. */
export type ExtensionWriteMode = "confirm" | "allow" | "deny";

export type Config = {
  gatewayToken: string;
  host: string;
  port: number;
  providers: ProviderConfig[];
  defaultModel: string | null;
  facebook: FacebookConfig | null;
  /** Present only when an image API key is configured. */
  images: ImageConfig | null;
  /** Present only when a video API key is configured. */
  videos: VideoConfig | null;
  telegram: TelegramConfig | null;
  line: LineConfig | null;
  dataDir: string;
  /** Shared business notes plus every agent's private notes (`KNOWLEDGE_DIR`). */
  knowledgeDir: string;
  boardDir: string;
  /** Where skills, plugins and mcp.json live (`EXTENSIONS_DIR`). */
  extensionsDir: string;
  /** clawhub registry index: an https URL, file: URL or local path. Null disables installing. */
  clawhubUrl: string | null;
  /** Every catalog the Capability Store lists installable items from. */
  catalogSources: CatalogSource[];
  /** Whether an agent may install/remove/reload extensions, and how. */
  agentExtensionWrites: ExtensionWriteMode;
  /** Allow an extension tool to shadow an existing tool name (off by default). */
  allowToolOverride: boolean;
  maxIterations: number;
  historyLimit: number;
  /** USD per 1M tokens, from `MODEL_PRICES`. Empty when no prices are set. */
  prices: PriceTable;
};

/** Minimal .env reader: real environment variables always win. */
export function loadDotEnv(file = ".env"): void {
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key || process.env[key] !== undefined) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

const DEFAULT_CLAWHUB_URL =
  "https://raw.githubusercontent.com/hongtongai-create/Zel4THmobile/main/clawhub/index.json";
const DEFAULT_SKILLS_CENTER = "https://api.github.com/repos/anthropics/skills/contents/skills";
const DEFAULT_MCP_CENTER = "https://registry.modelcontextprotocol.io/v0/servers?limit=100";

const DEFAULT_MODELS: Record<string, string[]> = {
  openai: ["gpt-4.1-mini", "gpt-4o-mini", "gpt-4o"],
  openrouter: ["openai/gpt-4.1-mini", "anthropic/claude-sonnet-4", "google/gemini-2.5-flash"],
  ollama: ["llama3.1", "qwen2.5:7b"],
  custom: ["default"],
};

function str(env: NodeJS.ProcessEnv, key: string): string | null {
  const value = env[key]?.trim();
  return value ? value : null;
}

function csv(env: NodeJS.ProcessEnv, key: string): string[] | null {
  const value = str(env, key);
  if (!value) return null;
  const items = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return items.length > 0 ? items : null;
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = str(env, key);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** `off` / `none` / `disabled` turn a store source off. */
function disabledValue(value: string): boolean {
  return ["off", "none", "disabled", "-"].includes(value.toLowerCase());
}

/** `CLAWHUB_URL=off` disables the registry; anything else is used as the index location. */
function clawhubUrl(value: string | null): string | null {
  if (!value) return DEFAULT_CLAWHUB_URL;
  if (disabledValue(value)) return null;
  return value;
}

function githubRepoLabel(url: string): string | null {
  const match = /^https?:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)/.exec(url);
  return match ? `${match[1]}/${match[2]}` : null;
}

function urlLabel(url: string, fallback: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.host.replace(/^www\./, "");
    const tail = parsed.pathname.split("/").filter(Boolean).pop();
    return tail && tail.length > 2 && !["contents", "servers"].includes(tail) ? `${host}/${tail}` : host;
  } catch {
    return path.basename(url) || fallback;
  }
}

/**
 * The Capability Store lists every source here in one place. A source that
 * cannot be read is reported on the board but never hides the others.
 * `SKILLS_CENTER_URL` / `MCP_CENTER_URL` / `EXTENSION_INDEX_URLS` override or
 * extend the defaults; `off` disables one.
 */
function buildCatalogSources(env: NodeJS.ProcessEnv, primary: string | null): CatalogSource[] {
  const sources: CatalogSource[] = [];
  if (primary) sources.push({ id: "clawhub", kind: "clawhub", label: "clawhub", url: primary });

  const extra = (str(env, "EXTENSION_INDEX_URLS") ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && !disabledValue(part));
  extra.forEach((url, index) => {
    sources.push({ id: `index-${index + 1}`, kind: "clawhub", label: urlLabel(url, `registry ${index + 1}`), url });
  });

  const skillsRaw = str(env, "SKILLS_CENTER_URL");
  if (!skillsRaw || !disabledValue(skillsRaw)) {
    const url = skillsRaw ?? DEFAULT_SKILLS_CENTER;
    sources.push({ id: "skills", kind: "skills", label: githubRepoLabel(url) ?? urlLabel(url, "skills center"), url });
  }

  const mcpRaw = str(env, "MCP_CENTER_URL");
  if (!mcpRaw || !disabledValue(mcpRaw)) {
    const url = mcpRaw ?? DEFAULT_MCP_CENTER;
    const label = /^https?:\/\/registry\.modelcontextprotocol\.io/.test(url) ? "MCP registry" : urlLabel(url, "MCP registry");
    sources.push({ id: "mcp", kind: "mcp", label, url });
  }

  return sources;
}

function buildProviders(env: NodeJS.ProcessEnv): ProviderConfig[] {
  const providers: ProviderConfig[] = [];

  const openaiKey = str(env, "OPENAI_API_KEY");
  if (openaiKey) {
    providers.push({
      id: "openai",
      label: "OpenAI",
      baseUrl: str(env, "OPENAI_BASE_URL") ?? "https://api.openai.com/v1",
      apiKey: openaiKey,
      models: csv(env, "OPENAI_MODELS") ?? DEFAULT_MODELS.openai!,
    });
  }

  const openrouterKey = str(env, "OPENROUTER_API_KEY");
  if (openrouterKey) {
    providers.push({
      id: "openrouter",
      label: "OpenRouter",
      baseUrl: str(env, "OPENROUTER_BASE_URL") ?? "https://openrouter.ai/api/v1",
      apiKey: openrouterKey,
      models: csv(env, "OPENROUTER_MODELS") ?? DEFAULT_MODELS.openrouter!,
    });
  }

  const ollamaBase = str(env, "OLLAMA_BASE_URL");
  if (str(env, "OLLAMA_ENABLED") === "1" || ollamaBase) {
    providers.push({
      id: "ollama",
      label: "Ollama (local)",
      baseUrl: ollamaBase ?? "http://127.0.0.1:11434/v1",
      apiKey: null,
      models: csv(env, "OLLAMA_MODELS") ?? DEFAULT_MODELS.ollama!,
    });
  }

  const customBase = str(env, "LLM_BASE_URL");
  if (customBase) {
    providers.push({
      id: "custom",
      label: str(env, "LLM_LABEL") ?? "Custom",
      baseUrl: customBase,
      apiKey: str(env, "LLM_API_KEY"),
      models: csv(env, "LLM_MODELS") ?? DEFAULT_MODELS.custom!,
    });
  }

  return providers;
}

function buildFacebook(env: NodeJS.ProcessEnv): FacebookConfig | null {
  const pageId = str(env, "FACEBOOK_PAGE_ID");
  const pageAccessToken = str(env, "FACEBOOK_PAGE_ACCESS_TOKEN");
  if (!pageId || !pageAccessToken) return null;
  return {
    pageId,
    pageAccessToken,
    pageName: str(env, "FACEBOOK_PAGE_NAME"),
    graphVersion: str(env, "FACEBOOK_GRAPH_VERSION") ?? "v21.0",
    graphBaseUrl: str(env, "FACEBOOK_GRAPH_BASE_URL") ?? "https://graph.facebook.com",
  };
}

function buildImages(env: NodeJS.ProcessEnv): ImageConfig | null {
  // Falls back to the OpenAI credentials, so one key can drive chat and images.
  const apiKey = str(env, "IMAGE_API_KEY") ?? str(env, "OPENAI_API_KEY");
  if (!apiKey) return null;
  return {
    baseUrl:
      str(env, "IMAGE_BASE_URL") ?? str(env, "OPENAI_BASE_URL") ?? "https://api.openai.com/v1",
    apiKey,
    model: str(env, "IMAGE_MODEL") ?? "gpt-image-1",
    size: str(env, "IMAGE_SIZE") ?? "1024x1024",
    outputDir: path.resolve(str(env, "IMAGE_DIR") ?? path.join(str(env, "DATA_DIR") ?? "data", "images")),
  };
}

function buildVideos(env: NodeJS.ProcessEnv): VideoConfig | null {
  // Shares the image key and host by default: Ark serves both on /api/v3.
  const apiKey = str(env, "VIDEO_API_KEY") ?? str(env, "IMAGE_API_KEY") ?? str(env, "OPENAI_API_KEY");
  if (!apiKey) return null;

  const explicit = str(env, "VIDEO_TASKS_URL");
  const host = str(env, "VIDEO_BASE_URL") ?? str(env, "IMAGE_BASE_URL") ?? str(env, "OPENAI_BASE_URL");
  const tasksUrl =
    explicit ??
    `${(host ?? "https://api.openai.com/v1").replace(/\/+$/, "").replace(/\/(images|contents)\/.*$/i, "")}/contents/generations/tasks`;

  return {
    tasksUrl,
    apiKey,
    model: str(env, "VIDEO_MODEL") ?? "seedance-1-0-pro-250528",
    resolution: str(env, "VIDEO_RESOLUTION") ?? "720p",
    ratio: str(env, "VIDEO_RATIO") ?? "16:9",
    duration: int(env, "VIDEO_DURATION", 5),
    outputDir: path.resolve(str(env, "VIDEO_DIR") ?? path.join(str(env, "DATA_DIR") ?? "data", "videos")),
    timeoutMs: Math.max(30_000, int(env, "VIDEO_TIMEOUT_MS", 600_000)),
  };
}

function buildTelegram(env: NodeJS.ProcessEnv): TelegramConfig | null {
  const botToken = str(env, "TELEGRAM_BOT_TOKEN");
  if (!botToken) return null;
  return {
    botToken,
    allowedChatIds: csv(env, "TELEGRAM_ALLOWED_CHAT_IDS") ?? [],
  };
}

function buildLine(env: NodeJS.ProcessEnv): LineConfig | null {
  const channelSecret = str(env, "LINE_CHANNEL_SECRET");
  const channelAccessToken = str(env, "LINE_CHANNEL_ACCESS_TOKEN");
  if (!channelSecret || !channelAccessToken) return null;
  const rawPath = str(env, "LINE_WEBHOOK_PATH") ?? "/webhooks/line";
  return {
    channelSecret,
    channelAccessToken,
    allowedSourceIds: csv(env, "LINE_ALLOWED_SOURCE_IDS") ?? [],
    agentId: str(env, "LINE_AGENT_ID"),
    apiBaseUrl: str(env, "LINE_API_BASE_URL") ?? "https://api.line.me",
    webhookPath: rawPath.startsWith("/") ? rawPath : `/${rawPath}`,
  };
}

function extensionWrites(env: NodeJS.ProcessEnv): ExtensionWriteMode {
  const value = (str(env, "EXTENSIONS_AGENT_WRITES") ?? "confirm").toLowerCase();
  if (["allow", "on", "yes", "auto"].includes(value)) return "allow";
  if (["deny", "off", "no", "denied"].includes(value)) return "deny";
  return "confirm";
}

function flag(env: NodeJS.ProcessEnv, key: string): boolean {
  return ["1", "true", "on", "yes"].includes((str(env, key) ?? "").toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const gatewayToken = str(env, "GATEWAY_TOKEN");
  if (!gatewayToken) {
    throw new Error(
      "GATEWAY_TOKEN is not set. The gateway refuses to start without a token (see .env.example).",
    );
  }

  const providers = buildProviders(env);
  const defaultModel = str(env, "DEFAULT_MODEL");
  const registry = clawhubUrl(str(env, "CLAWHUB_URL"));

  return {
    gatewayToken,
    host: str(env, "HOST") ?? "0.0.0.0",
    port: int(env, "PORT", 8787),
    providers,
    defaultModel,
    facebook: buildFacebook(env),
    images: buildImages(env),
    videos: buildVideos(env),
    telegram: buildTelegram(env),
    line: buildLine(env),
    dataDir: path.resolve(str(env, "DATA_DIR") ?? "data"),
    knowledgeDir: path.resolve(
      str(env, "KNOWLEDGE_DIR") ?? path.join(str(env, "DATA_DIR") ?? "data", "knowledge"),
    ),
    boardDir: path.resolve(str(env, "BOARD_DIR") ?? "board"),
    extensionsDir: path.resolve(str(env, "EXTENSIONS_DIR") ?? "extensions"),
    clawhubUrl: registry,
    catalogSources: buildCatalogSources(env, registry),
    agentExtensionWrites: extensionWrites(env),
    allowToolOverride: flag(env, "EXTENSIONS_ALLOW_TOOL_OVERRIDE"),
    maxIterations: Math.max(1, int(env, "MAX_ITERATIONS", 8)),
    historyLimit: Math.max(6, int(env, "HISTORY_LIMIT", 60)),
    prices: parsePrices(str(env, "MODEL_PRICES")),
  };
}
