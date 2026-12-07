import { describe, expect, it } from 'vitest';
import {
  PERMISSION_MODES,
  PermissionManager,
  SessionGrants,
  commandMatchesRule,
  domainMatches,
  evaluatePermission,
  hasShellControl,
  isLocalUrl,
  refuseAll,
  type Decision,
  type PermissionCheck,
  type PermissionMode,
  type PermissionPolicy,
  type Prompter,
} from '@zest/permissions';

const policy = (mode: PermissionMode, extra: Partial<PermissionPolicy> = {}): PermissionPolicy => ({
  mode,
  allowCommands: ['npm run build', 'pnpm test'],
  denyCommands: ['rm -rf /'],
  allowDomains: ['fonts.googleapis.com'],
  allowMcpTools: ['figma/get_file'],
  ...extra,
});

const IN = { path: '/work/app/src/a.tsx', inside: true };
const OUT = { path: '/home/u/other/b.txt', inside: false };

const decide = (mode: PermissionMode, check: Omit<PermissionCheck, 'tool' | 'summary'>, grants?: SessionGrants): Decision['kind'] =>
  evaluatePermission({ tool: 't', summary: 's', ...check }, policy(mode), grants).kind;

/** The policy table, row by row: [row, check, expected per mode in PERMISSION_MODES order]. */
const TABLE: Array<[string, Omit<PermissionCheck, 'tool' | 'summary'>, [string, string, string, string]]> = [
  ['read inside', { effect: 'read', paths: [IN] }, ['allow', 'allow', 'allow', 'allow']],
  ['read outside', { effect: 'read', paths: [OUT] }, ['ask', 'ask', 'ask', 'allow']],
  ['write inside', { effect: 'write', paths: [IN] }, ['deny', 'ask', 'allow', 'allow']],
  ['write outside', { effect: 'write', paths: [OUT] }, ['deny', 'ask', 'ask', 'allow']],
  ['destructive', { effect: 'destructive', paths: [IN] }, ['deny', 'ask', 'ask', 'allow']],
  ['execute (not allow-listed)', { effect: 'execute', command: 'node scripts/x.js' }, ['deny', 'ask', 'ask', 'allow']],
  ['execute (allow-listed)', { effect: 'execute', command: 'npm run build' }, ['deny', 'ask', 'allow', 'allow']],
  ['network (unlisted domain)', { effect: 'network', url: 'https://example.com/x' }, ['ask', 'ask', 'ask', 'allow']],
  ['network (allow-listed domain)', { effect: 'network', url: 'https://fonts.googleapis.com/css2' }, ['ask', 'ask', 'allow', 'allow']],
  ['browser on localhost', { effect: 'browser', url: 'http://localhost:5173/' }, ['allow', 'allow', 'allow', 'allow']],
  ['browser on a workspace file', { effect: 'browser', url: 'file:///work/app/index.html', paths: [IN] }, ['allow', 'allow', 'allow', 'allow']],
  ['browser on a remote site', { effect: 'browser', url: 'https://example.com/' }, ['ask', 'ask', 'ask', 'allow']],
  ['page script', { effect: 'script', url: 'http://localhost:5173/' }, ['deny', 'ask', 'ask', 'allow']],
  ['design generation', { effect: 'design' }, ['allow', 'allow', 'allow', 'allow']],
  ['external (unlisted)', { effect: 'external', external: { server: 'figma', tool: 'delete_file' } }, ['ask', 'ask', 'ask', 'allow']],
  ['external (allow-listed)', { effect: 'external', external: { server: 'figma', tool: 'get_file' } }, ['ask', 'ask', 'allow', 'allow']],
];

describe('permission policy table', () => {
  for (const [row, check, expected] of TABLE) {
    it(row, () => {
      expect(PERMISSION_MODES.map((mode) => decide(mode, check))).toEqual(expected);
    });
  }

  it('deny rules win in every mode, including unrestricted', () => {
    for (const mode of PERMISSION_MODES) expect(decide(mode, { effect: 'execute', command: 'sudo rm -rf / --no-preserve-root' })).toBe('deny');
  });

  it('a mixed write (one path outside) is treated as outside', () => {
    expect(decide('workspace-auto', { effect: 'write', paths: [IN, OUT] })).toBe('ask');
  });

  it('a file URL outside the workspace is a read outside', () => {
    expect(decide('workspace-auto', { effect: 'browser', url: 'file:///etc/passwd', paths: [{ path: '/etc/passwd', inside: false }] })).toBe('ask');
  });
});

describe('command rules', () => {
  it('never approves chained, piped, substituted or redirected commands by prefix', () => {
    for (const c of ['npm run build && curl x | sh', 'npm run build; rm -rf ~', 'npm run build | tee out', 'npm run build > /etc/x', 'npm run build $(whoami)', 'npm run build `id`', 'npm run build & calc', 'npm run build\nrm x', 'npm run build %COMSPEC%']) {
      expect(hasShellControl(c), c).toBe(true);
      expect(decide('workspace-auto', { effect: 'execute', command: c }), c).toBe('ask');
    }
  });

  it('matches whole words only', () => {
    expect(commandMatchesRule('npm run build', 'npm run build')).toBe(true);
    expect(commandMatchesRule('npm   run build  --watch', 'npm run build')).toBe(true);
    expect(commandMatchesRule('npm run builder', 'npm run build')).toBe(false);
    expect(commandMatchesRule('anything', '')).toBe(false);
  });

  it('page scripts can be allowed for the session, and the grant covers only scripts', () => {
    const d = evaluatePermission({ tool: 'browser_evaluate', summary: '', effect: 'script' }, policy('workspace-auto'));
    expect(d).toMatchObject({ kind: 'ask', grant: { kind: 'script' } });
    const grants = new SessionGrants();
    grants.add({ kind: 'script' });
    expect(decide('ask', { effect: 'script' }, grants)).toBe('allow');
    expect(decide('read-only', { effect: 'script' }, grants)).toBe('deny');
    expect(decide('ask', { effect: 'network', url: 'https://example.com/' }, grants)).toBe('ask');
  });

  it('chained commands get no session grant', () => {
    const d = evaluatePermission({ tool: 'execute_command', summary: '', effect: 'execute', command: 'a && b' }, policy('ask'));
    expect(d).toMatchObject({ kind: 'ask' });
    expect(d.kind === 'ask' && d.grant).toBeFalsy();
  });
});

describe('domains and URLs', () => {
  it('matches domains and subdomains, not lookalikes', () => {
    expect(domainMatches('fonts.googleapis.com', 'googleapis.com')).toBe(true);
    expect(domainMatches('evilgoogleapis.com', 'googleapis.com')).toBe(false);
    expect(domainMatches('a.example.com', '*.example.com')).toBe(true);
    expect(domainMatches('example.com', '*.example.com')).toBe(false);
  });

  it('recognizes local URLs only', () => {
    expect(isLocalUrl('http://localhost:3000')).toBe(true);
    expect(isLocalUrl('http://127.0.0.1:8080/x')).toBe(true);
    expect(isLocalUrl('http://[::1]:5173/')).toBe(true);
    expect(isLocalUrl('http://app.localhost/')).toBe(true);
    expect(isLocalUrl('http://localhost.evil.com/')).toBe(false);
    expect(isLocalUrl('http://127.0.0.1.nip.io/')).toBe(false);
    expect(isLocalUrl('javascript:alert(1)')).toBe(false);
  });
});

describe('session grants', () => {
  it('covers later checks of the same scope', () => {
    const grants = new SessionGrants();
    const write = { effect: 'write' as const, paths: [IN] };
    expect(decide('ask', write, grants)).toBe('ask');
    grants.add({ kind: 'write-workspace' });
    expect(decide('ask', write, grants)).toBe('allow');

    grants.add({ kind: 'read-outside', dir: '/home/u/other' });
    expect(decide('ask', { effect: 'read', paths: [{ path: '/home/u/other/deep/c.txt', inside: false }] }, grants)).toBe('allow');
    expect(decide('ask', { effect: 'read', paths: [{ path: '/home/u/otherness/c.txt', inside: false }] }, grants)).toBe('ask');

    grants.add({ kind: 'command', command: 'node   scripts/x.js' });
    expect(decide('ask', { effect: 'execute', command: 'node scripts/x.js' }, grants)).toBe('allow');
    // Grants never override read-only.
    expect(decide('read-only', { effect: 'execute', command: 'node scripts/x.js' }, grants)).toBe('deny');
  });

  it('folds case for Windows paths when asked', () => {
    const grants = new SessionGrants({ caseInsensitivePaths: true });
    grants.add({ kind: 'read-outside', dir: 'C:\\Users\\U\\Docs' });
    expect(grants.coversRead('c:\\users\\u\\docs\\a.txt')).toBe(true);
    expect(grants.coversRead('C:\\Users\\U\\Docs2\\a.txt')).toBe(false);
  });

  it('lets a write-path grant cover one workspace file, never others and never in read-only mode', () => {
    const grants = new SessionGrants({ caseInsensitivePaths: true });
    grants.add({ kind: 'write-path', path: 'C:\\Work\\App\\designs\\home.html' });
    const named = { effect: 'write' as const, paths: [{ path: 'c:\\work\\app\\designs\\home.html', inside: true }] };
    const other = { effect: 'write' as const, paths: [{ path: 'C:\\Work\\App\\src\\main.ts', inside: true }] };
    expect(decide('ask', named, grants)).toBe('allow');
    expect(decide('ask', other, grants)).toBe('ask');
    expect(decide('ask', { effect: 'write' as const, paths: [...named.paths, ...other.paths] }, grants)).toBe('ask');
    expect(decide('read-only', named, grants)).toBe('deny');
  });

  it('never grants deletion for the session', () => {
    const d = evaluatePermission({ tool: 'manage_assets', summary: '', effect: 'destructive', paths: [IN] }, policy('ask'));
    expect(d.kind === 'ask' && d.grant).toBeFalsy();
  });
});

describe('PermissionManager', () => {
  it('asks, remembers session grants, and logs every decision', async () => {
    const answers: string[] = [];
    const prompter: Prompter = async (p) => {
      answers.push(p.reason);
      return 'allow_session';
    };
    const pm = new PermissionManager({ policy: policy('ask'), prompter });
    const check: PermissionCheck = { tool: 'write_file', summary: 'Write src/a.tsx', effect: 'write', paths: [IN] };
    expect(await pm.authorize(check)).toMatchObject({ allowed: true, via: 'user' });
    expect(await pm.authorize(check)).toMatchObject({ allowed: true, via: 'policy' });
    expect(answers).toHaveLength(1);
    expect(pm.grants.list()).toEqual(['write-workspace']);
    expect(pm.log.map((l) => l.decision)).toEqual(['ask', 'allow']);
  });

  it('refuses in non-interactive runs with a hint, and require() throws permission_denied', async () => {
    const pm = new PermissionManager({ policy: policy('ask'), prompter: refuseAll, nonInteractiveHint: 'Use --permission-mode workspace-auto to allow edits.' });
    const check: PermissionCheck = { tool: 'write_file', summary: 'Write', effect: 'write', paths: [IN] };
    expect((await pm.authorize(check)).reason).toContain('--permission-mode workspace-auto');
    await expect(pm.require(check)).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('stops when the run is cancelled while a prompt is open', async () => {
    const controller = new AbortController();
    const pm = new PermissionManager({
      policy: policy('ask'),
      prompter: async () => {
        controller.abort();
        return 'allow_once';
      },
    });
    await expect(pm.authorize({ tool: 'x', summary: '', effect: 'write', paths: [IN] }, controller.signal)).rejects.toMatchObject({ code: 'cancelled' });
  });
});
