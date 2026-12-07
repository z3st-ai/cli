import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RuntimeEvent } from '@zest/agent';
import { currentPlatformContext, detectTerminal, type PlatformContext } from '@zest/core';
import type { UserAnswer } from '@zest/permissions';
import { ZestApp, createTheme, type OutputBlock, type Turn } from '@zest/tui';
import { loadBase, main, type CliIO } from '../src/index.js';
import { InteractiveController } from '../src/interactive.js';
import { canRunInteractive } from '../src/interactive-check.js';
import { startChatFixture, type ChatFixture, type ChatFixtureTurn } from '../../../tests/fixtures/chat-fixture-server.js';

const platform = currentPlatformContext().platform;
// eslint-disable-next-line no-control-regex
const strip = (s: string | undefined): string => (s ?? '').replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '');
const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

function fakeIO(cwd: string, env: Record<string, string | undefined>, tty = false): CliIO & { out(): string } {
  let out = '';
  const ctx: PlatformContext = { platform, env, homedir: env.HOME ?? cwd };
  const term = detectTerminal(ctx, { stdoutIsTTY: tty, stdinIsTTY: tty, columns: 100, rows: 40 });
  const stdin = new PassThrough();
  stdin.end();
  Object.defineProperty(stdin, 'isTTY', { value: tty });
  return {
    stdout: { write: (s: string) => void (out += s), isTTY: tty },
    stderr: { write: () => undefined, isTTY: tty },
    stdin,
    ctx,
    cwd,
    stdoutTerminal: term,
    stderrTerminal: term,
    onInterrupt: () => () => undefined,
    forceExit(code) {
      throw new Error(`forceExit ${code}`);
    },
    out: () => out,
  };
}

let dir: string;
let project: string;
let env: Record<string, string | undefined>;
let chat: ChatFixture | undefined;
let controller: InteractiveController | undefined;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'zest-tui-')));
  project = path.join(dir, 'project');
  await mkdir(path.join(project, '.git'), { recursive: true });
  await mkdir(path.join(project, 'src', 'components'), { recursive: true });
  await writeFile(path.join(project, 'README.md'), '# Project\n');
  await writeFile(path.join(project, 'src', 'app.tsx'), 'export {};\n');
  await writeFile(path.join(project, '.env'), 'SECRET=1\n');
  env = { PATH: process.env.PATH, HOME: path.join(dir, 'home'), ZEST_HOME: path.join(dir, 'zest-home'), ZEST_CREDENTIAL_STORE: 'none', NO_COLOR: '1' };
});

afterEach(async () => {
  await controller?.close();
  controller = undefined;
  await chat?.close();
  chat = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function open(turns: ChatFixtureTurn[], extra: Record<string, unknown> = {}): Promise<InteractiveController> {
  chat = await startChatFixture({ turns });
  await mkdir(env.ZEST_HOME!, { recursive: true });
  await writeFile(
    path.join(env.ZEST_HOME!, 'config.json'),
    JSON.stringify({
      providers: { local: { type: 'openai-compatible', baseUrl: chat.baseUrl, models: { 'scripted-1': { toolCalling: true, contextWindow: 64_000, maxOutputTokens: 4000 } } } },
      models: { orchestration: 'local/scripted-1', design: 'none' },
      ...extra,
    }),
  );
  const base = await loadBase(fakeIO(project, env), {});
  controller = await InteractiveController.open(base, { historyFile: path.join(dir, 'history.jsonl') });
  return controller;
}

/** A request as the interface would run it, answering permission questions with `answer`. */
function turnOf(answer: UserAnswer = 'deny'): { turn: Turn; events: RuntimeEvent[]; blocks: OutputBlock[]; text(): string } {
  const events: RuntimeEvent[] = [];
  const blocks: OutputBlock[] = [];
  const turn: Turn = {
    emit: (e) => {
      events.push(e);
      if (e.type === 'permission_request') e.respond(answer);
    },
    print: (b) => blocks.push(b),
    signal: new AbortController().signal,
  };
  return { turn, events, blocks, text: () => blocks.map((b) => ('text' in b ? `${b.text}${'hint' in b && b.hint ? `\n${b.hint}` : ''}` : '')).join('\n') };
}

describe('when bare zest opens the interface', () => {
  it('only on a terminal, without --json or --non-interactive, and otherwise prints help', async () => {
    const io = fakeIO(project, env, true);
    expect(canRunInteractive(io, {})).toBe(true);
    expect(canRunInteractive(io, { json: true })).toBe(false);
    expect(canRunInteractive(io, { nonInteractive: true })).toBe(false);
    expect(canRunInteractive(fakeIO(project, { ...env, CI: 'true' }, true), {})).toBe(false);
    const piped = fakeIO(project, env, false);
    expect(await main([], piped)).toBe(0);
    expect(piped.out()).toContain('Usage: zest');
    // Global options alone also mean "the interface"; without a terminal, help again.
    const globalsOnly = fakeIO(project, env, false);
    expect(await main(['--cwd', '.', '--permission-mode', 'ask'], globalsOnly)).toBe(0);
    expect(globalsOnly.out()).toContain('Usage: zest');
  });
});

describe('the interactive controller', () => {
  it('shows the startup screen and status, completes paths inside the workspace only, and keeps history per workspace', async () => {
    const c = await open([]);
    const info = c.startup();
    expect(info.rows).toEqual(expect.arrayContaining([['Model', 'local/scripted-1'], ['Mode', 'Agent'], ['Permissions', 'ask']]));
    expect(info.rows.find(([l]) => l === 'Workspace')?.[1]).toBeTruthy();
    expect(c.status()).toMatchObject({ model: 'local/scripted-1', mode: 'agent', permissions: 'ask' });

    expect(await c.completePath('')).toEqual(['src/', 'README.md']);
    expect(await c.completePath('src/')).toEqual(['src/components/', 'src/app.tsx']);
    expect(await c.completePath('.e')).toEqual(['.env']);
    expect(await c.completePath('../')).toEqual([]);

    await c.history.add('first request');
    await c.history.add('second request');
    // Another workspace's entries are not offered here.
    await writeFile(path.join(dir, 'history.jsonl'), `${await readFile(path.join(dir, 'history.jsonl'), 'utf8')}${JSON.stringify({ root: '/elsewhere', text: 'other' })}\n`);
    expect(await c.history.load()).toEqual(['first request', 'second request']);
    expect(c.commands().map((x) => x.name)).toEqual(
      expect.arrayContaining(['design', 'critique', 'refine', 'preview', 'screenshot', 'tokens', 'model', 'mode', 'context', 'permissions', 'status', 'compact', 'new', 'resume', 'sessions', 'export', 'mcp', 'settings']),
    );
  });

  it('moves an "auto" design role with /model, and offers generate_design once a design model appears', async () => {
    // No model at all: no orchestration, no design, no generate_design.
    await mkdir(env.ZEST_HOME!, { recursive: true });
    await writeFile(path.join(env.ZEST_HOME!, 'config.json'), JSON.stringify({ models: { orchestration: 'none', design: 'auto' } }));
    controller = await InteractiveController.open(await loadBase(fakeIO(project, env), {}), { historyFile: path.join(dir, 'history.jsonl') });
    const c = controller;
    expect(c.run.roles.design).toBeUndefined();
    expect(c.run.engine.has('generate_design')).toBe(false);
    // A local server needs no key; the design role follows the new orchestration model.
    await c.command('model', 'ollama/first-model', turnOf().turn);
    expect(c.run.roles.design?.model).toBe('first-model');
    expect(c.run.engine.has('generate_design')).toBe(true);
    await c.command('model', 'ollama/second-model', turnOf().turn);
    expect(c.run.roles.design).toMatchObject({ provider: 'ollama', model: 'second-model' });
  });

  it('continues one session across requests, switches sessions, compacts, exports and changes modes', async () => {
    const c = await open([
      { text: 'Writing the styles.', calls: [{ name: 'write_file', arguments: { path: 'src/hero.css', content: '.hero { padding: 32px; }\n' } }] },
      { text: 'Added src/hero.css.' },
      { text: 'Still the same session.' },
      { text: 'The user asked for hero spacing; src/hero.css was added.' },
      { text: 'A new session.' },
    ]);
    // Agent request: the permission question is a runtime event, answered by the interface.
    const first = turnOf('allow_once');
    await c.submit('Give the hero more room, see @README.md', first.turn);
    expect(first.events.some((e) => e.type === 'permission_request')).toBe(true);
    expect(first.events.find((e) => e.type === 'run_finished')).toMatchObject({ status: 'completed' });
    expect(await readFile(path.join(project, 'src', 'hero.css'), 'utf8')).toContain('32px');
    const sessionId = c.session?.id;
    expect(sessionId).toBeTruthy();
    // The mention is resolved to a workspace file for the model.
    expect(JSON.stringify(chat!.requests[0])).toContain('Files the user mentioned: `README.md`');
    expect(c.status().tokens).toBeGreaterThan(0);

    // A plain follow-up continues the same session.
    const second = turnOf();
    await c.submit('Anything else?', second.turn);
    expect(c.session?.id).toBe(sessionId);
    expect(JSON.stringify(chat!.requests[2])).toContain('Give the hero more room');

    const context = turnOf();
    await c.command('context', '', context.turn);
    expect(context.text()).toMatch(/About [\d,]+ tokens of 64,000/);

    const compact = turnOf();
    await c.command('compact', '', compact.turn);
    expect(compact.events.find((e) => e.type === 'compacted')).toBeTruthy();
    expect(JSON.stringify(chat!.requests[3])).toContain('<transcript>');

    const exported = turnOf();
    await c.command('export', 'md', exported.turn);
    const file = path.join(project, '.zest', 'artifacts', 'sessions', `${sessionId}.md`);
    expect(await readFile(file, 'utf8')).toContain('Give the hero more room');

    const perms = turnOf();
    await c.command('permissions', 'workspace-auto', perms.turn);
    expect(c.run.permissions.policy.mode).toBe('workspace-auto');
    const shown = turnOf();
    await c.command('permissions', '', shown.turn);
    expect(shown.text()).toContain('workspace-auto');
    await expect(c.command('permissions', 'everything', turnOf().turn)).rejects.toThrow(/Unknown permission mode/);

    await c.command('new', '', turnOf().turn);
    expect(c.session).toBeUndefined();
    const fresh = turnOf();
    await c.submit('Start over', fresh.turn);
    expect(c.session?.id).not.toBe(sessionId);

    const list = turnOf();
    await c.command('sessions', '', list.turn);
    expect(list.text()).toContain(sessionId!);
    const resumed = turnOf();
    await c.command('resume', sessionId!.slice(0, 12), resumed.turn);
    expect(c.session?.id).toBe(sessionId);
    expect(resumed.text()).toContain('Resumed');
    expect(resumed.text()).toContain('Anything else?');

    const mode = turnOf();
    await c.command('mode', 'pipeline', mode.turn);
    expect(mode.text()).toContain('There is no design model');
    expect(c.status().mode).toBe('pipeline (fixed)');
    await expect(c.command('mode', 'turbo', turnOf().turn)).rejects.toThrow(/Unknown mode/);

    const models = turnOf();
    await c.command('model', '', models.turn);
    expect(models.text()).toContain('local/scripted-1');
    await expect(c.command('model', 'nowhere/x', turnOf().turn)).rejects.toThrow(/not configured/);

    const status = turnOf();
    await c.command('status', '', status.turn);
    expect(status.text()).toContain(project);
    const settings = turnOf();
    await c.command('settings', '', settings.turn);
    expect(settings.text()).toContain('config.json');
    const mcp = turnOf();
    await c.command('mcp', '', mcp.turn);
    expect(mcp.text()).toContain('No MCP servers are configured.');
    await expect(c.command('tokens', 'flavours', turnOf().turn)).rejects.toThrow(/Unknown token category/);
    const tokens = turnOf();
    await c.command('tokens', '', tokens.turn);
    expect(tokens.text()).toContain('No design tokens found.');
  });

  it('runs a scripted session in the real interface: request, permission prompt, streaming answer, slash commands, exit', async () => {
    const c = await open([
      { text: 'Writing it now.', calls: [{ name: 'write_file', arguments: { path: 'src/hero.css', content: '.hero { padding: 40px; }\n' } }] },
      { text: '## Done\n\nThe hero has **more room** now.' },
    ]);
    let exited = false;
    const theme = createTheme({ color: false, unicode: true });
    const app = render(<ZestApp controller={c} theme={theme} width={100} onExit={() => (exited = true)} />);
    await tick(60);
    let frame = strip(app.lastFrame());
    expect(frame).toContain('zest. v');
    expect(frame).toMatch(/Model\s+local\/scripted-1/);

    for (const ch of 'Give the hero more room') app.stdin.write(ch);
    await tick(30);
    app.stdin.write('\r');
    // Wait for the permission question.
    for (let i = 0; i < 100 && !strip(app.lastFrame()).includes('! Permission'); i++) await tick(30);
    frame = strip(app.lastFrame());
    expect(frame).toContain('! Permission  write_file');
    app.stdin.write('y');
    for (let i = 0; i < 100 && !strip(app.frames.join('\n')).includes('── Done'); i++) await tick(30);
    const all = strip(app.frames.join('\n'));
    expect(all).toContain('Allowed once');
    expect(all).toContain('✓ write_file  src/hero.css');
    expect(all).toContain('The hero has more room now.');
    expect(await readFile(path.join(project, 'src', 'hero.css'), 'utf8')).toContain('40px');

    for (const ch of '/sessions') app.stdin.write(ch);
    await tick(40);
    app.stdin.write('\r');
    await tick(150);
    expect(strip(app.frames.join('\n'))).toContain(c.session!.id);

    for (const ch of '/exit') app.stdin.write(ch);
    await tick(40);
    app.stdin.write('\u001B');
    await tick(20);
    app.stdin.write('\r');
    for (let i = 0; i < 50 && !exited; i++) await tick(30);
    expect(exited).toBe(true);
    app.unmount();
    controller = undefined; // closed by /exit
  });
});
