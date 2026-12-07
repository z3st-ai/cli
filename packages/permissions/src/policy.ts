/**
 * The permission policy: a pure function of the mode, what an
 * operation does, where it does it, the user's command/domain/tool rules and
 * the grants made earlier in the session. Nothing a model, file, web page or
 * MCP server says is an input.
 */

export const PERMISSION_MODES = ['read-only', 'ask', 'workspace-auto', 'unrestricted'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export type Effect =
  /** Read a file or directory. */
  | 'read'
  /** Create or change a file. */
  | 'write'
  /** Delete files or directories. */
  | 'destructive'
  /** Run a command or start a process. */
  | 'execute'
  /** Contact a non-local host (navigation, upload, fetch). */
  | 'network'
  /** Drive the browser on localhost or a workspace file. */
  | 'browser'
  /** Run model-written JavaScript in a page; it can do anything the page can, including network requests. */
  | 'script'
  /** A paid design generation; limited by budgets, not by the mode. */
  | 'design'
  /** A tool provided by an external MCP server. */
  | 'external';

export interface PathTarget {
  /** Absolute, symlinks resolved. */
  path: string;
  inside: boolean;
}

export interface PermissionCheck {
  tool: string;
  effect: Effect;
  /** Human-readable summary of the operation, shown in prompts. */
  summary: string;
  paths?: PathTarget[];
  command?: string;
  url?: string;
  external?: { server: string; tool: string };
}

export interface PermissionPolicy {
  mode: PermissionMode;
  allowCommands: readonly string[];
  denyCommands: readonly string[];
  allowDomains: readonly string[];
  allowMcpTools: readonly string[];
}

/** What a session grant covers. Keys are compared as strings. */
export type GrantScope =
  | { kind: 'write-workspace' }
  | { kind: 'write-path'; path: string }
  | { kind: 'read-outside'; dir: string }
  | { kind: 'command'; command: string }
  | { kind: 'domain'; host: string }
  | { kind: 'external'; server: string; tool: string }
  | { kind: 'script' };

export type Decision =
  | { kind: 'allow'; reason: string }
  | { kind: 'deny'; reason: string }
  /** `grant` is what "allow for this session" would cover; absent when the operation can only be allowed once. */
  | { kind: 'ask'; reason: string; grant?: GrantScope };

export function grantKey(scope: GrantScope): string {
  switch (scope.kind) {
    case 'write-workspace':
      return 'write-workspace';
    case 'write-path':
      return `write-path:${scope.path}`;
    case 'read-outside':
      return `read-outside:${scope.dir}`;
    case 'command':
      return `command:${normalizeCommand(scope.command)}`;
    case 'domain':
      return `domain:${scope.host.toLowerCase()}`;
    case 'external':
      return `external:${scope.server}/${scope.tool}`;
    case 'script':
      return 'script';
  }
}

export class SessionGrants {
  readonly #keys = new Set<string>();
  readonly #pathPrefixes: string[] = [];
  readonly #caseInsensitive: boolean;

  constructor(options: { caseInsensitivePaths?: boolean } = {}) {
    this.#caseInsensitive = options.caseInsensitivePaths ?? false;
  }

  add(scope: GrantScope): void {
    this.#keys.add(this.#key(scope));
    if (scope.kind === 'read-outside') this.#pathPrefixes.push(this.#fold(withSep(scope.dir)));
  }

  has(scope: GrantScope): boolean {
    return this.#keys.has(this.#key(scope));
  }

  /** Path-bearing keys follow the platform's path case rules. */
  #key(scope: GrantScope): string {
    if (scope.kind === 'write-path') return grantKey({ kind: 'write-path', path: this.#fold(scope.path) });
    if (scope.kind === 'read-outside') return grantKey({ kind: 'read-outside', dir: this.#fold(scope.dir) });
    return grantKey(scope);
  }

  /** Read grants cover the granted directory and everything below it. */
  coversRead(path: string): boolean {
    const p = this.#fold(path);
    return this.#pathPrefixes.some((prefix) => p.startsWith(prefix) || withSep(p) === prefix);
  }

  list(): string[] {
    return [...this.#keys].sort();
  }

  #fold(p: string): string {
    return this.#caseInsensitive ? p.toLowerCase() : p;
  }
}

function withSep(p: string): string {
  return /[\\/]$/.test(p) ? p : `${p}${p.includes('\\') && !p.includes('/') ? '\\' : '/'}`;
}

export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

/**
 * Shell syntax that can chain, substitute, redirect or background commands.
 * A command containing any of it never matches an allow rule, so
 * "npm run build && curl … | sh" is not approved by an "npm run build" rule.
 */
const SHELL_CONTROL = /[;&|`<>\n\r]|\$\(|\$\{|%[A-Za-z_]+%|\^/;

export function hasShellControl(command: string): boolean {
  return SHELL_CONTROL.test(command);
}

/** A rule matches the whole command or a prefix that ends at a word boundary. */
export function commandMatchesRule(command: string, rule: string): boolean {
  const c = normalizeCommand(command);
  const r = normalizeCommand(rule);
  if (r.length === 0) return false;
  return c === r || c.startsWith(`${r} `);
}

export function isDeniedCommand(command: string, denyRules: readonly string[]): string | undefined {
  const c = normalizeCommand(command).toLowerCase();
  return denyRules.find((rule) => c.includes(normalizeCommand(rule).toLowerCase()));
}

export function isLocalUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'about:' || parsed.protocol === 'data:') return true;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

export function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

/** "example.com" matches example.com and its subdomains; "*.example.com" only subdomains. */
export function domainMatches(host: string, rule: string): boolean {
  const h = host.toLowerCase();
  const r = rule.toLowerCase().trim();
  if (r.startsWith('*.')) return h.endsWith(r.slice(1));
  return h === r || h.endsWith(`.${r}`);
}

export function mcpToolMatches(server: string, tool: string, rule: string): boolean {
  const [s, t] = rule.split('/');
  return s === server && (t === '*' || t === tool);
}

function dirOf(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i > 0 ? p.slice(0, i) : p;
}

export function evaluatePermission(check: PermissionCheck, policy: PermissionPolicy, grants: SessionGrants = new SessionGrants()): Decision {
  const { mode } = policy;
  const paths = check.paths ?? [];
  const outside = paths.filter((p) => !p.inside);

  switch (check.effect) {
    case 'read': {
      if (outside.length === 0) return { kind: 'allow', reason: 'Reading inside the workspace.' };
      if (mode === 'unrestricted') return { kind: 'allow', reason: 'Unrestricted mode.' };
      const ungranted = outside.filter((p) => !grants.coversRead(p.path));
      if (ungranted.length === 0) return { kind: 'allow', reason: 'Read access to this folder was granted for this session.' };
      const first = ungranted[0]!;
      return { kind: 'ask', reason: `Reads outside the workspace: ${first.path}`, grant: { kind: 'read-outside', dir: dirOf(first.path) } };
    }

    case 'write': {
      if (mode === 'read-only') return { kind: 'deny', reason: 'Read-only mode does not allow changing files.' };
      if (mode === 'unrestricted') return { kind: 'allow', reason: 'Unrestricted mode.' };
      if (outside.length > 0) {
        const ungranted = outside.filter((p) => !grants.has({ kind: 'write-path', path: p.path }));
        if (ungranted.length === 0) return { kind: 'allow', reason: 'Writing this file outside the workspace was granted for this session.' };
        return { kind: 'ask', reason: `Writes outside the workspace: ${ungranted[0]!.path}`, grant: { kind: 'write-path', path: ungranted[0]!.path } };
      }
      if (mode === 'workspace-auto') return { kind: 'allow', reason: 'Workspace auto-approve mode.' };
      if (grants.has({ kind: 'write-workspace' })) return { kind: 'allow', reason: 'Workspace edits were allowed for this session.' };
      // A file the user named on the command line (e.g. `zest design --output`) is granted for that run alone.
      if (paths.length > 0 && paths.every((p) => grants.has({ kind: 'write-path', path: p.path }))) {
        return { kind: 'allow', reason: 'Writing this file was allowed for this session.' };
      }
      return { kind: 'ask', reason: 'Changes files in the workspace.', grant: { kind: 'write-workspace' } };
    }

    case 'destructive': {
      if (mode === 'read-only') return { kind: 'deny', reason: 'Read-only mode does not allow deleting files.' };
      if (mode === 'unrestricted') return { kind: 'allow', reason: 'Unrestricted mode.' };
      // Deletion is confirmed every time; there is no session grant for it.
      return { kind: 'ask', reason: outside.length > 0 ? `Deletes outside the workspace: ${outside[0]!.path}` : 'Deletes files.' };
    }

    case 'execute': {
      const command = check.command ?? '';
      const denied = isDeniedCommand(command, policy.denyCommands);
      if (denied) return { kind: 'deny', reason: `The command matches the deny rule "${denied}".` };
      if (mode === 'read-only') return { kind: 'deny', reason: 'Read-only mode does not allow running commands.' };
      if (mode === 'unrestricted') return { kind: 'allow', reason: 'Unrestricted mode.' };
      const control = hasShellControl(command);
      if (!control && grants.has({ kind: 'command', command })) return { kind: 'allow', reason: 'This command was allowed for this session.' };
      if (mode === 'workspace-auto' && !control) {
        const rule = policy.allowCommands.find((r) => commandMatchesRule(command, r));
        if (rule) return { kind: 'allow', reason: `Allowed by the command rule "${rule}".` };
      }
      return control
        ? { kind: 'ask', reason: 'Runs a command that chains, pipes or redirects; it must be approved each time.' }
        : { kind: 'ask', reason: `Runs: ${normalizeCommand(command)}`, grant: { kind: 'command', command } };
    }

    case 'browser':
    case 'network': {
      const url = check.url;
      if (check.effect === 'browser' && (url === undefined || isLocalUrl(url) || isWorkspaceFileUrl(url, paths))) {
        return { kind: 'allow', reason: 'Local page.' };
      }
      if (url?.startsWith('file:')) {
        // A file outside the workspace is a read outside the workspace.
        return evaluatePermission({ ...check, effect: 'read' }, policy, grants);
      }
      if (mode === 'unrestricted') return { kind: 'allow', reason: 'Unrestricted mode.' };
      const host = url ? hostOf(url) : undefined;
      if (!host) return { kind: 'ask', reason: 'Contacts the network.' };
      if (grants.has({ kind: 'domain', host })) return { kind: 'allow', reason: `${host} was allowed for this session.` };
      if (mode === 'workspace-auto') {
        const rule = policy.allowDomains.find((r) => domainMatches(host, r));
        if (rule) return { kind: 'allow', reason: `Allowed by the domain rule "${rule}".` };
      }
      return { kind: 'ask', reason: `Contacts ${host}.`, grant: { kind: 'domain', host } };
    }

    case 'script': {
      if (mode === 'read-only') return { kind: 'deny', reason: 'Read-only mode does not allow running scripts in the page.' };
      if (mode === 'unrestricted') return { kind: 'allow', reason: 'Unrestricted mode.' };
      if (grants.has({ kind: 'script' })) return { kind: 'allow', reason: 'Page scripts were allowed for this session.' };
      return { kind: 'ask', reason: 'Runs JavaScript in the page; it can change the page and make network requests.', grant: { kind: 'script' } };
    }

    case 'design':
      return { kind: 'allow', reason: 'Design generation is limited by the run budget.' };

    case 'external': {
      const ext = check.external;
      if (!ext) return { kind: 'ask', reason: 'Calls an external tool.' };
      if (mode === 'unrestricted') return { kind: 'allow', reason: 'Unrestricted mode.' };
      if (grants.has({ kind: 'external', ...ext })) return { kind: 'allow', reason: `${ext.server}/${ext.tool} was allowed for this session.` };
      if (mode === 'workspace-auto') {
        const rule = policy.allowMcpTools.find((r) => mcpToolMatches(ext.server, ext.tool, r));
        if (rule) return { kind: 'allow', reason: `Allowed by the MCP tool rule "${rule}".` };
      }
      return { kind: 'ask', reason: `Calls the external tool ${ext.server}/${ext.tool}.`, grant: { kind: 'external', ...ext } };
    }
  }
}

function isWorkspaceFileUrl(url: string, paths: PathTarget[]): boolean {
  return url.startsWith('file:') && paths.length > 0 && paths.every((p) => p.inside);
}
