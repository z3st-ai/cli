import { join } from 'node:path';
import { z } from 'zod';
import { ZestError, getEnv, readJsonFile, resolveAppDirs, writeFileAtomic, type PlatformContext } from '@zest/core';
import { ConfigSchema, MODEL_ROLES, PERMISSION_MODES, defaultConfig, type ZestConfig } from './schema.js';

/**
 * Layers, lowest precedence first:
 *   default < user < project < env < cli
 */
export const CONFIG_LAYERS = ['default', 'user', 'project', 'env', 'cli'] as const;
export type ConfigLayer = (typeof CONFIG_LAYERS)[number];

export type PlainObject = Record<string, unknown>;

/**
 * Keys a project's `.zest/config.json` may only set once the user trusts the
 * workspace. Each can widen what Zest does without asking, start processes,
 * or send credentials elsewhere, and project files are untrusted input.
 */
export const TRUST_REQUIRED_PATHS = [
  'permissions',
  'mcp',
  'providers',
  'preview.command',
  'renderer.executablePath',
  'shell',
] as const;

export interface LoadConfigOptions {
  ctx: PlatformContext;
  /** Workspace root; enables the project layer. */
  workspaceRoot?: string;
  /** Whether the workspace is trusted (see `TrustStore`). Untrusted projects lose TRUST_REQUIRED_PATHS. */
  workspaceTrusted?: boolean;
  /** Already-parsed command-line overrides, shaped like the config. */
  cli?: PlainObject;
  /** Overrides the user config file location (tests). */
  userConfigPath?: string;
}

export interface LoadedConfig {
  config: ZestConfig;
  /** Dotted leaf path → layer that set it. Paths absent here are defaults. */
  provenance: Map<string, ConfigLayer>;
  warnings: string[];
  paths: { user: string; project: string | undefined };
}

export function userConfigPath(ctx: PlatformContext): string {
  return join(resolveAppDirs(ctx).config, 'config.json');
}

export function projectConfigPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.zest', 'config.json');
}

export async function loadConfig(options: LoadConfigOptions): Promise<LoadedConfig> {
  const warnings: string[] = [];
  const userPath = options.userConfigPath ?? userConfigPath(options.ctx);
  const projectPath = options.workspaceRoot ? projectConfigPath(options.workspaceRoot) : undefined;

  const user = await readLayerFile(userPath);
  let project = projectPath ? await readLayerFile(projectPath) : undefined;
  if (project && !options.workspaceTrusted) {
    const { kept, removed } = withoutPaths(project, TRUST_REQUIRED_PATHS);
    project = kept;
    if (removed.length > 0) {
      warnings.push(
        `Ignored ${removed.join(', ')} from ${projectPath} because this workspace is not trusted. ` +
          'Run `zest trust` to allow project configuration to set them.',
      );
    }
  }
  const env = envLayer(options.ctx, warnings);

  const layers: Array<[ConfigLayer, PlainObject | undefined]> = [
    ['default', defaultConfig() as unknown as PlainObject],
    ['user', user],
    ['project', project],
    ['env', env],
    ['cli', options.cli],
  ];

  const provenance = new Map<string, ConfigLayer>();
  let merged: PlainObject = {};
  for (const [layer, value] of layers) {
    if (!value) continue;
    merged = mergeLayer(merged, value, layer === 'default' ? undefined : { layer, provenance });
  }

  const result = ConfigSchema.safeParse(merged);
  if (!result.success) {
    throw configError(result.error, provenance, { user: userPath, project: projectPath });
  }
  const config = result.data;

  // `unrestricted` from a flag or environment variable is a deliberate act; from a file it needs acknowledgment.
  const modeSource = provenance.get('permissions.mode');
  if (config.permissions.mode === 'unrestricted' && modeSource !== 'cli' && modeSource !== 'env' && !config.permissions.acknowledgeUnrestricted) {
    warnings.push(
      'permissions.mode "unrestricted" is set in configuration without permissions.acknowledgeUnrestricted: true; using "ask".',
    );
    config.permissions.mode = 'ask';
  }
  return { config, provenance, warnings, paths: { user: userPath, project: projectPath } };
}

async function readLayerFile(path: string): Promise<PlainObject | undefined> {
  const value = await readJsonFile(path);
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new ZestError('config_invalid', `${path} must contain a JSON object.`);
  }
  return value;
}

/**
 * Environment overrides. Model roles accept "provider/model"; provider base
 * URLs can be redirected with ZEST_<PROVIDER>_BASE_URL (used by smoke tests
 * against local fixtures).
 */
export function envLayer(ctx: PlatformContext, warnings: string[] = []): PlainObject | undefined {
  const out: PlainObject = {};
  const get = (name: string): string | undefined => getEnv(ctx, name);
  const set = (path: string, value: unknown): void => setPath(out, path.split('.'), value);
  const num = (name: string, path: string, integer = true): void => {
    const raw = get(name);
    if (raw === undefined) return;
    const n = Number(raw);
    if (!Number.isFinite(n) || (integer && !Number.isInteger(n))) {
      warnings.push(`Ignored ${name}=${raw}: not a${integer ? 'n integer' : ' number'}.`);
      return;
    }
    set(path, n);
  };

  const mode = get('ZEST_PERMISSION_MODE');
  if (mode !== undefined) {
    if ((PERMISSION_MODES as readonly string[]).includes(mode)) set('permissions.mode', mode);
    else warnings.push(`Ignored ZEST_PERMISSION_MODE=${mode}: expected one of ${PERMISSION_MODES.join(', ')}.`);
  }
  for (const role of MODEL_ROLES) {
    const v = get(`ZEST_${role.toUpperCase()}_MODEL`);
    if (v !== undefined) set(`models.${role}`, v);
  }
  num('ZEST_MAX_ITERATIONS', 'budgets.maxIterations');
  num('ZEST_MAX_TOOL_CALLS', 'budgets.maxToolCalls');
  num('ZEST_MAX_DESIGN_GENERATIONS', 'budgets.maxDesignGenerations');
  num('ZEST_MAX_REFINEMENTS', 'budgets.maxRefinements');
  num('ZEST_MAX_TOKENS', 'budgets.maxTokens');
  num('ZEST_MAX_COST_USD', 'budgets.maxCostUsd', false);
  const browser = get('ZEST_BROWSER_PATH');
  if (browser) set('renderer.executablePath', browser);
  const shell = get('ZEST_SHELL');
  if (shell) set('shell', shell);
  const level = get('ZEST_LOG_LEVEL');
  if (level) set('logging.level', level);

  for (const [key, value] of Object.entries(ctx.env)) {
    const m = /^ZEST_([A-Z0-9_]+)_BASE_URL$/i.exec(key);
    if (m?.[1] && value) set(`providers.${m[1].toLowerCase()}.baseUrl`, value);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Deep-merges `upper` over `lower`. Plain objects merge key by key; arrays and
 * scalars replace. Records the layer of every leaf `upper` sets.
 */
export function mergeLayer(
  lower: PlainObject,
  upper: PlainObject,
  track?: { layer: ConfigLayer; provenance: Map<string, ConfigLayer> },
  prefix = '',
): PlainObject {
  const out: PlainObject = { ...lower };
  for (const [key, value] of Object.entries(upper)) {
    if (value === undefined) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    const existing = out[key];
    if (isPlainObject(value) && isPlainObject(existing)) {
      out[key] = mergeLayer(existing, value, track, path);
    } else {
      out[key] = isPlainObject(value) ? mergeLayer({}, value, track, path) : value;
      if (track && !isPlainObject(value)) {
        for (const p of [...track.provenance.keys()]) if (p.startsWith(`${path}.`)) track.provenance.delete(p);
        track.provenance.set(path, track.layer);
      }
    }
  }
  return out;
}

export function withoutPaths(value: PlainObject, paths: readonly string[]): { kept: PlainObject; removed: string[] } {
  const kept = structuredClone(value);
  const removed: string[] = [];
  for (const path of paths) {
    const parts = path.split('.');
    let node: unknown = kept;
    for (const part of parts.slice(0, -1)) node = isPlainObject(node) ? node[part] : undefined;
    const last = parts.at(-1) as string;
    if (isPlainObject(node) && last in node) {
      delete node[last];
      removed.push(path);
    }
  }
  return { kept, removed };
}

export function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

export function getPath(value: unknown, path: string): unknown {
  let node = value;
  for (const part of path.split('.')) {
    if (!isPlainObject(node)) return undefined;
    node = node[part];
  }
  return node;
}

function setPath(target: PlainObject, parts: string[], value: unknown): void {
  let node = target;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (!isPlainObject(next)) node[part] = {};
    node = node[part] as PlainObject;
  }
  node[parts.at(-1) as string] = value;
}

function configError(error: z.ZodError, provenance: Map<string, ConfigLayer>, paths: { user: string; project: string | undefined }): ZestError {
  const lines = error.issues.map((issue) => {
    const path = issue.path.map(String).join('.');
    const layer = findLayer(path, provenance);
    const where =
      layer === 'user' ? paths.user : layer === 'project' ? paths.project : layer === 'env' ? 'environment' : layer === 'cli' ? 'command line' : 'defaults';
    return `${path || '(root)'}: ${issue.message} (from ${where})`;
  });
  return new ZestError('config_invalid', `Invalid configuration:\n  ${lines.join('\n  ')}`, {
    hint: 'Fix the setting, or run `zest config --explain` to see where each value comes from.',
    details: { issues: lines },
  });
}

function findLayer(path: string, provenance: Map<string, ConfigLayer>): ConfigLayer | undefined {
  for (let p = path; p; p = p.includes('.') ? p.slice(0, p.lastIndexOf('.')) : '') {
    const hit = provenance.get(p);
    if (hit) return hit;
  }
  for (const [key, layer] of provenance) if (key.startsWith(`${path}.`)) return layer;
  return undefined;
}

/** Sets one dotted key in a config file (user or project), validating the result. */
export async function updateConfigFile(path: string, key: string, value: unknown): Promise<void> {
  const current = (await readLayerFile(path)) ?? {};
  const next = structuredClone(current);
  if (value === undefined) {
    const { kept } = withoutPaths(next, [key]);
    await writeValidated(path, kept);
    return;
  }
  setPath(next, key.split('.'), value);
  await writeValidated(path, next);
}

async function writeValidated(path: string, value: PlainObject): Promise<void> {
  const merged = mergeLayer(defaultConfig() as unknown as PlainObject, value);
  const check = ConfigSchema.safeParse(merged);
  if (!check.success) {
    const issues = check.error.issues.map((i) => `${i.path.map(String).join('.')}: ${i.message}`);
    throw new ZestError('config_invalid', `The new value is not valid:\n  ${issues.join('\n  ')}`);
  }
  await writeFileAtomic(path, JSON.stringify(value, null, 2) + '\n');
}
