import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { parseModelRef, resolveCredential, resolveHeaders, type Pricing, type ProviderConfig, type ZestConfig } from '@zest/config';
import { getEnv, redactor, toZestError, type PlatformContext } from '@zest/core';
import {
  ChatDesignGenerator,
  JUICE_MODELS,
  checkRoleCapabilities,
  createChatModel,
  createDesignGenerator,
  providerKind,
  type ChatModel,
  type DesignGenerator,
  type ProviderSettings,
} from '@zest/providers';
import type { BaseContext } from './context.js';
import { USER_AGENT } from './version.js';

export const ROLES = ['design', 'orchestration', 'vision', 'engineering'] as const;
export type RoleName = (typeof ROLES)[number];

/** The orchestration default when an Anthropic credential is available. */
export const DEFAULT_ORCHESTRATION = 'anthropic/claude-opus-5-5';

export interface RoleStatus {
  role: RoleName;
  /** As configured: "provider/model", "auto" or "none". */
  configured: string;
  /** The model that fills the role, as "provider/model", or null. */
  resolved: string | null;
  /** Where the credential comes from (never the value): "env:OPENAI_API_KEY", "keyring", "ant profile", … */
  credential: string | null;
  /** Why the role is empty, when it is and should not be. */
  problem: string | null;
  hint: string | null;
}

export interface ResolvedRoles {
  design?: DesignGenerator;
  orchestration?: ChatModel;
  vision?: ChatModel;
  engineering?: ChatModel;
  status: RoleStatus[];
  pricing: { chat?: Pricing; design?: Pricing };
}

/**
 * Where `ant auth login` keeps its profiles: $ANTHROPIC_CONFIG_DIR, else
 * ~/.config/anthropic (Linux, macOS) or %APPDATA%\Anthropic (Windows).
 */
export function anthropicConfigDirs(ctx: PlatformContext): string[] {
  const explicit = getEnv(ctx, 'ANTHROPIC_CONFIG_DIR');
  if (explicit) return [explicit];
  if (ctx.platform === 'win32') {
    const appData = getEnv(ctx, 'APPDATA') ?? path.win32.join(ctx.homedir, 'AppData', 'Roaming');
    return [path.win32.join(appData, 'Anthropic')];
  }
  const dirs = [path.posix.join(ctx.homedir, '.config', 'anthropic')];
  const xdg = getEnv(ctx, 'XDG_CONFIG_HOME');
  if (xdg) dirs.unshift(path.posix.join(xdg, 'anthropic'));
  return [...new Set(dirs)];
}

/**
 * Whether an `ant auth login` profile exists. Only the file names are looked
 * at; the credentials file is never opened. The Anthropic SDK reads it itself.
 */
export async function hasAnthropicProfile(ctx: PlatformContext): Promise<boolean> {
  const wanted = getEnv(ctx, 'ANTHROPIC_PROFILE');
  for (const dir of anthropicConfigDirs(ctx)) {
    let names: string[];
    try {
      names = await readdir(path.join(dir, 'credentials'));
    } catch {
      continue;
    }
    if (wanted ? names.includes(`${wanted}.json`) : names.some((n) => n.endsWith('.json'))) return true;
  }
  return false;
}

type Resolution = { settings: ProviderSettings; credential: string } | { problem: string; hint: string };

/** Resolves one provider: configuration, credential, headers. Network-free. */
export async function providerSettings(base: BaseContext, id: string, fetchImpl?: typeof fetch): Promise<Resolution> {
  const provider: ProviderConfig | undefined = base.config.providers[id];
  if (!provider) {
    return { problem: `The provider "${id}" is not configured.`, hint: `Add it under "providers" in the configuration (zest config --explain shows the current ones).` };
  }
  let credential: string | undefined;
  let apiKey: string | undefined;
  try {
    const found = await resolveCredential(id, provider, base.ctx, base.credentials);
    if (found) {
      credential = found.source;
      apiKey = found.value;
    }
  } catch (error) {
    return { problem: `Could not read the credential for "${id}": ${toZestError(error).message}`, hint: `Set ${provider.apiKeyEnv ?? 'its environment variable'} instead.` };
  }
  if (!credential && provider.type === 'anthropic') {
    // The SDK reads these itself; Zest only notes where the credential is.
    const token = getEnv(base.ctx, 'ANTHROPIC_AUTH_TOKEN');
    if (token) {
      redactor.addSecret(token);
      credential = 'env:ANTHROPIC_AUTH_TOKEN';
    } else if (await hasAnthropicProfile(base.ctx)) {
      credential = 'ant profile';
    }
  }
  if (!credential && !keyless(provider)) {
    const env = provider.apiKeyEnv;
    const hint =
      provider.type === 'anthropic'
        ? 'Run `ant auth login` (browser sign-in), or set ANTHROPIC_API_KEY, or run `zest auth anthropic`.'
        : `Set ${env ?? 'the API key environment variable'}${env ? '' : ' (providers.' + id + '.apiKeyEnv)'}, or run \`zest auth ${id}\`.`;
    return { problem: `No credential for "${id}".`, hint };
  }
  const settings: ProviderSettings = {
    id,
    type: provider.type,
    ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    headers: resolveHeaders(provider.headers, base.ctx),
    ...(provider.timeoutMs ? { timeoutMs: provider.timeoutMs } : {}),
    ...(provider.models ? { declarations: provider.models } : {}),
    userAgent: USER_AGENT,
    effort: base.config.effort,
    ...(provider.refusalFallbacks !== undefined ? { refusalFallbacks: provider.refusalFallbacks } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  };
  return { settings, credential: credential ?? 'none (local endpoint)' };
}

/** How to connect a model, for hints: every provider, none preferred over the others except as the documented default. */
export const CONNECT_A_MODEL =
  'Run `ant auth login` (or set ANTHROPIC_API_KEY) to use Claude Opus 5.5, or set models.orchestration to any provider/model: openai/… (OPENAI_API_KEY), gemini/… (GEMINI_API_KEY), ollama/… (a local server, no key) or another OpenAI-compatible server.';

/** An OpenAI-compatible server on this machine, which may need no key (Ollama and most local servers). */
export function keyless(provider: { type: string; baseUrl?: string | null | undefined }): boolean {
  return provider.type === 'openai-compatible' && !!provider.baseUrl && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(provider.baseUrl);
}

function pricingOf(config: ZestConfig, providerId: string, model: string): Pricing | undefined {
  return config.providers[providerId]?.pricing?.[model];
}

/**
 * Fills the four model roles from the configuration. Zest is provider-neutral;
 * "auto" means: orchestration is Claude Opus 5.5 when an Anthropic
 * credential is available (any other model is one setting away); design,
 * vision and engineering follow orchestration when it can do the job, and a
 * design service with a credential (Juice-1) fills the design role when there
 * is no chat model. Nothing here contacts a provider.
 */
export async function resolveRoles(base: BaseContext, options: { fetchImpl?: typeof fetch } = {}): Promise<ResolvedRoles> {
  const { config } = base;
  const out: ResolvedRoles = { status: [], pricing: {} };
  const status = (role: RoleName, s: Omit<RoleStatus, 'role' | 'configured'>): void => {
    out.status.push({ role, configured: config.models[role], ...s });
  };

  // Chat roles.
  const chat = async (role: Exclude<RoleName, 'design'>, ref: string): Promise<ChatModel | undefined> => {
    const parsed = parseModelRef(ref);
    if (parsed === 'none' || parsed === 'auto') return undefined;
    const r = await providerSettings(base, parsed.provider, options.fetchImpl);
    const name = `${parsed.provider}/${parsed.model}`;
    if ('problem' in r) {
      status(role, { resolved: null, credential: null, problem: r.problem, hint: r.hint });
      return undefined;
    }
    try {
      const model = createChatModel(r.settings, parsed.model);
      const gap = checkRoleCapabilities(role, model);
      if (gap) {
        status(role, { resolved: null, credential: r.credential, problem: gap, hint: `Choose another model for models.${role}.` });
        return undefined;
      }
      status(role, { resolved: name, credential: r.credential, problem: null, hint: null });
      return model;
    } catch (error) {
      const z = toZestError(error);
      status(role, { resolved: null, credential: r.credential, problem: z.message, hint: z.hint ?? null });
      return undefined;
    }
  };

  // Orchestration.
  if (config.models.orchestration === 'auto') {
    const anthropic = Object.entries(config.providers).find(([, p]) => p.type === 'anthropic');
    const r = anthropic ? await providerSettings(base, anthropic[0], options.fetchImpl) : undefined;
    if (anthropic && r && !('problem' in r)) {
      const [id] = anthropic;
      const model = createChatModel(r.settings, DEFAULT_ORCHESTRATION.split('/')[1]!);
      out.orchestration = model;
      status('orchestration', { resolved: `${id}/${model.model}`, credential: r.credential, problem: null, hint: null });
    } else {
      status('orchestration', {
        resolved: null,
        credential: null,
        problem: null,
        hint: `No orchestration model. ${CONNECT_A_MODEL}`,
      });
    }
  } else if (config.models.orchestration === 'none') {
    status('orchestration', { resolved: null, credential: null, problem: null, hint: null });
  } else {
    const m = await chat('orchestration', config.models.orchestration);
    if (m) out.orchestration = m;
  }
  if (out.orchestration) {
    const [providerId] = (out.status.find((s) => s.role === 'orchestration')?.resolved ?? '').split('/');
    const p = providerId ? pricingOf(config, providerId, out.orchestration.model) : undefined;
    if (p) out.pricing.chat = p;
  }

  // Vision and engineering: "auto" follows orchestration when it can do the job.
  for (const role of ['vision', 'engineering'] as const) {
    const ref = config.models[role];
    if (ref === 'auto') {
      const o = out.orchestration;
      const resolvedName = out.status.find((s) => s.role === 'orchestration')?.resolved ?? null;
      const gap = o ? checkRoleCapabilities(role, o) : undefined;
      if (o && !gap) {
        out[role] = o;
        status(role, { resolved: resolvedName, credential: out.status.find((s) => s.role === 'orchestration')?.credential ?? null, problem: null, hint: null });
      } else {
        status(role, {
          resolved: null,
          credential: null,
          problem: null,
          hint: role === 'vision' ? 'No vision model: designs are checked by the automated checks only.' : null,
        });
      }
    } else if (ref === 'none') {
      status(role, { resolved: null, credential: null, problem: null, hint: null });
    } else {
      const m = await chat(role, ref);
      if (m) out[role] = m;
    }
  }
  // Design: any chat model through ChatDesignGenerator, or a design service such as Juice-1.
  const designRef = parseModelRef(config.models.design);
  if (designRef === 'none') status('design', { resolved: null, credential: null, problem: null, hint: null });
  else if (designRef === 'auto') {
    const o = out.orchestration;
    const os = out.status.find((s) => s.role === 'orchestration');
    if (o && os?.resolved) {
      out.design = new ChatDesignGenerator(o);
      if (out.pricing.chat) out.pricing.design = out.pricing.chat;
      status('design', { resolved: os.resolved, credential: os.credential, problem: null, hint: null });
    } else {
      // Without a chat model, a design service that has a credential fills the role.
      let filled = false;
      for (const [id, p] of Object.entries(config.providers)) {
        if (providerKind(p.type) !== 'design') continue;
        const r = await providerSettings(base, id, options.fetchImpl);
        if ('problem' in r) continue;
        const model = JUICE_MODELS[0];
        out.design = createDesignGenerator(r.settings, model);
        const priced = pricingOf(config, id, model);
        if (priced) out.pricing.design = priced;
        status('design', { resolved: `${id}/${model}`, credential: r.credential, problem: null, hint: null });
        filled = true;
        break;
      }
      if (!filled) {
        status('design', {
          resolved: null,
          credential: null,
          problem: null,
          hint: `No design model: it follows the orchestration model, and there is none. ${CONNECT_A_MODEL} Or set models.design (for example juice/juice-1 with JUICE_API_KEY).`,
        });
      }
    }
  } else {
    const r = await providerSettings(base, designRef.provider, options.fetchImpl);
    const name = `${designRef.provider}/${designRef.model}`;
    if ('problem' in r) status('design', { resolved: null, credential: null, problem: r.problem, hint: r.hint });
    else {
      try {
        out.design = createDesignGenerator(r.settings, designRef.model);
        const p = pricingOf(config, designRef.provider, designRef.model);
        if (p) out.pricing.design = p;
        status('design', { resolved: name, credential: r.credential, problem: null, hint: null });
      } catch (error) {
        const z = toZestError(error);
        status('design', { resolved: null, credential: r.credential, problem: z.message, hint: z.hint ?? null });
      }
    }
  }

  out.status.sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role));
  return out;
}

/** Environment variables that hold credentials: removed from every child process (dev servers, commands). */
export function credentialEnvNames(config: ZestConfig): string[] {
  const names = new Set<string>(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);
  for (const p of Object.values(config.providers)) {
    if (p.apiKeyEnv) names.add(p.apiKeyEnv);
    for (const v of Object.values(p.headers ?? {})) if (v.startsWith('env:')) names.add(v.slice(4));
  }
  for (const s of Object.values(config.mcp.servers)) {
    const values: string[] = 'command' in s ? Object.values(s.env ?? {}) : Object.values(s.headers ?? {});
    for (const v of values) if (v.startsWith('env:')) names.add(v.slice(4));
  }
  return [...names].sort();
}
