import { Box, Static, render, useApp, useInput, usePaste, useStdout, useWindowSize, type Instance } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RuntimeEvent } from '@zest/agent';
import type { PermissionPrompt as Prompt, UserAnswer } from '@zest/permissions';
import { InputBox, ItemView, LiveView, PermissionPrompt, StatusLine, Suggestions, promptOptions, useTick } from './components.js';
import { parseCommand, suggest, type Suggestion } from './complete.js';
import type { OutputBlock, SlashCommand, Turn, TuiController } from './controller.js';
import * as ed from './editor.js';
import { createTheme, type Theme } from './theme.js';
import { TranscriptModel, type Item } from './transcript.js';

/** Commands the interface handles itself. */
export const LOCAL_COMMANDS: SlashCommand[] = [
  { name: 'help', description: 'commands and keyboard shortcuts' },
  { name: 'clear', description: 'clear the screen (the session continues)' },
  { name: 'exit', description: 'quit Zest' },
];

const SHORTCUTS: Array<[string, string]> = [
  ['enter', 'send'],
  ['ctrl+j · alt+enter · \\ enter', 'new line (shift+enter where the terminal reports it)'],
  ['↑ ↓', 'history (or move between lines)'],
  ['tab', 'complete a /command or @path'],
  ['esc', 'interrupt the running request · close suggestions'],
  ['ctrl+c', 'interrupt · clear the input · press twice to quit'],
  ['ctrl+o', 'show the full output of the last request'],
  ['ctrl+l', 'clear the screen'],
  ['ctrl+a ctrl+e · ctrl+w ctrl+u ctrl+k', 'line start/end · delete word / to start / to end'],
];

interface PendingPrompt {
  prompt: Prompt;
  respond: (answer: UserAnswer) => void;
}

export interface ZestAppProps {
  controller: TuiController;
  theme: Theme;
  history?: readonly string[];
  /** Called after /exit, Ctrl+D or a second Ctrl+C, once the controller closed. */
  onExit?: () => void;
  /** For tests: a fixed width instead of the terminal's. */
  width?: number;
  /** Closes the interface (SIGTERM, or the host shutting down). */
  closeSignal?: AbortSignal;
}

function helpText(commands: readonly SlashCommand[]): string {
  const rows = commands.map((c) => `| \`/${c.name}${c.args ? ` ${c.args}` : ''}\` | ${c.description} |`);
  const keys = SHORTCUTS.map(([k, v]) => `| ${k} | ${v} |`);
  return [
    '**Commands**',
    '',
    '| Command | |',
    '|---|---|',
    ...rows,
    '',
    '**Keys**',
    '',
    '| Key | |',
    '|---|---|',
    ...keys,
    '',
    'Type a request in plain words to design or change something. `@path` mentions a file.',
  ].join('\n');
}

export function ZestApp({ controller, theme, history: initialHistory = [], onExit, width: fixedWidth, closeSignal }: ZestAppProps) {
  const { exit } = useApp();
  const { write } = useStdout();
  const size = useWindowSize();
  const width = Math.max(20, (fixedWidth ?? size.columns ?? 80) - 1);

  const model = useRef<TranscriptModel>(null as unknown as TranscriptModel);
  const startup = useRef(controller.startup());
  if (!model.current) {
    model.current = new TranscriptModel();
    model.current.add({ kind: 'banner', info: startup.current });
  }
  const history = useRef(new ed.History(initialHistory));
  const turn = useRef<AbortController | undefined>(undefined);
  const exitArmed = useRef(0);
  const closing = useRef(false);

  const [, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  const [editor, setEditor] = useState<ed.EditorState>(ed.EMPTY);
  const [busy, setBusy] = useState(false);
  const [prompts, setPrompts] = useState<PendingPrompt[]>([]);
  const [promptChoice, setPromptChoice] = useState(0);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [selected, setSelected] = useState(0);
  const [hint, setHint] = useState<string | undefined>(undefined);
  const [staticKey, setStaticKey] = useState(0);
  const tick = useTick(busy, theme.reducedMotion ? 1000 : 200);

  const commands = useMemo(() => [...controller.commands(), ...LOCAL_COMMANDS].sort((a, b) => a.name.localeCompare(b.name)), [controller]);

  // Suggestions follow the text and the cursor.
  useEffect(() => {
    let current = true;
    void suggest(editor.text, editor.cursor, { commands, paths: (p) => controller.completePath(p) })
      .then((list) => {
        if (!current) return;
        setSuggestions(list);
        setSelected(0);
      })
      .catch(() => current && setSuggestions([]));
    return () => {
      current = false;
    };
  }, [editor.text, editor.cursor, commands, controller]);

  const print = useCallback(
    (block: OutputBlock) => {
      const m = model.current;
      if (block.kind === 'notice') m.add({ kind: 'notice', level: block.level, text: block.text, ...(block.hint ? { hint: block.hint } : {}) });
      else if (block.kind === 'progress') m.add({ kind: 'step', level: 'muted', text: block.text });
      else m.add({ kind: 'block', text: block.text, markdown: block.kind === 'markdown' });
      refresh();
    },
    [refresh],
  );

  const quit = useCallback(async () => {
    if (closing.current) return;
    closing.current = true;
    turn.current?.abort();
    try {
      await controller.close();
    } finally {
      onExit?.();
      exit();
    }
  }, [controller, exit, onExit]);

  useEffect(() => {
    if (!closeSignal) return;
    const onClose = (): void => void quit();
    if (closeSignal.aborted) onClose();
    closeSignal.addEventListener('abort', onClose, { once: true });
    return () => closeSignal.removeEventListener('abort', onClose);
  }, [closeSignal, quit]);

  const clearScreen = useCallback(() => {
    // Erase the screen and the scrollback (through Ink, which redraws itself after), then start an empty transcript.
    write('\u001B[2J\u001B[3J\u001B[H');
    model.current.items = [];
    setStaticKey((k) => k + 1);
    refresh();
  }, [refresh, write]);

  const run = useCallback(
    async (raw: string) => {
      const text = raw.replace(/\s+$/, '');
      if (!text.trim()) return;
      if (busy) {
        setHint('A request is running. Press esc to interrupt it.');
        return;
      }
      history.current.add(text);
      void controller.history.add(text).catch(() => {});
      setEditor(ed.EMPTY);
      setHint(undefined);
      const cmd = parseCommand(text);
      if (cmd) {
        if (cmd.name === 'exit' || cmd.name === 'quit') return void quit();
        if (cmd.name === 'clear') return clearScreen();
        if (cmd.name === 'help') {
          model.current.add({ kind: 'user', text });
          print({ kind: 'markdown', text: helpText(commands) });
          return;
        }
        if (!commands.some((c) => c.name === cmd.name)) {
          model.current.add({ kind: 'notice', level: 'error', text: `There is no command /${cmd.name}.`, hint: '/help lists the commands.' });
          refresh();
          return;
        }
      }
      const m = model.current;
      m.add({ kind: 'user', text });
      m.begin();
      const controllerAbort = new AbortController();
      turn.current = controllerAbort;
      setBusy(true);
      refresh();
      const t: Turn = {
        emit: (event: RuntimeEvent) => {
          if (event.type === 'permission_request') {
            setPrompts((p) => [...p, { prompt: event.prompt, respond: event.respond }]);
            setPromptChoice(0);
            return;
          }
          m.apply(event);
          refresh();
        },
        print,
        signal: controllerAbort.signal,
      };
      try {
        if (cmd) await controller.command(cmd.name, cmd.args, t);
        else await controller.submit(text, t);
      } catch (error) {
        const e = error as { message?: string; hint?: string; code?: string };
        if (e.code === 'cancelled' || controllerAbort.signal.aborted) m.add({ kind: 'notice', level: 'warning', text: 'Interrupted.' });
        else m.add({ kind: 'notice', level: 'error', text: e.message ?? String(error), ...(e.hint ? { hint: e.hint } : {}) });
      } finally {
        // Questions still open answer themselves "deny" through the aborted signal; drop them.
        setPrompts([]);
        m.end();
        turn.current = undefined;
        setBusy(false);
        refresh();
      }
    },
    [busy, clearScreen, commands, controller, print, quit, refresh],
  );

  const answer = useCallback((a: UserAnswer) => {
    setPrompts((list) => {
      const [first, ...rest] = list;
      if (first) {
        first.respond(a);
        const label = a === 'deny' ? 'Denied' : a === 'allow_session' ? 'Allowed for this session' : 'Allowed once';
        model.current.add({ kind: 'step', level: a === 'deny' ? 'warning' : 'muted', text: `${label}: ${first.prompt.check.summary}` });
      }
      return rest;
    });
    setPromptChoice(0);
    refresh();
  }, [refresh]);

  const accept = useCallback(
    (s: Suggestion, runIt: boolean) => {
      const next = ed.replaceRange(editor, s.from, s.to, s.value);
      if (runIt && s.runnable) void run(next.text);
      else setEditor(next);
      setSuggestions([]);
    },
    [editor, run],
  );

  usePaste(
    (text) => {
      if (prompts.length > 0) return;
      setEditor((e) => ed.insert(e, text));
    },
    { isActive: true },
  );

  useInput((input, key) => {
    // ── a permission question has the keyboard ──
    const pending = prompts[0];
    if (pending) {
      const options = promptOptions(pending.prompt);
      if (key.escape || (key.ctrl && input === 'c')) return answer('deny');
      if (key.leftArrow || key.upArrow) return setPromptChoice((c) => (c + options.length - 1) % options.length);
      if (key.rightArrow || key.downArrow || key.tab) return setPromptChoice((c) => (c + 1) % options.length);
      if (key.return) return answer(options[promptChoice]?.answer ?? 'deny');
      const byKey = options.find((o) => o.key === input.toLowerCase());
      if (byKey) answer(byKey.answer);
      return;
    }

    if (key.ctrl && input === 'c') {
      if (turn.current) {
        turn.current.abort();
        return;
      }
      if (editor.text) {
        setEditor(ed.EMPTY);
        return;
      }
      const now = Date.now();
      if (now - exitArmed.current < 2000) return void quit();
      exitArmed.current = now;
      setHint('Press ctrl+c again to quit.');
      setTimeout(() => setHint((h) => (h === 'Press ctrl+c again to quit.' ? undefined : h)), 2000);
      return;
    }
    if (key.ctrl && input === 'd') {
      if (!editor.text && !busy) void quit();
      else setEditor(ed.deleteForward);
      return;
    }
    if (key.escape) {
      if (suggestions.length > 0) return setSuggestions([]);
      if (turn.current) turn.current.abort();
      return;
    }
    if (key.ctrl && input === 'o') {
      const tools = model.current.expandLast();
      if (tools.length === 0) {
        setHint('The last request has no tool output to show.');
        return;
      }
      model.current.add({ kind: 'step', level: 'muted', text: 'Full output of the last request:' });
      for (const t of tools) if (t.kind === 'tool') model.current.add({ kind: 'tool', tool: t.tool, expanded: true });
      refresh();
      return;
    }
    if (key.ctrl && input === 'l') return clearScreen();

    // ── suggestions ──
    if (suggestions.length > 0) {
      if (key.upArrow) return setSelected((s) => (s + suggestions.length - 1) % suggestions.length);
      if (key.downArrow) return setSelected((s) => (s + 1) % suggestions.length);
      const chosen = suggestions[selected];
      if (key.tab && chosen) return accept(chosen, false);
      if (key.return && !key.meta && !key.shift && chosen) {
        // Enter on a complete command runs it; on a partial one it completes first.
        const typed = editor.text.slice(chosen.from, chosen.to);
        if (typed.trimEnd() !== chosen.value.trimEnd()) return accept(chosen, true);
      }
    }

    // ── editing ──
    const newline = (key.return && (key.meta || key.shift)) || input === '\n';
    if (newline) return setEditor((e) => ed.insert(e, '\n'));
    if (key.return) {
      // A trailing backslash continues the line.
      if (editor.text.slice(0, editor.cursor).endsWith('\\')) {
        return setEditor((e) => ed.insert(ed.backspace(e), '\n'));
      }
      return void run(editor.text);
    }
    if (key.upArrow || key.downArrow) {
      const pos = ed.position(editor);
      if (key.upArrow && pos.line > 0) return setEditor(ed.up);
      if (key.downArrow && pos.line < pos.lines - 1) return setEditor(ed.down);
      const entry = key.upArrow ? history.current.previous(editor.text) : history.current.next();
      if (entry !== undefined) setEditor(ed.set(entry));
      return;
    }
    if (key.leftArrow) return setEditor(key.ctrl || key.meta ? ed.wordLeft : ed.left);
    if (key.rightArrow) return setEditor(key.ctrl || key.meta ? ed.wordRight : ed.right);
    if (key.home || (key.ctrl && input === 'a')) return setEditor(ed.lineStart);
    if (key.end || (key.ctrl && input === 'e')) return setEditor(ed.lineEnd);
    if (key.backspace) return setEditor(key.meta || key.ctrl ? ed.deleteWordBackward : ed.backspace);
    if (key.delete) return setEditor(ed.deleteForward);
    if (key.ctrl && input === 'w') return setEditor(ed.deleteWordBackward);
    if (key.ctrl && input === 'u') return setEditor(ed.deleteToLineStart);
    if (key.ctrl && input === 'k') return setEditor(ed.deleteToLineEnd);
    if (key.tab || key.ctrl || key.meta || !input) return;
    setEditor((e) => ed.insert(e, input));
    if (hint) setHint(undefined);
  });

  const m = model.current;
  const items: Item[] = m.items;
  const placeholder = startup.current.placeholder;
  const pending = prompts[0];
  return (
    <Box flexDirection="column">
      <Static key={staticKey} items={items}>
        {(item, index) => <ItemView key={item.id} item={item} theme={theme} width={width} previous={items[index - 1]?.kind} />}
      </Static>
      {m.live ? <LiveView live={m.live} theme={theme} width={width} tick={tick} /> : null}
      {pending ? (
        <PermissionPrompt prompt={pending.prompt} selected={promptChoice} theme={theme} />
      ) : (
        <InputBox editor={editor} theme={theme} placeholder={placeholder} active={!busy} width={width} />
      )}
      {!pending ? <Suggestions items={suggestions} selected={selected} theme={theme} width={width} /> : null}
      <StatusLine status={controller.status()} live={m.live} theme={theme} width={width} tick={tick} hint={hint} />
    </Box>
  );
}

export interface RunTuiOptions {
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
  color: boolean;
  unicode: boolean;
  /** ui.reducedMotion and ui.showReasoning from the configuration. */
  reducedMotion?: boolean;
  showReasoning?: boolean;
  closeSignal?: AbortSignal;
}

/** Renders the interface and resolves when it closes. */
export async function runTui(controller: TuiController, options: RunTuiOptions): Promise<void> {
  const theme = createTheme({
    color: options.color,
    unicode: options.unicode,
    ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
    ...(options.showReasoning !== undefined ? { showReasoning: options.showReasoning } : {}),
  });
  const history = await controller.history.load().catch(() => [] as string[]);
  const instance: Instance = render(<ZestApp controller={controller} theme={theme} history={history} {...(options.closeSignal ? { closeSignal: options.closeSignal } : {})} />, {
    ...(options.stdin ? { stdin: options.stdin } : {}),
    ...(options.stdout ? { stdout: options.stdout } : {}),
    ...(options.stderr ? { stderr: options.stderr } : {}),
    exitOnCtrlC: false,
    // Anything printed with console.* lands above the interface instead of through it.
    patchConsole: true,
    kittyKeyboard: { mode: 'auto', flags: ['disambiguateEscapeCodes'] },
  });
  await instance.waitUntilExit();
}
