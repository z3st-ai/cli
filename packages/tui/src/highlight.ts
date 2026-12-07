import type { CodeTokenType } from './theme.js';

export interface Segment {
  text: string;
  type: CodeTokenType;
}

type Rule = [CodeTokenType, RegExp];

const JS_KEYWORDS =
  'abstract as async await break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in instanceof interface keyof let new null of private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var void while yield';
const PY_KEYWORDS =
  'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield self';
const SH_KEYWORDS = 'if then else elif fi for in do done while until case esac function return export local set unset echo cd';

const words = (list: string): RegExp => new RegExp(`\\b(?:${list.split(' ').join('|')})\\b`, 'y');

const NUMBER: Rule = ['number', /\b(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)n?\b/y];
const DQ: Rule = ['string', /"(?:[^"\\\n]|\\.)*"?/y];
const SQ: Rule = ['string', /'(?:[^'\\\n]|\\.)*'?/y];

const LANGUAGES: Record<string, Rule[]> = {
  js: [
    ['comment', /\/\/[^\n]*/y],
    ['comment', /\/\*[\s\S]*?(?:\*\/|$)/y],
    ['string', /`(?:[^`\\]|\\[\s\S])*`?/y],
    DQ,
    SQ,
    ['keyword', words(JS_KEYWORDS)],
    NUMBER,
    ['tag', /<\/?[A-Za-z][\w.:-]*/y],
    ['property', /\b[A-Za-z_$][\w$]*(?=\s*\()/y],
  ],
  json: [
    ['property', /"(?:[^"\\\n]|\\.)*"(?=\s*:)/y],
    DQ,
    ['keyword', /\b(?:true|false|null)\b/y],
    ['number', /-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/y],
  ],
  css: [
    ['comment', /\/\*[\s\S]*?(?:\*\/|$)/y],
    DQ,
    SQ,
    ['keyword', /@[\w-]+/y],
    ['variable', /--[\w-]+/y],
    ['property', /\b[a-z-]+(?=\s*:(?!:))/y],
    ['number', /#[\da-fA-F]{3,8}\b/y],
    ['number', /-?\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|vmin|vmax|ch|fr|s|ms|deg|dvh|svh)?\b/y],
    ['tag', /[.#][A-Za-z_][\w-]*/y],
  ],
  html: [
    ['comment', /<!--[\s\S]*?(?:-->|$)/y],
    ['tag', /<\/?[A-Za-z][\w:-]*/y],
    ['tag', /\/?>/y],
    ['attribute', /\b[A-Za-z_:][\w:.-]*(?==)/y],
    DQ,
    SQ,
  ],
  sh: [
    ['comment', /(?<=^|\s)#[^\n]*/y],
    DQ,
    SQ,
    ['variable', /\$\{[^}\n]*\}|\$[A-Za-z_]\w*|\$\d/y],
    ['keyword', words(SH_KEYWORDS)],
    ['attribute', /(?<=\s)--?[A-Za-z][\w-]*/y],
    NUMBER,
  ],
  python: [
    ['comment', /#[^\n]*/y],
    ['string', /"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)/y],
    DQ,
    SQ,
    ['keyword', words(PY_KEYWORDS)],
    ['attribute', /@[\w.]+/y],
    NUMBER,
  ],
};

const ALIASES: Record<string, string> = {
  javascript: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  ts: 'js',
  tsx: 'js',
  mts: 'js',
  typescript: 'js',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'html',
  htm: 'html',
  xml: 'html',
  svg: 'html',
  vue: 'html',
  svelte: 'html',
  sh: 'sh',
  bash: 'sh',
  zsh: 'sh',
  shell: 'sh',
  console: 'sh',
  powershell: 'sh',
  ps1: 'sh',
  py: 'python',
  python: 'python',
};

export function languageOf(info: string | undefined): string | undefined {
  const lang = (info ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  return ALIASES[lang] ?? (LANGUAGES[lang] ? lang : undefined);
}

/**
 * Splits code into colored segments, line by line. Unknown languages come
 * back as plain text. A token that spans lines (a block comment) is split
 * at the line breaks and keeps its type.
 */
export function highlight(code: string, info?: string): Segment[][] {
  const rules = LANGUAGES[languageOf(info) ?? ''];
  const segments: Segment[] = [];
  const push = (text: string, type: CodeTokenType): void => {
    const last = segments[segments.length - 1];
    if (last && last.type === type) last.text += text;
    else segments.push({ text, type });
  };
  if (!rules) push(code, 'plain');
  else {
    let i = 0;
    outer: while (i < code.length) {
      for (const [type, re] of rules) {
        re.lastIndex = i;
        const m = re.exec(code);
        if (m && m[0].length > 0) {
          push(m[0], type);
          i += m[0].length;
          continue outer;
        }
      }
      // An identifier is consumed whole, so a keyword never matches inside one.
      const word = /[A-Za-z_$][\w$-]*/y;
      word.lastIndex = i;
      const w = word.exec(code);
      if (w) {
        push(w[0], 'plain');
        i += w[0].length;
      } else {
        push(code[i]!, 'plain');
        i++;
      }
    }
  }
  const lines: Segment[][] = [[]];
  for (const s of segments) {
    const parts = s.text.split('\n');
    parts.forEach((part, n) => {
      if (n > 0) lines.push([]);
      if (part) lines[lines.length - 1]!.push({ text: part, type: s.type });
    });
  }
  return lines;
}
