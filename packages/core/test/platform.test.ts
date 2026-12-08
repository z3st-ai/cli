import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  detectTerminal,
  getEnv,
  glyphs,
  isAlive,
  killTree,
  readJsonFile,
  resolveAppDirs,
  resolveShell,
  runShellCommand,
  shellInvocation,
  spawnProcess,
  tildify,
  which,
  writeFileAtomic,
} from '@zest/core';

const tmpRoots: string[] = [];
async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'zest-core-'));
  tmpRoots.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpRoots.map((d) => rm(d, { recursive: true, force: true })));
});

describe('resolveAppDirs', () => {
  it('uses XDG directories on Linux, with overrides', () => {
    expect(resolveAppDirs({ platform: 'linux', env: {}, homedir: '/home/u' })).toEqual({
      config: '/home/u/.config/zest',
      data: '/home/u/.local/share/zest',
      cache: '/home/u/.cache/zest',
      state: '/home/u/.local/state/zest',
      logs: '/home/u/.local/state/zest/logs',
    });
    const dirs = resolveAppDirs({ platform: 'linux', env: { XDG_CONFIG_HOME: '/cfg', XDG_CACHE_HOME: '' }, homedir: '/home/u' });
    expect(dirs.config).toBe('/cfg/zest');
    expect(dirs.cache).toBe('/home/u/.cache/zest'); // empty value means unset
  });

  it('uses ~/Library on macOS unless XDG_CONFIG_HOME is set', () => {
    const d = resolveAppDirs({ platform: 'darwin', env: {}, homedir: '/Users/u' });
    expect(d.config).toBe('/Users/u/Library/Application Support/Zest');
    expect(d.cache).toBe('/Users/u/Library/Caches/Zest');
    expect(d.logs).toBe('/Users/u/Library/Logs/Zest');
    expect(resolveAppDirs({ platform: 'darwin', env: { XDG_CONFIG_HOME: '/x' }, homedir: '/Users/u' }).config).toBe('/x/zest');
  });

  it('uses APPDATA and LOCALAPPDATA on Windows, case-insensitively', () => {
    const d = resolveAppDirs({
      platform: 'win32',
      env: { appdata: 'C:\\Users\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      homedir: 'C:\\Users\\u',
    });
    expect(d.config).toBe('C:\\Users\\u\\AppData\\Roaming\\Zest');
    expect(d.cache).toBe('C:\\Users\\u\\AppData\\Local\\Zest\\Cache');
    expect(d.logs).toBe('C:\\Users\\u\\AppData\\Local\\Zest\\Logs');
    const fallback = resolveAppDirs({ platform: 'win32', env: {}, homedir: 'C:\\Users\\u' });
    expect(fallback.config).toBe('C:\\Users\\u\\AppData\\Roaming\\Zest');
  });

  it('ZEST_HOME overrides every platform', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(resolveAppDirs({ platform, env: { ZEST_HOME: '/z' }, homedir: '/h' }).cache).toBe('/z/cache');
    }
    expect(resolveAppDirs({ platform: 'win32', env: { ZEST_HOME: 'D:\\z' }, homedir: 'C:\\h' }).logs).toBe('D:\\z\\logs');
  });

  it('tildifies both separators', () => {
    expect(tildify('/home/u/projects/site', '/home/u')).toBe('~/projects/site');
    expect(tildify('C:\\Users\\u\\site', 'C:\\Users\\u')).toBe('~\\site');
    expect(tildify('/other', '/home/u')).toBe('/other');
  });
});

describe('getEnv', () => {
  it('is case-insensitive only on Windows', () => {
    expect(getEnv({ platform: 'win32', env: { Path: 'x' } }, 'PATH')).toBe('x');
    expect(getEnv({ platform: 'linux', env: { Path: 'x' } }, 'PATH')).toBeUndefined();
  });
});

describe('which', () => {
  it('resolves PATHEXT candidates on Windows', () => {
    const existing = new Set(['C:\\bin\\pwsh.EXE'.toLowerCase(), 'C:\\tools\\node.cmd'.toLowerCase()]);
    const check = (p: string): boolean => existing.has(p.toLowerCase());
    const ctx = { platform: 'win32' as const, env: { PATH: 'C:\\nope;"C:\\bin";C:\\tools', PATHEXT: '.EXE;.CMD' } };
    expect(which('pwsh', ctx, check)?.toLowerCase()).toBe('c:\\bin\\pwsh.exe');
    expect(which('node', ctx, check)?.toLowerCase()).toBe('c:\\tools\\node.cmd');
    expect(which('missing', ctx, check)).toBeUndefined();
  });

  it('resolves POSIX PATH entries in order', () => {
    const check = (p: string): boolean => p === '/usr/bin/git' || p === '/opt/bin/git';
    expect(which('git', { platform: 'linux', env: { PATH: '/opt/bin:/usr/bin' } }, check)).toBe('/opt/bin/git');
  });
});

describe('resolveShell', () => {
  it('prefers pwsh, then Windows PowerShell, on Windows', () => {
    const withPwsh = resolveShell({ platform: 'win32', env: { PATH: 'C:\\pw', PATHEXT: '.EXE' } }, 'auto', (p) => p.toLowerCase() === 'c:\\pw\\pwsh.exe');
    expect(withPwsh.kind).toBe('pwsh');
    const without = resolveShell({ platform: 'win32', env: { PATH: 'C:\\x' } }, 'auto', () => false);
    expect(without.kind).toBe('powershell');
    expect(resolveShell({ platform: 'win32', env: { ComSpec: 'C:\\W\\cmd.exe' } }, 'cmd', () => false)).toMatchObject({ kind: 'cmd', path: 'C:\\W\\cmd.exe' });
  });

  it('uses a POSIX $SHELL, but never assumes bash', () => {
    expect(resolveShell({ platform: 'linux', env: { SHELL: '/bin/zsh' } }, 'auto', () => true)).toMatchObject({ kind: 'posix', path: '/bin/zsh' });
    expect(resolveShell({ platform: 'darwin', env: { SHELL: '/usr/local/bin/fish' } }, 'auto', () => true).path).toBe('/bin/sh');
    expect(resolveShell({ platform: 'linux', env: {} }, 'auto', () => true).path).toBe('/bin/sh');
  });

  it('builds UTF-8 invocations for PowerShell and cmd', () => {
    const ps = shellInvocation({ kind: 'pwsh', path: 'pwsh.exe', displayName: 'pwsh' }, 'Get-ChildItem');
    const script = ps.args.at(-1)!.split('\n');
    expect(script[0]).toMatch(/OutputEncoding/);
    expect(script[1]).toBe('Get-ChildItem');
    expect(script[2]).toMatch(/exit \$global:LASTEXITCODE/);
    const cmd = shellInvocation({ kind: 'cmd', path: 'cmd.exe', displayName: 'cmd' }, 'dir');
    expect(cmd.args).toEqual(['/d', '/s', '/c', '"chcp 65001 >nul & dir"']);
    expect(cmd.windowsVerbatimArguments).toBe(true);
  });
});

describe('detectTerminal', () => {
  const tty = { stdoutIsTTY: true, stdinIsTTY: true, columns: 120, rows: 40 };
  it('honors NO_COLOR, FORCE_COLOR and TERM=dumb', () => {
    expect(detectTerminal({ platform: 'linux', env: { NO_COLOR: '1', COLORTERM: 'truecolor' } }, tty).colorLevel).toBe(0);
    // no-color.org: an empty NO_COLOR does not disable color.
    expect(detectTerminal({ platform: 'linux', env: { NO_COLOR: '', COLORTERM: 'truecolor' } }, tty).colorLevel).toBe(3);
    expect(detectTerminal({ platform: 'linux', env: { FORCE_COLOR: '3' } }, { ...tty, stdoutIsTTY: false }).colorLevel).toBe(3);
    expect(detectTerminal({ platform: 'linux', env: { TERM: 'dumb' } }, tty).colorLevel).toBe(0);
  });

  it('detects Windows Terminal and legacy consoles', () => {
    const wt = detectTerminal({ platform: 'win32', env: { WT_SESSION: 'abc' } }, tty);
    expect(wt).toMatchObject({ colorLevel: 3, unicode: true });
    const legacy = detectTerminal({ platform: 'win32', env: {} }, tty);
    expect(legacy).toMatchObject({ colorLevel: 2, unicode: false });
  });

  it('is not interactive in CI or without a TTY', () => {
    expect(detectTerminal({ platform: 'linux', env: { CI: 'true' } }, tty)).toMatchObject({ isInteractive: false, ci: true });
    expect(detectTerminal({ platform: 'linux', env: {} }, { ...tty, stdinIsTTY: false }).isInteractive).toBe(false);
    expect(detectTerminal({ platform: 'linux', env: { TERM: 'xterm-256color', LANG: 'en_US.UTF-8' } }, tty)).toMatchObject({
      isInteractive: true,
      colorLevel: 2,
      unicode: true,
      columns: 120,
    });
  });

  it('has ASCII fallbacks for every glyph', () => {
    const u = glyphs(true);
    const a = glyphs(false);
    expect(Object.keys(a)).toEqual(Object.keys(u));
    for (const v of Object.values(a)) expect(v).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe('writeFileAtomic', () => {
  it('creates directories and replaces content', async () => {
    const dir = await tmp();
    const file = join(dir, 'a', 'b', 'config.json');
    await writeFileAtomic(file, '{"v":1}');
    await writeFileAtomic(file, '{"v":2}');
    expect(await readJsonFile(file)).toEqual({ v: 2 });
  });

  it('never exposes a partial file to concurrent readers', async () => {
    const dir = await tmp();
    const file = join(dir, 'big.txt');
    const versions = ['A', 'B', 'C', 'D'].map((c) => c.repeat(512 * 1024));
    await writeFileAtomic(file, versions[0]!);
    let stop = false;
    const seen = new Set<string>();
    const reader = (async () => {
      while (!stop) {
        const text = await readFile(file, 'utf8');
        seen.add(`${text[0]}:${text.length}`);
        // Windows cannot replace a file while it is open, so writeFileAtomic
        // retries; a reader that never lets go would starve it.
        if (process.platform === 'win32') await new Promise((r) => setTimeout(r, 5));
      }
    })();
    try {
      for (const v of versions) await writeFileAtomic(file, v);
    } finally {
      stop = true;
      await reader;
    }
    for (const entry of seen) expect(entry).toMatch(/^[ABCD]:524288$/);
  });

  it('keeps the existing file mode on POSIX', async () => {
    if (process.platform === 'win32') return;
    const dir = await tmp();
    const file = join(dir, 'secret.json');
    await writeFileAtomic(file, '{}', { mode: 0o600 });
    await writeFileAtomic(file, '{"x":1}');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('readJsonFile returns undefined for missing files and fails clearly on bad JSON', async () => {
    const dir = await tmp();
    expect(await readJsonFile(join(dir, 'missing.json'))).toBeUndefined();
    await writeFile(join(dir, 'bad.json'), '{oops');
    await expect(readJsonFile(join(dir, 'bad.json'))).rejects.toMatchObject({ code: 'config_invalid' });
    await writeFile(join(dir, 'bom.json'), '\ufeff{"ok":true}');
    expect(await readJsonFile(join(dir, 'bom.json'))).toEqual({ ok: true });
  });
});

describe('processes', () => {
  const node = process.execPath;

  it('captures output and exit codes', async () => {
    const r = await spawnProcess(node, ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)']);
    expect(r).toMatchObject({ exitCode: 3, stdout: 'out', stderr: 'err', timedOut: false, cancelled: false });
  });

  it('passes stdin and bounds output', async () => {
    const echo = await spawnProcess(node, ['-e', 'process.stdin.pipe(process.stdout)'], { stdin: 'héllo' });
    expect(echo.stdout).toBe('héllo');
    const big = await spawnProcess(node, ['-e', 'process.stdout.write("x".repeat(100000))'], { maxOutputBytes: 1000 });
    expect(big.stdout.length).toBe(1000);
    expect(big.truncated).toBe(true);
  });

  it('times out and cancels', async () => {
    const t = await spawnProcess(node, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 200 });
    expect(t.timedOut).toBe(true);
    const c = new AbortController();
    const p = spawnProcess(node, ['-e', 'setInterval(() => {}, 1000)'], { signal: c.signal });
    setTimeout(() => c.abort(), 100);
    expect((await p).cancelled).toBe(true);
  });

  it('kills the whole process tree, including grandchildren', async () => {
    const script = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      process.stdout.write(String(g.pid) + '\\n');
      setInterval(() => {}, 1000);
    `;
    let grandchild = 0;
    const c = new AbortController();
    const result = spawnProcess(node, ['-e', script], {
      signal: c.signal,
      onStdout: (chunk) => {
        grandchild = Number.parseInt(chunk, 10);
        c.abort();
      },
    });
    const r = await result;
    expect(r.cancelled).toBe(true);
    expect(grandchild).toBeGreaterThan(0);
    const deadline = Date.now() + 5000;
    while (isAlive(grandchild) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
    expect(isAlive(grandchild)).toBe(false);
  });

  it('runs commands through the platform shell', async () => {
    const r = await runShellCommand('echo zest-shell-ok');
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('zest-shell-ok');
  });

  it('reports a missing executable as tool_failed', async () => {
    await expect(spawnProcess('definitely-not-a-real-binary-zest', [])).rejects.toMatchObject({ code: 'tool_failed' });
  });

  it('killTree on an exited pid is harmless', async () => {
    const r = await spawnProcess(node, ['-e', '0']);
    expect(r.exitCode).toBe(0);
    await expect(killTree(999_999, 10)).resolves.toBeUndefined();
  });
});
