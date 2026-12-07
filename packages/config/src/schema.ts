import { z } from 'zod';

/**
 * The configuration schema. Every field has a default, so `ConfigSchema.parse({})`
 * is the complete default configuration. Objects are strict: an unknown key is
 * an error, which catches typos in hand-edited files.
 */

export const PERMISSION_MODES = ['read-only', 'ask', 'workspace-auto', 'unrestricted'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const PROVIDER_TYPES = ['anthropic', 'openai-compatible', 'gemini', 'juice'] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

export const MODEL_ROLES = ['design', 'orchestration', 'vision', 'engineering'] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

const PricingSchema = z.strictObject({
  /** USD per million input tokens. */
  inputPerMTok: z.number().nonnegative().optional(),
  outputPerMTok: z.number().nonnegative().optional(),
  cacheReadPerMTok: z.number().nonnegative().optional(),
  cacheWritePerMTok: z.number().nonnegative().optional(),
  /** USD per generated design, for job-priced providers such as Juice-1. */
  perGenerationUsd: z.number().nonnegative().optional(),
});
export type Pricing = z.infer<typeof PricingSchema>;

/**
 * Capabilities the user declares for a model Zest cannot know about (custom
 * endpoints). Built-in adapters declare their own; these override them.
 */
const ModelDeclarationSchema = z.strictObject({
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  toolCalling: z.boolean().optional(),
  imageInput: z.boolean().optional(),
  structuredOutput: z.boolean().optional(),
});
export type ModelDeclaration = z.infer<typeof ModelDeclarationSchema>;

const ProviderSchema = z.strictObject({
  type: z.enum(PROVIDER_TYPES),
  baseUrl: z.url().optional(),
  /** Name of the environment variable holding the key (never the key itself). */
  apiKeyEnv: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be an environment variable name')
    .optional(),
  /** Extra headers. A value of the form `env:NAME` is read from the environment. */
  headers: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
  pricing: z.record(z.string(), PricingSchema).optional(),
  models: z.record(z.string(), ModelDeclarationSchema).optional(),
  /** Anthropic only: server-side refusal fallback to another model. Default true. */
  refusalFallbacks: z.boolean().optional(),
});
export type ProviderConfig = z.infer<typeof ProviderSchema>;

/** "provider/model", "auto" (resolved at runtime) or "none". */
const ModelRefSchema = z
  .string()
  .regex(/^(auto|none|[A-Za-z0-9_.-]+\/.+)$/, 'must be "provider/model", "auto" or "none"');

const ViewportSchema = z.strictObject({
  width: z.number().int().min(200).max(7680),
  height: z.number().int().min(200).max(4320),
  deviceScaleFactor: z.number().min(1).max(4).default(1),
  mobile: z.boolean().default(false),
});
export type Viewport = z.infer<typeof ViewportSchema>;

export const DEFAULT_VIEWPORTS: Record<string, Viewport> = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  tablet: { width: 834, height: 1112, deviceScaleFactor: 1, mobile: true },
  mobile: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
};

const McpServerSchema = z.union([
  z.strictObject({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
    enabled: z.boolean().default(true),
  }),
  z.strictObject({
    url: z.url(),
    headers: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().default(true),
  }),
]);
export type McpServerConfig = z.infer<typeof McpServerSchema>;

/**
 * Providers known out of the box (Zest is provider-neutral). Any
 * other OpenAI-compatible server is one more entry. Nothing here is contacted
 * unless a model role names it.
 */
export const DEFAULT_PROVIDERS: Record<string, ProviderConfig> = {
  anthropic: { type: 'anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  openai: { type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' },
  gemini: { type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_API_KEY' },
  /** A local Ollama server (its OpenAI-compatible API); needs no key. */
  ollama: { type: 'openai-compatible', baseUrl: 'http://localhost:11434/v1' },
  /** Juice-1, a dedicated design generator (design role only). */
  juice: { type: 'juice', baseUrl: 'https://api.tryjuice.ai/v1', apiKeyEnv: 'JUICE_API_KEY' },
};

export const ConfigSchema = z.strictObject({
  providers: z.record(z.string().regex(/^[A-Za-z0-9_.-]+$/), ProviderSchema).default(DEFAULT_PROVIDERS),
  models: z
    .strictObject({
      /** "auto": the orchestration model designs; or any chat model, or a design service such as juice/juice-1. */
      design: ModelRefSchema.default('auto'),
      orchestration: ModelRefSchema.default('auto'),
      vision: ModelRefSchema.default('auto'),
      engineering: ModelRefSchema.default('auto'),
    })
    .default({ design: 'auto', orchestration: 'auto', vision: 'auto', engineering: 'auto' }),
  /** Reasoning effort for models that support it (Anthropic). */
  effort: z.enum(EFFORT_LEVELS).default('high'),
  permissions: z
    .strictObject({
      mode: z.enum(PERMISSION_MODES).default('ask'),
      /** Required in config (not on the command line) before `unrestricted` takes effect. */
      acknowledgeUnrestricted: z.boolean().default(false),
      /** Command prefixes approved without asking in `workspace-auto` mode, e.g. "npm run build". */
      allowCommands: z.array(z.string().min(1)).default([]),
      /** Command patterns that are always refused (substring match, case-insensitive). */
      denyCommands: z.array(z.string().min(1)).default([]),
      /** Hosts the browser may open without asking in `workspace-auto` mode. */
      allowDomains: z.array(z.string().min(1)).default([]),
      /** External MCP tools approved without asking in `workspace-auto` mode, as "server/tool" or "server/*". */
      allowMcpTools: z.array(z.string().min(1)).default([]),
    })
    .default({ mode: 'ask', acknowledgeUnrestricted: false, allowCommands: [], denyCommands: [], allowDomains: [], allowMcpTools: [] }),
  budgets: z
    .strictObject({
      /** Model turns in one agent run. */
      maxIterations: z.number().int().min(1).max(500).default(40),
      maxToolCalls: z.number().int().min(1).max(5000).default(200),
      /** Design generations (one model request or design job each) in one run. */
      maxDesignGenerations: z.number().int().min(0).max(100).default(6),
      /** Render → evaluate → refine rounds after the first generation. */
      maxRefinements: z.number().int().min(0).max(20).default(2),
      maxDurationMs: z.number().int().min(10_000).default(30 * 60_000),
      /** Total input + output tokens in one run. */
      maxTokens: z.number().int().positive().optional(),
      /** Only enforceable for models with configured pricing. */
      maxCostUsd: z.number().positive().optional(),
    })
    .default({ maxIterations: 40, maxToolCalls: 200, maxDesignGenerations: 6, maxRefinements: 2, maxDurationMs: 30 * 60_000 }),
  renderer: z
    .strictObject({
      executablePath: z.string().optional(),
      headless: z.boolean().default(true),
      viewports: z.record(z.string().regex(/^[a-z0-9-]+$/), ViewportSchema).default(DEFAULT_VIEWPORTS),
      navigationTimeoutMs: z.number().int().positive().default(30_000),
    })
    .default({ headless: true, viewports: DEFAULT_VIEWPORTS, navigationTimeoutMs: 30_000 }),
  preview: z
    .strictObject({
      /** Command that starts the project's dev server. Detected from package.json when unset. */
      command: z.string().optional(),
      /** URL to open; detected from the dev server's output when unset. */
      url: z.url().optional(),
      startTimeoutMs: z.number().int().positive().default(90_000),
    })
    .default({ startTimeoutMs: 90_000 }),
  /** Shell for execute_command: "auto", "pwsh", "powershell", "cmd", "posix", or a path. */
  shell: z.string().default('auto'),
  mcp: z
    .strictObject({ servers: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), McpServerSchema).default({}) })
    .default({ servers: {} }),
  ui: z
    .strictObject({
      showReasoning: z.boolean().default(true),
      reducedMotion: z.boolean().default(false),
    })
    .default({ showReasoning: true, reducedMotion: false }),
  logging: z
    .strictObject({ level: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info') })
    .default({ level: 'info' }),
});

export type ZestConfig = z.infer<typeof ConfigSchema>;

export function parseModelRef(ref: string): { provider: string; model: string } | 'auto' | 'none' {
  if (ref === 'auto' || ref === 'none') return ref;
  const slash = ref.indexOf('/');
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

export function defaultConfig(): ZestConfig {
  return ConfigSchema.parse({});
}
