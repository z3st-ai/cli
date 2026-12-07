import { glyphs } from '@zest/core';

/**
 * The visual identity: citrus green as the one accent, neutral
 * greys, minimal borders. Colors are hex; Ink reduces them to 256 or 16
 * colors on terminals that have fewer. Without color support every color is
 * undefined, so nothing but text (and bold/dim) is written.
 */
export const PALETTE = {
  accent: '#A3E635',
  accentStrong: '#84CC16',
  muted: '#8B8F98',
  faint: '#5C6068',
  text: '#E6E7EA',
  success: '#A3E635',
  warning: '#F5C451',
  error: '#F87171',
  info: '#7DD3FC',
  code: {
    keyword: '#93C5FD',
    string: '#BEF264',
    number: '#FDBA74',
    comment: '#7C808A',
    tag: '#93C5FD',
    attribute: '#FDE68A',
    property: '#7DD3FC',
    variable: '#F9A8D4',
    punctuation: undefined,
    plain: undefined,
  },
} as const;

export type CodeTokenType = keyof typeof PALETTE.code;

export interface Theme {
  color: boolean;
  unicode: boolean;
  /** ui.reducedMotion: the activity mark stands still and the clock ticks once a second. */
  reducedMotion: boolean;
  /** ui.showReasoning: show the model's reasoning summary while it thinks. */
  showReasoning: boolean;
  g: ReturnType<typeof glyphs> & { spinner: readonly string[]; gutter: string; prompt: string };
  /** A palette color when colors are on, else undefined. */
  c(name: Exclude<keyof typeof PALETTE, 'code'>): string | undefined;
  code(type: CodeTokenType): string | undefined;
}

export interface ThemeOptions {
  color: boolean;
  unicode: boolean;
  reducedMotion?: boolean;
  showReasoning?: boolean;
}

export function createTheme(options: ThemeOptions): Theme {
  const base = glyphs(options.unicode);
  const reducedMotion = options.reducedMotion ?? false;
  const pulse = options.unicode ? ['·', '•', '●', '•'] : ['.', 'o', 'O', 'o'];
  return {
    color: options.color,
    unicode: options.unicode,
    reducedMotion,
    showReasoning: options.showReasoning ?? true,
    g: {
      ...base,
      // A slow, quiet pulse rather than a spinning wheel; one still mark with reduced motion.
      spinner: reducedMotion ? [pulse[2]!] : pulse,
      gutter: options.unicode ? '│' : '|',
      prompt: options.unicode ? '›' : '>',
    },
    c: (name) => (options.color ? PALETTE[name] : undefined),
    code: (type) => (options.color ? PALETTE.code[type] : undefined),
  };
}
