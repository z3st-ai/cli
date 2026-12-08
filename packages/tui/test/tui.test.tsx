import { Box } from 'ink';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeEvent } from '@zest/agent';
import type { UserAnswer } from '@zest/permissions';
import {
  Banner,
  CodeBlock,
  InputBox,
  ItemView,
  LiveView,
  Markdown,
  PermissionPrompt,
  StatusLine,
  Suggestions,
  ToolLine,
  TranscriptModel,
  ZestApp,
  createTheme,
  editor as ed,
  highlight,
  parseCommand,
  reasoningLine,
  suggest,
  type SlashCommand,
  type StartupInfo,
  type Turn,
  type TuiController,
} from '@zest/tui';

const plain = createTheme({ color: false, unicode: true });
const ascii = createTheme({ color: false, unicode: false });
const colored = createTheme({ color: true, unicode: true });

// ESC sequences in ink-testing-library frames: strip them to compare text.
// eslint-disable-next-line no-control-regex
const strip = (s: string | undefined): string => (s ?? '').replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '');
const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

const KEYS = { enter: '\r', esc: '\u001B', up: '\u001B[A', down: '\u001B[B', left: '\u001B[D', tab: '\t', ctrlC: '\u0003', ctrlJ: '\n', ctrlO: '\u000F', ctrlD: '\u0004', backspace: '\u007F' };

afterEach(() => {
  // ink-testing-library keeps instances; unmounting happens per test.
});

describe('editor and history', () => {
  it('inserts, deletes and moves by character, word and line', () => {
    let s = ed.insert(ed.EMPTY, 'hello world');
    s = ed.left(ed.left(s));
    expect(s.cursor).toBe(9);
    s = ed.insert(s, 'X');
    expect(s.text).toBe('hello worXld');
    s = ed.deleteWordBackward(s);
    expect(s.text).toBe('hello ld');
    s = ed.lineStart(s);
    expect(s.cursor).toBe(0);
    s = ed.deleteToLineEnd(s);
    expect(s.text).toBe('');
    // Surrogate pairs are one character.
    s = ed.backspace(ed.insert(ed.EMPTY, 'a😀'));
    expect(s.text).toBe('a');
    // Windows line endings in pastes become \n.
    expect(ed.insert(ed.EMPTY, 'a\r\nb\rc').text).toBe('a\nb\nc');
  });

  it('moves between lines keeping the column', () => {
    let s = ed.set('first line\nsecond\nthird line');
    expect(ed.position(s)).toMatchObject({ line: 2, lines: 3 });
    s = ed.up(s);
    expect(ed.position(s)).toMatchObject({ line: 1, column: 6 });
    s = ed.up(s);
    expect(ed.position(s)).toMatchObject({ line: 0, column: 6 });
    expect(ed.up(s)).toEqual(s);
  });

  it('walks history and keeps the draft', () => {
    const h = new ed.History(['one', 'two']);
    expect(h.previous('draft')).toBe('two');
    expect(h.previous('two')).toBe('one');
    expect(h.previous('one')).toBeUndefined();
    expect(h.next()).toBe('two');
    expect(h.next()).toBe('draft');
    expect(h.next()).toBeUndefined();
    h.add('two');
    expect(h.entries).toEqual(['one', 'two']);
    h.add('three');
    expect(h.entries).toEqual(['one', 'two', 'three']);
  });
});

const COMMANDS: SlashCommand[] = [
  { name: 'critique', description: 'render and check a page', args: '[target]', complete: () => ['designs/home.html', 'designs/pricing.html'] },
  { name: 'compact', description: 'compact the context' },
  { name: 'mode', description: 'agent or pipeline', args: '[mode]', complete: () => ['auto', 'agent', 'pipeline'] },
  { name: 'help', description: 'help' },
];

describe('autocomplete', () => {
  const sources = { commands: COMMANDS, paths: async (p: string) => ['src/', 'src/app.tsx', 'styles.css'].filter((x) => x.startsWith(p)) };

  it('suggests slash commands by prefix, then by substring', async () => {
    const s = await suggest('/c', 2, sources);
    expect(s.map((x) => x.label)).toEqual(['/critique [target]', '/compact']);
    expect(s[0]).toMatchObject({ value: '/critique ', runnable: false });
    expect(s[1]).toMatchObject({ value: '/compact', runnable: true });
    expect((await suggest('/act', 4, sources)).map((x) => x.label)).toEqual(['/compact']);
    // A single letter matches by prefix only.
    expect((await suggest('/o', 2, sources)).map((x) => x.label)).toEqual([]);
  });

  it("suggests a command's arguments and workspace paths after @", async () => {
    expect((await suggest('/mode p', 7, sources)).map((x) => x.value)).toEqual(['pipeline']);
    expect((await suggest('/critique designs/p', 19, sources)).map((x) => x.value)).toEqual(['designs/pricing.html']);
    const paths = await suggest('look at @src/a', 14, sources);
    expect(paths).toEqual([{ value: '@src/app.tsx ', label: '@src/app.tsx', from: 8, to: 14 }]);
    expect(await suggest('plain words', 11, sources)).toEqual([]);
  });

  it('parses slash commands', () => {
    expect(parseCommand('/critique  designs/x.html ')).toEqual({ name: 'critique', args: 'designs/x.html' });
    expect(parseCommand('/HELP')).toEqual({ name: 'help', args: '' });
    expect(parseCommand('not /a command')).toBeUndefined();
  });
});

describe('syntax highlighting', () => {
  it('splits code into typed segments per line', () => {
    const lines = highlight('const a = "x"; // note\nreturn 42;', 'ts');
    expect(lines).toHaveLength(2);
    expect(lines[0]!.map((s) => [s.type, s.text]).filter(([t]) => t !== 'plain')).toEqual([
      ['keyword', 'const'],
      ['string', '"x"'],
      ['comment', '// note'],
    ]);
    expect(lines[1]!.find((s) => s.type === 'number')?.text).toBe('42');
    // A keyword inside an identifier is not a keyword.
    expect(highlight('constant', 'js')[0]).toEqual([{ text: 'constant', type: 'plain' }]);
    expect(highlight('.hero { color: #84cc16; padding: 2rem; }', 'css')[0]!.filter((s) => s.type !== 'plain').map((s) => s.type)).toEqual(['tag', 'property', 'number', 'property', 'number']);
    expect(highlight('<a href="/x">', 'html')[0]!.map((s) => s.type)).toEqual(['tag', 'plain', 'attribute', 'plain', 'string', 'tag']);
    expect(highlight('/* a\nb */ x', 'css').map((l) => l[0]?.type)).toEqual(['comment', 'comment']);
    expect(highlight('anything', 'brainfuck')).toEqual([[{ text: 'anything', type: 'plain' }]]);
  });
});

describe('components', () => {
  const info: StartupInfo = {
    version: '0.1.0',
    tagline: 'The design-native agent harness.',
    rows: [
      ['Model', 'Juice-1'],
      ['Workspace', '~/projects/website'],
      ['Renderer', 'Chromium'],
      ['Mode', 'Design'],
    ],
    notes: ['No orchestration model: requests run as the design pipeline.'],
    placeholder: 'Describe what you want to design...',
  };

  it('renders the startup screen', () => {
    const { lastFrame, unmount } = render(<Banner info={info} theme={plain} />);
    const frame = strip(lastFrame());
    expect(frame).toContain('zest. v0.1.0');
    expect(frame).toContain('The design-native agent harness.');
    expect(frame).toMatch(/Model\s+Juice-1/);
    expect(frame).toMatch(/Workspace\s+~\/projects\/website/);
    expect(frame).toMatch(/Renderer\s+Chromium/);
    expect(frame).toContain('! No orchestration model');
    unmount();
  });

  it('renders markdown: headings, emphasis, code spans, lists, tables, quotes and highlighted code', () => {
    const md = ['# Plan', '', 'Use **bold** and `tokens.css`.', '', '- first', '- second', '  1. nested', '', '| a | b |', '|---|--:|', '| x | 10 |', '', '> quoted', '', '```css', '.a { color: red; }', '```'].join('\n');
    const { lastFrame, unmount } = render(<Markdown text={md} theme={plain} width={60} />);
    const frame = strip(lastFrame());
    expect(frame).toContain('Plan');
    expect(frame).toContain('Use bold and `tokens.css`.');
    expect(frame).toContain('• first');
    expect(frame).toContain('1. nested');
    expect(frame).toMatch(/a\s+b\n─+\s+─+\nx\s+10/);
    expect(frame).toContain('│ quoted');
    expect(frame).toContain('  .a { color: red; }');
    unmount();
    // Colors come from the theme (whether escape codes are written is up to the terminal's color support).
    expect(colored.code('keyword')).toBe('#93C5FD');
    expect(plain.code('keyword')).toBeUndefined();
    const c = render(<CodeBlock code="const a = 1" lang="ts" theme={colored} />);
    expect(strip(c.lastFrame())).toBe('  const a = 1');
    c.unmount();
  });

  it('falls back to rows for a table wider than the terminal', () => {
    const md = '| Name | Description |\n|---|---|\n| hero | A very long description that cannot fit in a narrow terminal at all |';
    const { lastFrame, unmount } = render(<Markdown text={md} theme={plain} width={30} />);
    expect(strip(lastFrame())).toContain('Name: hero');
    unmount();
  });

  it('collapses tool output and shows why a call failed', () => {
    const ok = { callId: 'c1', name: 'read_file', detail: 'README.md', status: 'succeeded' as const, durationMs: 12, output: 'l1\nl2\nl3\nl4\nl5', startedAt: 0 };
    let r = render(<ToolLine tool={ok} theme={plain} expanded={false} />);
    let frame = strip(r.lastFrame());
    expect(frame).toContain('✓ read_file  README.md  12ms');
    expect(frame).toContain('│ l3');
    expect(frame).not.toContain('l4');
    expect(frame).toContain('2 more lines');
    r.unmount();
    r = render(<ToolLine tool={ok} theme={plain} expanded />);
    expect(strip(r.lastFrame())).toContain('│ l5');
    r.unmount();
    const denied = { ...ok, status: 'denied' as const, output: '', error: { code: 'permission_denied', message: 'Permission denied: writes need approval.', hint: 'Ask the user.' } };
    r = render(<ToolLine tool={denied} theme={ascii} expanded={false} />);
    frame = strip(r.lastFrame());
    expect(frame).toContain('! read_file  README.md  12ms  denied');
    expect(frame).toContain('| Permission denied: writes need approval.');
    r.unmount();
  });

  it('renders each transcript item kind', () => {
    const items = [
      { id: 1, kind: 'user' as const, text: 'Make the hero larger' },
      { id: 2, kind: 'notice' as const, level: 'error' as const, text: 'Failed.', hint: 'Try again.' },
      { id: 3, kind: 'step' as const, level: 'success' as const, text: 'Wrote designs/a.html' },
      { id: 4, kind: 'summary' as const, text: 'Done · 1.2s' },
      { id: 5, kind: 'block' as const, text: '**done**', markdown: true },
    ];
    const { lastFrame, unmount } = render(
      <Box flexDirection="column">
        {items.map((item) => (
          <ItemView key={item.id} item={item} theme={plain} width={80} />
        ))}
      </Box>,
    );
    const frame = strip(lastFrame());
    expect(frame).toContain('› Make the hero larger');
    expect(frame).toContain('✗ Failed.');
    expect(frame).toContain('Try again.');
    expect(frame).toContain('✓ Wrote designs/a.html');
    expect(frame).toContain('── Done · 1.2s');
    expect(frame).toContain('done');
    unmount();
  });

  it('shows the permission question with the session option only when it is offered', () => {
    const prompt = { check: { tool: 'write_file', effect: 'write' as const, summary: 'Write src/a.css' }, reason: 'Writes a file.', grant: { kind: 'write-workspace' as const } };
    let r = render(<PermissionPrompt prompt={prompt} selected={1} theme={plain} />);
    let frame = strip(r.lastFrame());
    expect(frame).toContain('! Permission  write_file');
    expect(frame).toContain('Write src/a.css');
    expect(frame).toContain('Allow once (y)');
    expect(frame).toContain('› Allow for this session (a)');
    r.unmount();
    r = render(<PermissionPrompt prompt={{ check: { tool: 'execute_command', effect: 'execute', summary: 'Run a command', command: 'npm test' }, reason: 'Runs a command.' }} selected={0} theme={plain} />);
    frame = strip(r.lastFrame());
    expect(frame).not.toContain('session');
    expect(frame).toContain('$ npm test');
    r.unmount();
  });

  it('draws the input with its cursor, the suggestions and a status line that fits the width', () => {
    let r = render(<InputBox editor={ed.set('line one\nline two')} theme={plain} placeholder="Describe…" active width={40} />);
    const frame = strip(r.lastFrame());
    expect(frame).toContain('› line one');
    expect(frame).toContain('  line two');
    r.unmount();
    r = render(<InputBox editor={ed.EMPTY} theme={plain} placeholder="Describe what you want to design..." active width={40} />);
    expect(strip(r.lastFrame())).toContain('Describe what you want to design...');
    r.unmount();
    r = render(<Suggestions items={[{ value: '/critique ', label: '/critique [target]', description: 'render and check', from: 0, to: 2 }]} selected={0} theme={plain} width={80} />);
    expect(strip(r.lastFrame())).toMatch(/\/critique \[target\]\s+render and check/);
    r.unmount();
    const status = { model: 'anthropic/claude-opus-5-5', mode: 'agent', permissions: 'ask', tokens: 12_345, costUsd: 0.0123 };
    r = render(<StatusLine status={status} live={undefined} theme={plain} width={140} tick={0} />);
    expect(strip(r.lastFrame())).toContain('anthropic/claude-opus-5-5 · agent · ask · 12.3k tokens · $0.012');
    r.unmount();
    r = render(<StatusLine status={status} live={undefined} theme={plain} width={70} tick={0} />);
    const narrow = strip(r.lastFrame());
    expect(narrow).toContain('anthropic/claude-opus-5-5');
    expect(narrow).not.toContain('tokens');
    r.unmount();
  });
});

describe('transcript model', () => {
  it('shows the reasoning summary live (ui.showReasoning) until the answer streams, and a still mark with reduced motion', () => {
    const m = new TranscriptModel();
    m.begin(0);
    m.apply({ type: 'reasoning_delta', text: 'Reading the brief.\nChecking the tokens' }, 0);
    expect(m.live?.reasoning).toContain('Checking the tokens');
    const live = m.live!;
    let r = render(<LiveView live={live} theme={plain} width={80} tick={0} />);
    expect(strip(r.lastFrame())).toContain('Checking the tokens');
    expect(strip(r.lastFrame())).not.toContain('Reading the brief');
    r.unmount();
    const hidden = createTheme({ color: false, unicode: true, showReasoning: false });
    r = render(<LiveView live={live} theme={hidden} width={80} tick={0} />);
    expect(strip(r.lastFrame())).not.toContain('Checking');
    r.unmount();
    m.apply({ type: 'text_delta', text: 'Here is the plan' }, 0);
    r = render(<LiveView live={m.live!} theme={plain} width={80} tick={0} />);
    expect(strip(r.lastFrame())).not.toContain('Checking');
    r.unmount();
    m.apply({ type: 'assistant_message', message: { role: 'assistant', content: [{ type: 'text', text: 'Here is the plan.' }] }, stopReason: 'end_turn', usage: {}, model: 'y' }, 0);
    expect(m.live?.reasoning).toBeUndefined();
    expect(reasoningLine(' \n first \n\n last \n')).toBe('last');
    expect(reasoningLine(undefined)).toBeUndefined();

    expect(createTheme({ color: false, unicode: true, reducedMotion: true }).g.spinner).toHaveLength(1);
    expect(plain.g.spinner.length).toBeGreaterThan(1);
    expect(plain.reducedMotion).toBe(false);
  });

  it('turns runtime events into final items and a live view', () => {
    const m = new TranscriptModel();
    m.begin(0);
    m.apply({ type: 'run_started', sessionId: 's', mode: 'agent', model: 'x/y' }, 0);
    m.apply({ type: 'phase', phase: 'inspect' }, 0);
    m.apply({ type: 'text_delta', text: 'Look' }, 0);
    expect(m.live).toMatchObject({ streaming: 'Look', phase: 'inspect', mode: 'agent' });
    m.apply({ type: 'assistant_message', message: { role: 'assistant', content: [{ type: 'text', text: 'Looking at the files.' }] }, stopReason: 'tool_use', usage: {}, model: 'y' }, 0);
    m.apply({ type: 'tool_started', callId: 'c', name: 'read_file', input: { path: 'README.md' } }, 0);
    expect(m.live?.tools.map((t) => t.detail)).toEqual(['README.md']);
    m.apply({ type: 'tool_finished', callId: 'c', name: 'read_file', status: 'succeeded', durationMs: 5, summary: '# P', output: '# P' }, 5);
    m.apply({ type: 'run_finished', status: 'completed', reason: '', usage: { inputTokens: 1000, outputTokens: 200 }, costUsd: 0.01 }, 1500);
    m.end();
    expect(m.items.map((i) => i.kind)).toEqual(['assistant', 'tool', 'summary']);
    expect(m.items[2]).toMatchObject({ text: 'Done · 1.5s · 1,200 tokens · $0.010' });
    expect(m.live).toBeUndefined();
    expect(m.expandLast()).toHaveLength(1);
  });
});

// ── the whole interface, with a scripted controller ─────────────────────────

class ScriptedController implements TuiController {
  submitted: string[] = [];
  commandsRun: Array<[string, string]> = [];
  answers: UserAnswer[] = [];
  closed = false;
  historyAdded: string[] = [];
  aborted = false;

  startup(): StartupInfo {
    return { version: '0.1.0', tagline: 'The design-native agent harness.', rows: [['Model', 'scripted']], notes: [], placeholder: 'Describe what you want to design...' };
  }
  status() {
    return { model: 'local/scripted-1', mode: 'agent', permissions: 'ask' };
  }
  commands(): SlashCommand[] {
    return [
      { name: 'status', description: 'show the status' },
      { name: 'mode', description: 'switch the mode', args: '[mode]', complete: () => ['auto', 'agent', 'pipeline'] },
    ];
  }
  async submit(text: string, turn: Turn): Promise<void> {
    this.submitted.push(text);
    const emit = (e: RuntimeEvent): void => turn.emit(e);
    emit({ type: 'run_started', sessionId: 's1', mode: 'agent', model: 'local/scripted-1' });
    if (text === 'wait') {
      await new Promise<void>((resolve) => turn.signal.addEventListener('abort', () => resolve(), { once: true }));
      this.aborted = true;
      emit({ type: 'run_finished', status: 'cancelled', reason: 'Cancelled.', usage: {}, costUsd: null });
      return;
    }
    emit({ type: 'text_delta', text: 'Writing ' });
    emit({ type: 'tool_started', callId: 'c1', name: 'write_file', input: { path: 'src/hero.css' } });
    const answer = await new Promise<UserAnswer>((respond) =>
      emit({ type: 'permission_request', prompt: { check: { tool: 'write_file', effect: 'write', summary: 'Write src/hero.css' }, reason: 'Writes a file.', grant: { kind: 'write-workspace' } }, respond }),
    );
    this.answers.push(answer);
    emit({ type: 'tool_finished', callId: 'c1', name: 'write_file', status: answer === 'deny' ? 'denied' : 'succeeded', durationMs: 3, summary: 'Wrote', output: 'Wrote src/hero.css (24 bytes)' });
    emit({ type: 'assistant_message', message: { role: 'assistant', content: [{ type: 'text', text: '## Done\n\nThe hero has **more room**.' }] }, stopReason: 'end_turn', usage: {}, model: 'scripted-1' });
    emit({ type: 'run_finished', status: 'completed', reason: '', usage: { inputTokens: 500, outputTokens: 50 }, costUsd: null });
  }
  async command(name: string, args: string, turn: Turn): Promise<void> {
    this.commandsRun.push([name, args]);
    turn.print({ kind: 'text', text: `status: all good (${args || 'no args'})` });
  }
  async completePath(prefix: string): Promise<string[]> {
    return ['README.md', 'src/'].filter((p) => p.startsWith(prefix));
  }
  history = { load: async () => ['earlier request'], add: async (e: string) => void this.historyAdded.push(e) };
  async close(): Promise<void> {
    this.closed = true;
  }
}
interface App {
  stdin: { write(s: string): void };
  lastFrame(): string | undefined;
  frames: string[];
}

// Rendering is asynchronous and CI machines vary a lot in speed, so the
// session tests wait for what they expect instead of pausing a fixed time.
const until = (check: () => void): Promise<unknown> => vi.waitFor(check, { timeout: 10_000, interval: 10 });
const last = (app: App): string => strip(app.lastFrame());
const all = (app: App): string => strip(app.frames.join('\n'));
/** The prompt line: the transcript above it echoes earlier requests the same way. */
const input = (app: App): string => last(app).split('\n').filter((l) => l.startsWith('› ')).at(-1) ?? '';

/** Types text a key at a time, then waits until the input shows it. */
async function type(app: App, text: string): Promise<void> {
  for (const ch of text) {
    app.stdin.write(ch);
    await tick(2);
  }
  await until(() => expect(last(app)).toContain(text));
}

/** Waits for the first frame, then a moment for the input handler to attach. */
async function started(app: App): Promise<void> {
  await until(() => expect(last(app)).toContain('/ commands'));
  await tick(20);
}

describe('a scripted session', () => {
  it('runs a request with streaming, a permission prompt, tool output and markdown, then commands, history and exit', async () => {
    const controller = new ScriptedController();
    let exited = false;
    const app = render(<ZestApp controller={controller} theme={plain} history={['earlier request']} width={100} onExit={() => (exited = true)} />);
    await started(app);
    expect(last(app)).toContain('Describe what you want to design...');

    await type(app, 'Give the hero more room');
    app.stdin.write(KEYS.enter);
    await until(() => {
      expect(last(app)).toContain('! Permission  write_file');
      expect(last(app)).toContain('Allow for this session (a)');
    });
    app.stdin.write('a');
    await until(() => expect(all(app)).toMatch(/── Done · .* · 550 tokens/));
    const frame = all(app);
    expect(controller.answers).toEqual(['allow_session']);
    expect(frame).toContain('› Give the hero more room');
    expect(frame).toContain('Allowed for this session: Write src/hero.css');
    expect(frame).toContain('✓ write_file  src/hero.css  3ms');
    expect(frame).toContain('Done');
    expect(frame).toContain('The hero has more room.');
    await until(() => expect(controller.historyAdded).toEqual(['Give the hero more room']));

    // Ctrl+O shows the full output of the last request.
    app.stdin.write(KEYS.ctrlO);
    await until(() => expect(all(app)).toContain('Full output of the last request:'));

    // A slash command through autocomplete: "/st" + Enter completes and runs /status.
    await type(app, '/st');
    await until(() => expect(last(app)).toMatch(/\/status\s+show the status/));
    app.stdin.write(KEYS.enter);
    await until(() => {
      expect(controller.commandsRun).toEqual([['status', '']]);
      expect(all(app)).toContain('status: all good (no args)');
    });

    // Argument completion with Tab.
    await type(app, '/mode pi');
    app.stdin.write(KEYS.tab);
    await until(() => expect(last(app)).toContain('› /mode pipeline'));
    app.stdin.write(KEYS.enter);
    await until(() => expect(controller.commandsRun[1]).toEqual(['mode', 'pipeline']));

    // Unknown commands are not sent anywhere.
    await type(app, '/nope');
    app.stdin.write(KEYS.esc);
    await tick(20);
    app.stdin.write(KEYS.enter);
    await until(() => expect(all(app)).toContain('There is no command /nope.'));

    // /help lists commands and keys.
    await type(app, '/help');
    app.stdin.write(KEYS.esc);
    await tick(20);
    app.stdin.write(KEYS.enter);
    await until(() => {
      expect(all(app)).toContain('/mode [mode]');
      expect(all(app)).toContain('ctrl+o');
    });

    // History: Up brings back the last entry.
    app.stdin.write(KEYS.up);
    await until(() => expect(last(app)).toContain('› /help'));

    // Ctrl+C clears the input; twice on an empty input quits.
    app.stdin.write(KEYS.ctrlC);
    await until(() => expect(input(app)).not.toContain('/help'));
    app.stdin.write(KEYS.ctrlC);
    await until(() => expect(last(app)).toContain('Press ctrl+c again to quit.'));
    app.stdin.write(KEYS.ctrlC);
    await until(() => {
      expect(controller.closed).toBe(true);
      expect(exited).toBe(true);
    });
    app.unmount();
  });

  it('takes multiline input and interrupts a running request with Esc', async () => {
    const controller = new ScriptedController();
    const app = render(<ZestApp controller={controller} theme={plain} width={80} />);
    await started(app);
    await type(app, 'first');
    app.stdin.write(KEYS.ctrlJ);
    await tick(20);
    await type(app, 'second\\');
    app.stdin.write(KEYS.enter);
    // A backslash before Enter continues the input on a new line.
    await until(() => expect(last(app)).not.toContain('second\\'));
    await type(app, 'third');
    const frame = last(app);
    expect(frame).toContain('› first');
    expect(frame).toContain('  second');
    expect(frame).toContain('  third');
    // Backspace works across the line break.
    for (let i = 0; i < 6; i++) app.stdin.write(KEYS.backspace);
    await until(() => expect(last(app)).not.toContain('third'));
    app.stdin.write(KEYS.ctrlC);
    await until(() => expect(input(app)).not.toContain('first'));

    await type(app, 'wait');
    app.stdin.write(KEYS.enter);
    await until(() => expect(last(app)).toContain('esc to interrupt'));
    // Typing Enter while running does not start a second request.
    app.stdin.write(KEYS.enter);
    await tick(30);
    app.stdin.write(KEYS.esc);
    await until(() => {
      expect(controller.aborted).toBe(true);
      expect(all(app)).toContain('── cancelled');
      expect(last(app)).toContain('/ commands');
    });
    expect(controller.submitted).toEqual(['wait']);
    app.unmount();
  });

  it('denies a permission with Esc and with ASCII glyphs on a limited terminal', async () => {
    const controller = new ScriptedController();
    const app = render(<ZestApp controller={controller} theme={ascii} width={60} />);
    await started(app);
    await type(app, 'go');
    app.stdin.write(KEYS.enter);
    await until(() => expect(last(app)).toContain('! Permission'));
    app.stdin.write(KEYS.esc);
    await until(() => expect(all(app)).toContain('! write_file  src/hero.css  3ms  denied'));
    expect(controller.answers).toEqual(['deny']);
    const frame = all(app);
    expect(frame).toContain('Denied: Write src/hero.css');
    expect(frame).not.toMatch(/[✓✗›•│─]/);
    app.unmount();
  });
});
