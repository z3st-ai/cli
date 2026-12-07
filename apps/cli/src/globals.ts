import { InvalidArgumentError, Option, type Command } from 'commander';
import { PERMISSION_MODES, type PermissionMode, type PlainObject } from '@zest/config';
import { LOG_LEVELS, type LogLevel } from '@zest/core';

/** Options every command accepts (`zest <command> --help` lists them under "Global options"). */
export interface GlobalOptions {
  cwd?: string;
  json?: boolean;
  nonInteractive?: boolean;
  quiet?: boolean;
  /** False with --no-color. */
  color?: boolean;
  permissionMode?: PermissionMode;
  model?: string;
  designModel?: string;
  visionModel?: string;
  maxIterations?: number;
  maxToolCalls?: number;
  maxGenerations?: number;
  maxRefinements?: number;
  maxDuration?: number;
  maxTokens?: number;
  maxCost?: number;
  browser?: string;
  logLevel?: LogLevel;
}

const MODEL_REF = /^(auto|none|[A-Za-z0-9_.-]+\/.+)$/;

function modelRef(value: string): string {
  if (!MODEL_REF.test(value)) throw new InvalidArgumentError('Expected "provider/model", "auto" or "none".');
  return value;
}

function positiveInt(min: number) {
  return (value: string): number => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min) throw new InvalidArgumentError(`Expected a whole number ≥ ${min}.`);
    return n;
  };
}

function positiveNumber(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new InvalidArgumentError('Expected a positive number.');
  return n;
}

/** "90s", "10m", "1h", "1h30m" or milliseconds. */
export function parseDuration(value: string): number {
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v);
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h)/gy;
  let total = 0;
  let matched = 0;
  for (const m of v.matchAll(re)) {
    const n = Number(m[1]);
    total += m[2] === 'h' ? n * 3_600_000 : m[2] === 'm' ? n * 60_000 : m[2] === 's' ? n * 1000 : n;
    matched += m[0].length;
  }
  if (matched !== v.length || matched === 0) throw new InvalidArgumentError('Expected a duration such as 90s, 10m or 1h30m.');
  return Math.round(total);
}

/** Adds the global options to the root command. */
export function addGlobalOptions(program: Command): Command {
  const g = 'Global options:';
  const opts = [
    new Option('-C, --cwd <dir>', 'run as if started in <dir>'),
    new Option('--json', 'print one JSON result on stdout (progress stays on stderr)'),
    new Option('--non-interactive', 'never prompt; anything that would ask is refused'),
    new Option('-q, --quiet', 'print only results and errors'),
    new Option('--no-color', 'disable colors (NO_COLOR is honored too)'),
    new Option('-p, --permission-mode <mode>', 'how much Zest may do without asking').choices(PERMISSION_MODES),
    new Option('-m, --model <provider/model>', 'orchestration model').argParser(modelRef),
    new Option('--design-model <provider/model>', 'design model: any provider/model, or a design service such as juice/juice-1 (default: the orchestration model)').argParser(modelRef),
    new Option('--vision-model <provider/model>', 'model that critiques screenshots').argParser(modelRef),
    new Option('--max-iterations <n>', 'model turns per run').argParser(positiveInt(1)),
    new Option('--max-tool-calls <n>', 'tool calls per run').argParser(positiveInt(1)),
    new Option('--max-generations <n>', 'design generations per run').argParser(positiveInt(0)),
    new Option('--max-refinements <n>', 'refinement rounds after the first design').argParser(positiveInt(0)),
    new Option('--max-duration <time>', 'time limit per run, e.g. 10m').argParser(parseDuration),
    new Option('--max-tokens <n>', 'token limit per run').argParser(positiveInt(1)),
    new Option('--max-cost <usd>', 'cost limit per run (needs configured pricing)').argParser(positiveNumber),
    new Option('--browser <path>', 'Chrome, Edge or Chromium executable'),
    new Option('--log-level <level>', 'log file level').choices(LOG_LEVELS),
  ];
  for (const o of opts) program.addOption(o.helpGroup(g));
  return program;
}

/** The command line as a configuration layer (highest precedence). */
export function cliConfigLayer(g: GlobalOptions): PlainObject | undefined {
  const out: PlainObject = {};
  const set = (path: string, value: unknown): void => {
    if (value === undefined) return;
    const keys = path.split('.');
    let node = out;
    for (const k of keys.slice(0, -1)) node = (node[k] ??= {}) as PlainObject;
    node[keys[keys.length - 1]!] = value;
  };
  set('permissions.mode', g.permissionMode);
  set('models.orchestration', g.model);
  set('models.design', g.designModel);
  set('models.vision', g.visionModel);
  set('budgets.maxIterations', g.maxIterations);
  set('budgets.maxToolCalls', g.maxToolCalls);
  set('budgets.maxDesignGenerations', g.maxGenerations);
  set('budgets.maxRefinements', g.maxRefinements);
  set('budgets.maxDurationMs', g.maxDuration);
  set('budgets.maxTokens', g.maxTokens);
  set('budgets.maxCostUsd', g.maxCost);
  set('renderer.executablePath', g.browser);
  set('logging.level', g.logLevel);
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Comma-separated or repeated values. */
export function collectList(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), ...value.split(',').map((v) => v.trim()).filter(Boolean)];
}

/** Repeated values, kept whole (requirements may contain commas). */
export function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}
