import { Box, Text } from 'ink';
import { useEffect, useState } from 'react';
import type { PermissionPrompt as Prompt, UserAnswer } from '@zest/permissions';
import type { StartupInfo, StatusSnapshot } from './controller.js';
import type { Suggestion } from './complete.js';
import type { EditorState } from './editor.js';
import { Markdown } from './markdown.js';
import type { Theme } from './theme.js';
import { PHASE_LABEL, formatCost, formatMs, formatTokens, type Item, type Live, type NoticeLevel, type ToolEntry } from './transcript.js';

/** A counter that advances while `active`; drives the activity indicator and elapsed time. */
export function useTick(active: boolean, ms = 200): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setTick((t) => t + 1), ms);
    return () => clearInterval(timer);
  }, [active, ms]);
  return tick;
}

function levelColor(theme: Theme, level: NoticeLevel | 'muted'): string | undefined {
  return level === 'muted' ? theme.c('muted') : theme.c(level);
}

function levelGlyph(theme: Theme, level: NoticeLevel | 'muted'): string {
  const g = theme.g;
  return level === 'success' ? g.check : level === 'error' ? g.cross : level === 'warning' ? g.warn : g.dot;
}

// ── startup ──────────────────────────────────────────────────────────────────

export function Banner({ info, theme }: { info: StartupInfo; theme: Theme }) {
  const labelWidth = Math.max(10, ...info.rows.map(([l]) => l.length)) + 2;
  return (
    <Box flexDirection="column" paddingLeft={2} marginBottom={1}>
      <Text>
        <Text bold>zest</Text>
        <Text bold color={theme.c('accent')}>
          .
        </Text>
        <Text color={theme.c('muted')}>{` v${info.version}`}</Text>
      </Text>
      <Text color={theme.c('muted')}>{info.tagline}</Text>
      <Box flexDirection="column" marginTop={1}>
        {info.rows.map(([label, value]) => (
          <Text key={label}>
            <Text color={theme.c('muted')}>{label.padEnd(labelWidth)}</Text>
            {value}
          </Text>
        ))}
      </Box>
      {info.notes.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          {info.notes.map((note, i) => (
            <Text key={i} color={theme.c('warning')}>{`${theme.g.warn} ${note}`}</Text>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}

// ── transcript items ─────────────────────────────────────────────────────────

const COLLAPSED_LINES = 3;

function outputLines(tool: ToolEntry): string[] {
  const text = tool.error ? `${tool.error.message}${tool.error.hint ? `\n${tool.error.hint}` : ''}` : (tool.output ?? '');
  return text.split('\n').filter((l, i, all) => l.trim() || (i > 0 && i < all.length - 1));
}

export function ToolLine({ tool, theme, expanded, tick = 0 }: { tool: ToolEntry; theme: Theme; expanded: boolean; tick?: number }) {
  const g = theme.g;
  const running = tool.status === 'running';
  const ok = tool.status === 'succeeded';
  const mark = running ? g.spinner[tick % g.spinner.length]! : ok ? g.check : tool.status === 'denied' || tool.status === 'cancelled' ? g.warn : g.cross;
  const markColor = running ? theme.c('accent') : ok ? theme.c('success') : tool.status === 'denied' || tool.status === 'cancelled' ? theme.c('warning') : theme.c('error');
  const lines = running ? [] : outputLines(tool);
  // A successful call shows its first lines; a failure always shows why.
  const shown = expanded ? lines.slice(0, 200) : ok ? lines.slice(0, COLLAPSED_LINES) : lines.slice(0, 4);
  const hidden = lines.length - shown.length;
  return (
    <Box flexDirection="column" paddingLeft={2}>
      <Text wrap="truncate-end">
        <Text color={markColor}>{`${mark} `}</Text>
        <Text bold>{tool.name}</Text>
        {tool.detail ? <Text color={theme.c('muted')}>{`  ${tool.detail}`}</Text> : null}
        {!running && tool.durationMs !== undefined ? <Text color={theme.c('faint')}>{`  ${formatMs(tool.durationMs)}`}</Text> : null}
        {!ok && !running ? <Text color={markColor}>{`  ${tool.status}`}</Text> : null}
      </Text>
      {running && tool.progress ? (
        <Text color={theme.c('muted')} wrap="truncate-end">{`  ${g.gutter} ${tool.progress}`}</Text>
      ) : null}
      {shown.map((line, i) => (
        <Text key={i} color={ok ? theme.c('muted') : theme.c(tool.status === 'denied' ? 'warning' : 'error')} wrap={expanded ? 'wrap' : 'truncate-end'}>{`  ${g.gutter} ${line}`}</Text>
      ))}
      {hidden > 0 ? <Text color={theme.c('faint')}>{`  ${g.gutter} ${g.ellipsis} ${hidden} more line${hidden === 1 ? '' : 's'} (ctrl+o shows the last request's output)`}</Text> : null}
    </Box>
  );
}

export function ItemView({ item, theme, width, previous }: { item: Item; theme: Theme; width: number; previous?: Item['kind'] | undefined }) {
  const grouped = (item.kind === 'tool' || item.kind === 'step') && (previous === 'tool' || previous === 'step');
  const marginTop = item.kind === 'banner' || grouped ? 0 : 1;
  const content = (() => {
    switch (item.kind) {
      case 'banner':
        return <Banner info={item.info} theme={theme} />;
      case 'user':
        return (
          <Box flexDirection="row">
            <Text bold color={theme.c('accent')}>{`${theme.g.prompt} `}</Text>
            <Text bold>{item.text}</Text>
          </Box>
        );
      case 'assistant':
        return (
          <Box paddingLeft={2} width={Math.max(20, width)}>
            <Markdown text={item.text} theme={theme} width={Math.max(20, width - 2)} />
          </Box>
        );
      case 'tool':
        return <ToolLine tool={item.tool} theme={theme} expanded={item.expanded} />;
      case 'notice':
        return (
          <Box flexDirection="column" paddingLeft={2}>
            <Text color={levelColor(theme, item.level)}>{`${levelGlyph(theme, item.level)} ${item.text}`}</Text>
            {item.hint ? <Text color={theme.c('muted')}>{`  ${item.hint}`}</Text> : null}
          </Box>
        );
      case 'step':
        return (
          <Box paddingLeft={2}>
            <Text color={item.level === 'muted' ? theme.c('muted') : undefined}>
              <Text color={levelColor(theme, item.level)}>{`${levelGlyph(theme, item.level)} `}</Text>
              {item.text}
            </Text>
          </Box>
        );
      case 'block':
        return (
          <Box paddingLeft={2} width={Math.max(20, width)}>
            {item.markdown ? <Markdown text={item.text} theme={theme} width={Math.max(20, width - 2)} /> : <Text>{item.text}</Text>}
          </Box>
        );
      case 'summary':
        return <Text color={theme.c('faint')}>{`  ${theme.g.rule.repeat(2)} ${item.text}`}</Text>;
    }
  })();
  return <Box marginTop={marginTop}>{content}</Box>;
}

// ── the request in progress ──────────────────────────────────────────────────

/** The last line of a reasoning summary that has text, for the live view. */
export function reasoningLine(text: string | undefined): string | undefined {
  const lines = (text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.at(-1);
}

export function LiveView({ live, theme, width, tick }: { live: Live; theme: Theme; width: number; tick: number }) {
  // The reasoning line gives way to the answer once it streams.
  const thought = theme.showReasoning && !live.streaming.trim() ? reasoningLine(live.reasoning) : undefined;
  return (
    <Box flexDirection="column">
      {thought ? (
        <Box marginTop={1} paddingLeft={2} width={Math.max(20, width)}>
          <Text color={theme.c('muted')} italic wrap="truncate-end">{`${theme.g.gutter} ${thought}`}</Text>
        </Box>
      ) : null}
      {live.streaming.trim() ? (
        <Box marginTop={1} paddingLeft={2} width={Math.max(20, width)}>
          <Markdown text={live.streaming} theme={theme} width={Math.max(20, width - 2)} />
        </Box>
      ) : null}
      {live.tools.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          {live.tools.map((t) => (
            <ToolLine key={t.callId} tool={t} theme={theme} expanded={false} tick={tick} />
          ))}
        </Box>
      ) : null}
      {live.progress && live.phase === 'generate' ? (
        <Box paddingLeft={2}>
          <Text color={theme.c('muted')} wrap="truncate-end">{`${theme.g.gutter} ${live.progress}`}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

// ── permission prompt ────────────────────────────────────────────────────────

export interface PromptOption {
  answer: UserAnswer;
  label: string;
  key: string;
}

export function promptOptions(prompt: Prompt): PromptOption[] {
  return [
    { answer: 'allow_once', label: 'Allow once', key: 'y' },
    ...(prompt.grant ? [{ answer: 'allow_session' as const, label: 'Allow for this session', key: 'a' }] : []),
    { answer: 'deny', label: 'Deny', key: 'n' },
  ];
}

export function PermissionPrompt({ prompt, selected, theme }: { prompt: Prompt; selected: number; theme: Theme }) {
  const options = promptOptions(prompt);
  return (
    <Box flexDirection="column" marginTop={1} paddingLeft={2}>
      <Text>
        <Text bold color={theme.c('warning')}>{`${theme.g.warn} Permission`}</Text>
        <Text color={theme.c('muted')}>{`  ${prompt.check.tool}`}</Text>
      </Text>
      <Text>{`  ${prompt.check.summary}`}</Text>
      {prompt.check.command ? <Text color={theme.c('accent')}>{`  $ ${prompt.check.command}`}</Text> : null}
      <Text color={theme.c('muted')}>{`  ${prompt.reason}`}</Text>
      <Box marginTop={1} flexDirection="row" flexWrap="wrap">
        {options.map((o, i) => (
          <Box key={o.answer} marginRight={3}>
            <Text inverse={i === selected && !theme.color} bold={i === selected} color={i === selected ? theme.c('accent') : undefined}>
              {`${i === selected ? theme.g.prompt : ' '} ${o.label} (${o.key})`}
            </Text>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

// ── input ────────────────────────────────────────────────────────────────────

export function InputBox({ editor, theme, placeholder, active, width }: { editor: EditorState; theme: Theme; placeholder: string; active: boolean; width: number }) {
  const lines = editor.text.split('\n');
  let offset = 0;
  const rows = lines.map((line, n) => {
    const start = offset;
    offset += line.length + 1;
    const prefix = n === 0 ? `${theme.g.prompt} ` : '  ';
    const hasCursor = active && editor.cursor >= start && editor.cursor <= start + line.length;
    if (!hasCursor) {
      return (
        <Text key={n}>
          <Text color={theme.c('accent')}>{prefix}</Text>
          {line}
        </Text>
      );
    }
    const at = editor.cursor - start;
    const char = line.slice(at, at + 1) || ' ';
    return (
      <Text key={n}>
        <Text color={theme.c('accent')} bold>
          {prefix}
        </Text>
        {line.slice(0, at)}
        <Text inverse>{char}</Text>
        {line.slice(at + 1)}
      </Text>
    );
  });
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.c('faint')}>{theme.g.rule.repeat(Math.max(10, width))}</Text>
      {editor.text === '' ? (
        <Text>
          <Text color={theme.c('accent')} bold>{`${theme.g.prompt} `}</Text>
          {/* The cursor sits on the placeholder's first letter, so the text does not shift. */}
          {active ? <Text inverse>{placeholder.slice(0, 1) || ' '}</Text> : null}
          <Text color={theme.c('muted')}>{active ? placeholder.slice(1) : placeholder}</Text>
        </Text>
      ) : (
        rows
      )}
    </Box>
  );
}

export function Suggestions({ items, selected, theme, width }: { items: Suggestion[]; selected: number; theme: Theme; width: number }) {
  if (items.length === 0) return null;
  const labelWidth = Math.min(28, Math.max(...items.map((s) => s.label.length)) + 2);
  return (
    <Box flexDirection="column" paddingLeft={2}>
      {items.map((s, i) => (
        <Text key={`${s.label}-${i}`} wrap="truncate-end">
          <Text color={i === selected ? theme.c('accent') : undefined} bold={i === selected} inverse={i === selected && !theme.color}>
            {s.label.padEnd(labelWidth)}
          </Text>
          {s.description && width > labelWidth + 12 ? <Text color={theme.c('muted')}>{s.description}</Text> : null}
        </Text>
      ))}
    </Box>
  );
}

// ── status line ──────────────────────────────────────────────────────────────

export function StatusLine({
  status,
  live,
  theme,
  width,
  tick,
  hint,
}: {
  status: StatusSnapshot;
  live: Live | undefined;
  theme: Theme;
  width: number;
  tick: number;
  hint?: string | undefined;
}) {
  const g = theme.g;
  let left: string;
  if (hint) left = hint;
  else if (live) {
    const phase = live.phase ? (PHASE_LABEL[live.phase] ?? live.phase) : 'Working';
    left = `${g.spinner[tick % g.spinner.length]} ${phase} ${formatMs(Date.now() - live.startedAt).replace(/\.\ds$/, 's')} · esc to interrupt`;
  } else left = '/ commands · @ files · ctrl+j newline';
  // Narrow terminals drop the least important fields first: cost and tokens, then the mode.
  const fields: Array<{ text: string; priority: number }> = [
    { text: status.model, priority: 4 },
    { text: status.mode, priority: 2 },
    { text: status.permissions, priority: 3 },
    ...(status.tokens ? [{ text: `${formatTokens(status.tokens)} tokens`, priority: 1 }] : []),
    ...(status.costUsd ? [{ text: formatCost(status.costUsd), priority: 1 }] : []),
  ];
  let parts = fields;
  const length = (p: typeof fields): number => p.map((f) => f.text).join(' · ').length;
  while (parts.length > 0 && left.length + 2 + length(parts) > width) {
    const lowest = Math.min(...parts.map((f) => f.priority));
    const index = parts.findIndex((f) => f.priority === lowest);
    parts = parts.filter((_, i) => i !== index);
  }
  const text = parts.map((f) => f.text).join(' · ');
  const leftShown = left.length + 2 + text.length > width ? left.slice(0, Math.max(0, width - text.length - 3)) : left;
  return (
    <Box flexDirection="row" justifyContent="space-between" width={Math.max(10, width)}>
      <Text color={live ? theme.c('accent') : theme.c('faint')} wrap="truncate-end">
        {leftShown}
      </Text>
      <Text color={theme.c('muted')} wrap="truncate-end">
        {text}
      </Text>
    </Box>
  );
}
