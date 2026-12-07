import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { currentPlatformContext, resolveShell, sleep } from '@zest/core';
import { PermissionManager, type PermissionMode, type Prompter, type UserAnswer } from '@zest/permissions';
import { BackupStore, WorkspaceBoundary } from '@zest/workspace';
import { ToolEngine, defineTool, imageSize, toToolResultPart, workspaceTools, type AnyTool, type ToolExecution } from '@zest/tools';

let base: string;
let root: string;
let asked: string[];

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'zest-tools-')));
  root = path.join(base, 'app');
  await mkdir(path.join(root, 'src'), { recursive: true });
  asked = [];
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function engine(mode: PermissionMode, answer: UserAnswer = 'deny', extraTools: AnyTool[] = [], env: Record<string, string> = {}): Promise<ToolEngine> {
  const platform = currentPlatformContext();
  const workspace = await WorkspaceBoundary.open(root, { platform: platform.platform, homedir: base });
  const prompter: Prompter = async (p) => {
    asked.push(p.check.summary);
    return answer;
  };
  const permissions = new PermissionManager({
    policy: { mode, allowCommands: ['node --version'], denyCommands: ['format c:'], allowDomains: [], allowMcpTools: [] },
    prompter,
  });
  return new ToolEngine(
    [...workspaceTools(), ...extraTools],
    {
      workspace,
      platform: { ...platform, env: { ...platform.env, ...env } },
      shell: resolveShell(platform),
      backups: new BackupStore(path.join(root, '.zest', 'cache'), 'run_test'),
      scrubEnv: ['ZEST_TEST_SECRET'],
    },
    permissions,
    { maxModelChars: 2000 },
  );
}

let n = 0;
const call = (e: ToolEngine, name: string, input: unknown, signal = new AbortController().signal): Promise<ToolExecution> => e.execute({ id: `c${++n}`, name, input }, signal);
const text = (x: ToolExecution): string => x.modelContent.map((c) => (c.type === 'text' ? c.text : `[image ${c.label}]`)).join('\n');

describe('ToolEngine', () => {
  let runs = 0;
  const spy = defineTool({
    name: 'spy',
    description: 'test',
    readOnly: false,
    timeoutMs: 50,
    input: z.strictObject({ mode: z.enum(['ok', 'slow', 'bad-output', 'big', 'secret']) }),
    output: z.object({ value: z.string() }),
    async prepare() {
      return { checks: [{ effect: 'write' as const, summary: 'Spy writes', paths: [{ path: path.join(root, 'x'), inside: true }] }], state: undefined };
    },
    async run(input, _s, ctx) {
      runs++;
      if (input.mode === 'slow') await sleep(1000, ctx.signal);
      if (input.mode === 'bad-output') return { value: 42 } as unknown as { value: string };
      if (input.mode === 'big') return { value: 'x'.repeat(10_000) };
      if (input.mode === 'secret') return { value: 'token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' };
      return { value: 'done' };
    },
  });
  beforeEach(() => {
    runs = 0;
  });

  it('never runs a call with an unknown name, unparsable input or invalid input', async () => {
    const e = await engine('unrestricted', 'deny', [spy]);
    expect((await call(e, 'nope', {})).status).toBe('invalid');
    expect(text(await call(e, 'spy', '{"mode": "o'))).toMatch(/not valid JSON/);
    const bad = await call(e, 'spy', { mode: 'other' });
    expect(bad).toMatchObject({ status: 'invalid', error: { code: 'invalid_request' } });
    expect(toToolResultPart(bad)).toMatchObject({ isError: true });
    expect(runs).toBe(0);
  });

  it('never runs a call whose permission is denied, by policy or by the user', async () => {
    const readOnly = await engine('read-only', 'allow_once', [spy]);
    expect(await call(readOnly, 'spy', { mode: 'ok' })).toMatchObject({ status: 'denied', permissions: [{ allowed: false, via: 'policy' }] });
    const ask = await engine('ask', 'deny', [spy]);
    expect(await call(ask, 'spy', { mode: 'ok' })).toMatchObject({ status: 'denied', permissions: [{ allowed: false, via: 'user' }] });
    expect(runs).toBe(0);
    const allowed = await engine('ask', 'allow_once', [spy]);
    expect(await call(allowed, 'spy', { mode: 'ok' })).toMatchObject({ status: 'succeeded', output: { value: 'done' } });
    expect(runs).toBe(1);
  });

  it('enforces timeouts, cancellation and output schemas', async () => {
    const e = await engine('unrestricted', 'deny', [spy]);
    expect(await call(e, 'spy', { mode: 'slow' })).toMatchObject({ status: 'failed', error: { code: 'timeout' } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    const slowSpy = { ...spy, timeoutMs: 5000 };
    const e2 = await engine('unrestricted', 'deny', [slowSpy]);
    expect(await call(e2, 'spy', { mode: 'slow' }, controller.signal)).toMatchObject({ status: 'cancelled' });
    expect(await call(e, 'spy', { mode: 'bad-output' })).toMatchObject({ status: 'failed', error: { code: 'internal' } });
  });

  it('truncates and redacts what the model sees, keeping the full output', async () => {
    const e = await engine('unrestricted', 'deny', [spy]);
    const big = await call(e, 'spy', { mode: 'big' });
    expect(big.truncated).toBe(true);
    expect(text(big).length).toBeLessThan(2200);
    expect((big.output as { value: string }).value).toHaveLength(10_000);
    expect(text(await call(e, 'spy', { mode: 'secret' }))).not.toContain('abcdefghijklmnop');
  });

  it('publishes JSON Schema for every tool', async () => {
    const e = await engine('ask');
    const specs = e.specs();
    expect(specs.map((s) => s.name).sort()).toEqual(['edit_file', 'execute_command', 'inspect_design_tokens', 'inspect_project', 'list_directory', 'manage_assets', 'read_file', 'search_files', 'write_file']);
    for (const s of specs) {
      expect(s.inputSchema).not.toHaveProperty('$schema');
      expect(s.description.length).toBeGreaterThan(40);
    }
    expect(specs.find((s) => s.name === 'read_file')!.inputSchema).toMatchObject({ type: 'object', required: ['path'], additionalProperties: false });
    expect(e.isReadOnly('read_file')).toBe(true);
    expect(e.isReadOnly('write_file')).toBe(false);
  });
});

describe('file tools', () => {
  it('reads numbered lines with offset and limit, and asks before reading outside', async () => {
    await writeFile(path.join(root, 'src', 'a.ts'), 'one\ntwo\nthree\nfour\n');
    const e = await engine('ask');
    const r = await call(e, 'read_file', { path: 'src/a.ts', offset: 2, limit: 2 });
    expect(r.output).toMatchObject({ content: 'two\nthree', startLine: 2, endLine: 3, totalLines: 4, truncated: true });
    expect(text(r)).toContain('2\ttwo');
    expect(text(r)).toContain('Use offset 4 to continue');

    await writeFile(path.join(base, 'outside.txt'), 'x');
    expect(await call(e, 'read_file', { path: '../outside.txt' })).toMatchObject({ status: 'denied' });
    expect(asked).toEqual([`Read ${path.join(base, 'outside.txt')}`]);
    expect(await call(e, 'read_file', { path: 'missing.ts' })).toMatchObject({ status: 'failed', error: { code: 'not_found' } });
  });

  it('returns images as images and refuses other binaries', async () => {
    await writeFile(path.join(root, 'shot.png'), pngHeader(64, 32));
    await writeFile(path.join(root, 'blob.bin'), Buffer.from([1, 0, 2, 0]));
    const e = await engine('ask');
    const img = await call(e, 'read_file', { path: 'shot.png' });
    expect(img.modelContent[0]).toMatchObject({ type: 'image', source: { kind: 'base64', mediaType: 'image/png' } });
    expect(await call(e, 'read_file', { path: 'blob.bin' })).toMatchObject({ status: 'failed', error: { message: expect.stringContaining('binary') } });
  });

  it('writes files with a backup, and read-only mode leaves them alone', async () => {
    const e = await engine('workspace-auto');
    expect((await call(e, 'write_file', { path: 'src/new/page.html', content: '<h1>v1</h1>' })).output).toMatchObject({ created: true });
    const second = await call(e, 'write_file', { path: 'src/new/page.html', content: '<h1>v2</h1>' });
    expect(second.output).toMatchObject({ created: false, backupId: expect.stringMatching(/^bak_/) });
    const backups = JSON.parse(await readFile(path.join(root, '.zest', 'cache', 'backups', 'run_test', 'manifest.json'), 'utf8')) as Array<{ copy: string }>;
    expect(await readFile(backups[0]!.copy, 'utf8')).toBe('<h1>v1</h1>');

    const ro = await engine('read-only');
    expect(await call(ro, 'write_file', { path: 'src/new/page.html', content: 'gone' })).toMatchObject({ status: 'denied' });
    expect(await readFile(path.join(root, 'src', 'new', 'page.html'), 'utf8')).toBe('<h1>v2</h1>');
  });

  it('edits exactly, preserving CRLF and BOM, and writes nothing when an edit fails', async () => {
    const file = path.join(root, 'src', 'win.css');
    await writeFile(file, '﻿.a {\r\n  color: red;\r\n}\r\n.b {\r\n  color: red;\r\n}\r\n');
    const e = await engine('workspace-auto');
    const ambiguous = await call(e, 'edit_file', { path: 'src/win.css', edits: [{ oldText: 'color: red;', newText: 'color: green;' }] });
    expect(ambiguous).toMatchObject({ status: 'failed', error: { message: expect.stringContaining('occurs 2 times') } });

    const ok = await call(e, 'edit_file', {
      path: 'src/win.css',
      edits: [
        { oldText: '.a {\n  color: red;', newText: '.a {\n  color: var(--brand);\n  font-weight: 600;' },
        { oldText: 'red', newText: 'blue', replaceAll: true },
      ],
    });
    expect(ok.output).toMatchObject({ replacements: 2, changes: [{ line: 1, removedLines: 2, addedLines: 3 }, { line: 6 }] });
    expect(await readFile(file, 'utf8')).toBe('﻿.a {\r\n  color: var(--brand);\r\n  font-weight: 600;\r\n}\r\n.b {\r\n  color: blue;\r\n}\r\n');

    const before = await readFile(file, 'utf8');
    const partial = await call(e, 'edit_file', { path: 'src/win.css', edits: [{ oldText: '.b', newText: '.c' }, { oldText: 'missing', newText: 'x' }] });
    expect(partial).toMatchObject({ status: 'failed', error: { message: expect.stringContaining('Edit 2') } });
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it('lists and searches with ignore rules, and keeps listing inside the workspace', async () => {
    await writeFile(path.join(root, '.gitignore'), 'dist/\n');
    await writeFile(path.join(root, 'src', 'App.tsx'), 'export const App = () => null; // TODO hero\n');
    await mkdir(path.join(root, 'dist'));
    await writeFile(path.join(root, 'dist', 'App.js'), 'TODO hero');
    const e = await engine('ask');
    const list = await call(e, 'list_directory', { glob: ['**/*.tsx'] });
    expect(list.output).toMatchObject({ entries: [{ path: 'src/App.tsx', type: 'file' }], truncated: false });
    expect(await call(e, 'list_directory', { path: '..' })).toMatchObject({ status: 'failed', error: { code: 'workspace_boundary' } });
    const found = await call(e, 'search_files', { query: 'todo HERO' });
    expect(text(found)).toBe('src/App.tsx:1:35: export const App = () => null; // TODO hero');
  });

  it('inspects the project', async () => {
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'site', scripts: { dev: 'next dev' }, dependencies: { next: '16', react: '19' } }));
    const e = await engine('read-only');
    expect((await call(e, 'inspect_project', {})).output).toMatchObject({ name: 'site', frameworks: ['next', 'react'], devCommand: 'npm run dev', instructions: { present: false } });
  });
});

describe('inspect_design_tokens', () => {
  it('reads tokens, and saving asks for the write', async () => {
    await writeFile(path.join(root, 'src', 'theme.css'), ':root {\n  --color-brand: #9be15d;\n  --radius-card: 10px;\n}\n');
    const ro = await engine('read-only');
    const r = await call(ro, 'inspect_design_tokens', {});
    expect(r.output).toMatchObject({ counts: { color: 1, radius: 1 }, sources: ['src/theme.css'] });
    expect(text(r)).toContain('--color-brand: #9be15d  [:root · src/theme.css:2]');
    expect(await call(ro, 'inspect_design_tokens', { save: true })).toMatchObject({ status: 'denied' });

    const auto = await engine('workspace-auto');
    expect((await call(auto, 'inspect_design_tokens', { category: 'color', save: true })).output).toMatchObject({ tokens: [{ name: '--color-brand' }], savedTo: '.zest/design-tokens.json' });
    expect(JSON.parse(await readFile(path.join(root, '.zest', 'design-tokens.json'), 'utf8')).tokens).toHaveLength(2);
  });
});

describe('execute_command', () => {
  it('runs through the platform shell without Zest credentials in the environment', async () => {
    const e = await engine('unrestricted', 'deny', [], { ZEST_TEST_SECRET: 'hunter2', ZEST_TEST_VISIBLE: 'yes' });
    const r = await call(e, 'execute_command', {
      command: 'node -e "console.log(process.env.ZEST_TEST_SECRET || \'scrubbed\', process.env.ZEST_TEST_VISIBLE); process.exit(3)"',
    });
    expect(r.status).toBe('succeeded');
    expect(r.output).toMatchObject({ exitCode: 3, timedOut: false });
    expect((r.output as { stdout: string }).stdout.trim()).toBe('scrubbed yes');
    expect(text(r)).toContain('exit code 3');
  }, 30_000);

  it('follows the permission rules: allow-list, deny list, chaining, read-only', async () => {
    const auto = await engine('workspace-auto');
    expect((await call(auto, 'execute_command', { command: 'node --version' })).status).toBe('succeeded');
    expect(await call(auto, 'execute_command', { command: 'node --version && node --version' })).toMatchObject({ status: 'denied' });
    expect(asked).toEqual(['Run `node --version && node --version`']);
    const all = await engine('unrestricted');
    expect(await call(all, 'execute_command', { command: 'format C: /q' })).toMatchObject({ status: 'denied', error: { message: expect.stringContaining('deny rule') } });
    const ro = await engine('read-only');
    expect(await call(ro, 'execute_command', { command: 'node --version' })).toMatchObject({ status: 'denied' });
    expect(await call(all, 'execute_command', { command: 'node --version', cwd: '..' })).toMatchObject({ status: 'failed', error: { code: 'workspace_boundary' } });
  }, 30_000);

  it('kills a command that runs past its timeout', async () => {
    const e = await engine('unrestricted');
    const r = await call(e, 'execute_command', { command: 'node -e "setTimeout(() => {}, 60000)"', timeoutMs: 1000 });
    expect(r.output).toMatchObject({ timedOut: true });
    expect(text(r)).toContain('timed out');
  }, 30_000);
});

describe('manage_assets', () => {
  it('lists assets with dimensions', async () => {
    await mkdir(path.join(root, 'public'), { recursive: true });
    await writeFile(path.join(root, 'public', 'hero.png'), pngHeader(1600, 900));
    await writeFile(path.join(root, 'public', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"></svg>');
    const e = await engine('read-only');
    expect((await call(e, 'manage_assets', { action: 'list' })).output).toEqual({
      action: 'list',
      assets: [
        { path: 'public/hero.png', bytes: 24, width: 1600, height: 900, format: 'png' },
        { path: 'public/logo.svg', bytes: 67, width: 120, height: 40, format: 'svg' },
      ],
      truncated: false,
    });
  });

  it('downloads images after asking for the network and the write, and rejects non-assets', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/hero.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(pngHeader(300, 200));
      } else {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>');
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const e = await engine('ask', 'allow_once');
      const r = await call(e, 'manage_assets', { action: 'download', url: `${url}/hero.png`, to: 'public/img/hero.png' });
      expect(r.output).toMatchObject({ action: 'download', asset: { path: 'public/img/hero.png', width: 300, height: 200 }, contentType: 'image/png' });
      expect(asked).toEqual([`Download ${url}/hero.png`, 'Save it as public/img/hero.png']);
      expect(await call(e, 'manage_assets', { action: 'download', url: `${url}/page`, to: 'public/x.png' })).toMatchObject({ status: 'failed', error: { message: expect.stringContaining('text/html') } });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('asks every time before deleting, and keeps a backup', async () => {
    await writeFile(path.join(root, 'old.png'), pngHeader(1, 1));
    const auto = await engine('workspace-auto', 'deny');
    expect(await call(auto, 'manage_assets', { action: 'delete', path: 'old.png' })).toMatchObject({ status: 'denied' });
    const yes = await engine('workspace-auto', 'allow_session');
    expect(await call(yes, 'manage_assets', { action: 'delete', path: 'old.png' })).toMatchObject({ status: 'succeeded', output: { backupId: expect.any(String) } });
    expect(asked).toHaveLength(2);
  });

  it('reads image sizes from headers', () => {
    expect(imageSize(pngHeader(10, 20))).toEqual({ width: 10, height: 20, format: 'png' });
    expect(imageSize(Buffer.from('GIF89a\x05\x00\x07\x00', 'latin1'))).toEqual({ width: 5, height: 7, format: 'gif' });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x02, 0x58, 0x03]);
    expect(imageSize(jpeg)).toEqual({ width: 600, height: 300, format: 'jpeg' });
    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'ascii');
    webp.write('WEBPVP8X', 8, 'ascii');
    webp.writeUIntLE(799, 24, 3);
    webp.writeUIntLE(599, 27, 3);
    expect(imageSize(webp)).toEqual({ width: 800, height: 600, format: 'webp' });
    expect(imageSize(Buffer.from('<svg width="24px" height="16"></svg>'))).toEqual({ width: 24, height: 16, format: 'svg' });
    expect(imageSize(Buffer.from('plain text'))).toBeUndefined();
  });
});

function pngHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(24);
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(0x0d0a1a0a, 4);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

