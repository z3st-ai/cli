import { Box, Text } from 'ink';
import { Lexer, type Token, type Tokens } from 'marked';
import type { ReactNode } from 'react';
import { highlight } from './highlight.js';
import type { Theme } from './theme.js';

/** Inline tokens as nested Ink <Text> (bold, italic, code, links, strikethrough). */
function inline(tokens: readonly Token[] | undefined, theme: Theme, key = 'i'): ReactNode[] {
  if (!tokens) return [];
  return tokens.map((t, n) => {
    const k = `${key}.${n}`;
    switch (t.type) {
      case 'strong':
        return (
          <Text key={k} bold>
            {inline((t as Tokens.Strong).tokens, theme, k)}
          </Text>
        );
      case 'em':
        return (
          <Text key={k} italic>
            {inline((t as Tokens.Em).tokens, theme, k)}
          </Text>
        );
      case 'del':
        return (
          <Text key={k} strikethrough>
            {inline((t as Tokens.Del).tokens, theme, k)}
          </Text>
        );
      case 'codespan':
        return (
          <Text key={k} color={theme.c('accent')}>
            {theme.color ? decode((t as Tokens.Codespan).text) : `\`${decode((t as Tokens.Codespan).text)}\``}
          </Text>
        );
      case 'link': {
        const link = t as Tokens.Link;
        const label = link.text;
        return (
          <Text key={k}>
            <Text underline color={theme.c('info')}>
              {inline(link.tokens, theme, k)}
            </Text>
            {label !== link.href && !link.href.startsWith('#') ? <Text color={theme.c('muted')}>{` (${link.href})`}</Text> : null}
          </Text>
        );
      }
      case 'image': {
        const img = t as Tokens.Image;
        return <Text key={k} color={theme.c('muted')}>{`[image: ${img.text || img.href}]`}</Text>;
      }
      case 'br':
        return <Text key={k}>{'\n'}</Text>;
      case 'text': {
        const text = t as Tokens.Text;
        return text.tokens ? <Text key={k}>{inline(text.tokens, theme, k)}</Text> : <Text key={k}>{decode(text.text)}</Text>;
      }
      case 'escape':
        return <Text key={k}>{(t as Tokens.Escape).text}</Text>;
      case 'html':
        return (
          <Text key={k} color={theme.c('muted')}>
            {(t as Tokens.HTML).text}
          </Text>
        );
      default:
        return <Text key={k}>{'raw' in t ? String((t as { raw: string }).raw) : ''}</Text>;
    }
  });
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
function decode(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (m) => ENTITIES[m] ?? m);
}

/** Plain text of inline tokens (table cells are measured as text). */
function plain(tokens: readonly Token[] | undefined): string {
  return (tokens ?? [])
    .map((t) => ('tokens' in t && t.tokens ? plain(t.tokens as Token[]) : 'text' in t ? decode(String((t as { text: string }).text)) : ''))
    .join('');
}

export function CodeBlock({ code, lang, theme }: { code: string; lang?: string | undefined; theme: Theme }) {
  const lines = highlight(code.replace(/\n$/, ''), lang);
  return (
    <Box flexDirection="column" paddingLeft={2}>
      {lines.map((segments, n) => (
        <Text key={n}>
          {segments.length === 0
            ? ' '
            : segments.map((s, i) => (
                <Text key={i} color={theme.code(s.type)} italic={s.type === 'comment' && theme.color}>
                  {s.text}
                </Text>
              ))}
        </Text>
      ))}
    </Box>
  );
}

function List({ token, theme, depth }: { token: Tokens.List; theme: Theme; depth: number }) {
  const start = typeof token.start === 'number' ? token.start : 1;
  return (
    <Box flexDirection="column">
      {token.items.map((item, n) => {
        const marker = item.task ? (item.checked ? `[${theme.g.check}]` : '[ ]') : token.ordered ? `${start + n}.` : depth % 2 === 0 ? theme.g.bullet : '-';
        return (
          <Box key={n} flexDirection="row">
            <Text color={theme.c('muted')}>{`${marker} `}</Text>
            <Box flexDirection="column" flexGrow={1}>
              {item.tokens.map((child, i) =>
                child.type === 'list' ? (
                  <List key={i} token={child as Tokens.List} theme={theme} depth={depth + 1} />
                ) : child.type === 'text' ? (
                  <Text key={i}>{inline((child as Tokens.Text).tokens ?? [child], theme, `l${n}.${i}`)}</Text>
                ) : (
                  <Block key={i} token={child} theme={theme} width={0} />
                ),
              )}
            </Box>
          </Box>
        );
      })}
    </Box>
  );
}

function Table({ token, theme, width }: { token: Tokens.Table; theme: Theme; width: number }) {
  const header = token.header.map((c) => plain(c.tokens));
  const rows = token.rows.map((r) => r.map((c) => plain(c.tokens)));
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const total = widths.reduce((a, b) => a + b + 2, 0);
  if (width > 0 && total > width) {
    // Too wide for the terminal: one "column: value" group per row.
    return (
      <Box flexDirection="column">
        {rows.map((r, n) => (
          <Box key={n} flexDirection="column" marginBottom={n < rows.length - 1 ? 1 : 0}>
            {r.map((cell, i) => (
              <Text key={i}>
                <Text bold>{header[i]}</Text>
                {`: ${cell}`}
              </Text>
            ))}
          </Box>
        ))}
      </Box>
    );
  }
  const pad = (text: string, i: number): string => {
    const align = token.align[i];
    const w = widths[i]!;
    if (align === 'right') return text.padStart(w);
    if (align === 'center') return text.padStart(Math.floor((w + text.length) / 2)).padEnd(w);
    return text.padEnd(w);
  };
  return (
    <Box flexDirection="column">
      <Text bold>{header.map(pad).join('  ')}</Text>
      <Text color={theme.c('faint')}>{widths.map((w) => theme.g.rule.repeat(w)).join('  ')}</Text>
      {rows.map((r, n) => (
        <Text key={n}>{r.map(pad).join('  ')}</Text>
      ))}
    </Box>
  );
}

function Block({ token, theme, width }: { token: Token; theme: Theme; width: number }) {
  switch (token.type) {
    case 'heading': {
      const h = token as Tokens.Heading;
      return (
        <Text bold color={h.depth <= 2 ? theme.c('accent') : undefined} underline={h.depth === 1 && !theme.color}>
          {inline(h.tokens, theme)}
        </Text>
      );
    }
    case 'paragraph':
      return <Text>{inline((token as Tokens.Paragraph).tokens, theme)}</Text>;
    case 'text': {
      const t = token as Tokens.Text;
      return <Text>{t.tokens ? inline(t.tokens, theme) : decode(t.text)}</Text>;
    }
    case 'code': {
      const c = token as Tokens.Code;
      return <CodeBlock code={c.text} lang={c.lang} theme={theme} />;
    }
    case 'list':
      return <List token={token as Tokens.List} theme={theme} depth={0} />;
    case 'blockquote': {
      const q = token as Tokens.Blockquote;
      return (
        <Box flexDirection="row">
          <Text color={theme.c('faint')}>{`${theme.g.gutter} `}</Text>
          <Box flexDirection="column" flexGrow={1}>
            {q.tokens.map((t, i) => (
              <Text key={i} color={theme.c('muted')}>
                {'tokens' in t && t.tokens ? inline(t.tokens as Token[], theme) : String((t as { raw?: string }).raw ?? '')}
              </Text>
            ))}
          </Box>
        </Box>
      );
    }
    case 'table':
      return <Table token={token as Tokens.Table} theme={theme} width={width} />;
    case 'hr':
      return <Text color={theme.c('faint')}>{theme.g.rule.repeat(Math.max(3, Math.min(width || 40, 40)))}</Text>;
    case 'html':
      return <Text color={theme.c('muted')}>{(token as Tokens.HTML).text.trimEnd()}</Text>;
    default:
      return null;
  }
}

/**
 * Markdown for the terminal: one block per paragraph, heading, list, quote,
 * table or code block, separated by a blank line; code is highlighted.
 */
export function Markdown({ text, theme, width = 0 }: { text: string; theme: Theme; width?: number }) {
  const tokens = Lexer.lex(text, { gfm: true }).filter((t) => t.type !== 'space' && t.type !== 'def');
  return (
    <Box flexDirection="column">
      {tokens.map((t, i) => (
        <Box key={i} marginTop={i === 0 ? 0 : 1}>
          <Block token={t} theme={theme} width={width} />
        </Box>
      ))}
    </Box>
  );
}
