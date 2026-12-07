import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseJs } from '@babel/parser';
import { stripBom } from '@zest/core';
import { walk } from '@zest/workspace';

/**
 * Design-token extraction by static reading only: CSS custom properties
 * (including Tailwind v4 `@theme` blocks), token JSON (W3C DTCG `$value` and
 * Style Dictionary `value` formats), and Tailwind v3 configuration files,
 * which are parsed, never executed. Values that are not literal in the source
 * are reported as skipped rather than guessed.
 */

export const TOKEN_CATEGORIES = [
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'letter-spacing',
  'spacing',
  'radius',
  'shadow',
  'breakpoint',
  'z-index',
  'duration',
  'easing',
  'other',
] as const;
export type TokenCategory = (typeof TOKEN_CATEGORIES)[number];

export interface DesignToken {
  /** Token name as written: `--color-brand`, `colors.brand.500`, `color.brand.primary`. */
  name: string;
  value: string;
  category: TokenCategory;
  /** `path:line`, relative to the workspace root. */
  source: string;
  /** Where it applies: `:root`, `.dark`, `@theme`, `@media (prefers-color-scheme: dark) :root`, `tailwind.theme`, `tailwind.theme.extend`, `json`. */
  scope: string;
}

export interface TokenReport {
  tokens: DesignToken[];
  sources: string[];
  /** Entries that exist but could not be read statically, e.g. `colors: require('./palette')`. */
  skipped: Array<{ source: string; name: string; reason: string }>;
}

const VAR_NAME: Array<[RegExp, TokenCategory]> = [
  [/^--(color|colors|clr|bg|background|foreground|fg|text-color|border-color|ring|accent|primary|secondary|muted|destructive|surface|brand)/i, 'color'],
  [/^--(font-family|font-sans|font-serif|font-mono|font-display|font-body|font-heading|family)/i, 'font-family'],
  [/^--(text|font-size|fs)-/i, 'font-size'],
  [/^--(font-weight|fw)-?/i, 'font-weight'],
  [/^--(leading|line-height|lh)-?/i, 'line-height'],
  [/^--(tracking|letter-spacing)-?/i, 'letter-spacing'],
  [/^--(spacing|space|gap|size|gutter|inset)-?/i, 'spacing'],
  [/^--(radius|rounded|border-radius)/i, 'radius'],
  [/^--(shadow|elevation|drop-shadow|inset-shadow)/i, 'shadow'],
  [/^--(breakpoint|screen|bp)-/i, 'breakpoint'],
  [/^--(z|z-index|layer)-/i, 'z-index'],
  [/^--(duration|transition-duration|motion-duration)/i, 'duration'],
  [/^--(ease|easing|transition-timing)/i, 'easing'],
];

const TAILWIND_KEYS: Record<string, TokenCategory> = {
  colors: 'color',
  backgroundColor: 'color',
  textColor: 'color',
  borderColor: 'color',
  fontFamily: 'font-family',
  fontSize: 'font-size',
  fontWeight: 'font-weight',
  lineHeight: 'line-height',
  letterSpacing: 'letter-spacing',
  spacing: 'spacing',
  borderRadius: 'radius',
  boxShadow: 'shadow',
  screens: 'breakpoint',
  zIndex: 'z-index',
  transitionDuration: 'duration',
  transitionTimingFunction: 'easing',
};

const COLOR_VALUE = /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\(|transparent$|currentcolor$)/i;

export function categorize(name: string, value: string): TokenCategory {
  for (const [re, category] of VAR_NAME) if (re.test(name)) return category;
  const v = value.trim();
  if (COLOR_VALUE.test(v)) return 'color';
  if (/^-?[\d.]+(px|rem|em)$/.test(v) && /(space|gap|pad|margin)/i.test(name)) return 'spacing';
  if (/\d+(px|rem)\s+\d+(px|rem)/.test(v) && /rgba?\(|#|oklch/i.test(v)) return 'shadow';
  if (/^cubic-bezier\(|^(ease|ease-in|ease-out|ease-in-out|linear)$/i.test(v)) return 'easing';
  if (/^-?[\d.]+m?s$/.test(v)) return 'duration';
  return 'other';
}

// ── CSS ──────────────────────────────────────────────────────────────────────

/** Custom properties declared directly in each rule, with the rule's selector (and enclosing at-rules) as scope. */
export function extractCssTokens(css: string, source: string): DesignToken[] {
  const tokens: DesignToken[] = [];
  const text = stripComments(css);
  const stack: string[] = [];
  let i = 0;
  let segmentStart = 0;
  const lineOf = lineCounter(text);
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      i = skipString(text, i);
      continue;
    }
    if (ch === '{') {
      stack.push(text.slice(segmentStart, i).trim().replace(/\s+/g, ' '));
      segmentStart = i + 1;
    } else if (ch === '}') {
      declarations(text.slice(segmentStart, i), segmentStart);
      stack.pop();
      segmentStart = i + 1;
    } else if (ch === ';') {
      declarations(text.slice(segmentStart, i + 1), segmentStart);
      segmentStart = i + 1;
    }
    i++;
  }
  return tokens;

  /** A chunk holds at most one declaration (chunks end at ";", "{" or "}"); only its start can name a property. */
  function declarations(chunk: string, offset: number): void {
    if (stack.length === 0) return;
    const m = /^(\s*)(--[A-Za-z0-9_-]+)\s*:\s*([\s\S]*?)\s*;?\s*$/.exec(chunk);
    if (!m) return;
    const name = m[2]!;
    const value = m[3]!.trim();
    if (!value) return;
    tokens.push({
      name,
      value,
      category: categorize(name, value),
      source: `${source}:${lineOf(offset + m[1]!.length)}`,
      scope: stack.map((s) => s.replace(/^@theme\b.*$/, '@theme')).join(' '),
    });
  }
}

function stripComments(css: string): string {
  // Keep newlines so line numbers stay correct.
  return css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
}

function skipString(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length && text[i] !== quote) {
    if (text[i] === '\\') i++;
    i++;
  }
  return i + 1;
}

function lineCounter(text: string): (index: number) => number {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (index) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

// ── JSON ─────────────────────────────────────────────────────────────────────

/** W3C DTCG (`$value`, `$type`), Style Dictionary (`value`, `type`) or plain nested values. */
export function extractJsonTokens(json: unknown, source: string): DesignToken[] {
  const tokens: DesignToken[] = [];
  const visit = (node: unknown, trail: string[], inheritedType: string | undefined): void => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      if (trail.length > 0 && (typeof node === 'string' || typeof node === 'number')) push(trail, String(node), inheritedType);
      return;
    }
    const obj = node as Record<string, unknown>;
    const type = typeof obj.$type === 'string' ? obj.$type : typeof obj.type === 'string' && 'value' in obj ? obj.type : inheritedType;
    const value = '$value' in obj ? obj.$value : 'value' in obj && !isGroup(obj.value) ? obj.value : undefined;
    if (value !== undefined) {
      push(trail, typeof value === 'string' || typeof value === 'number' ? String(value) : JSON.stringify(value), type);
      return;
    }
    for (const [key, child] of Object.entries(obj)) {
      if (key.startsWith('$')) continue;
      visit(child, [...trail, key], type);
    }
  };
  const push = (trail: string[], value: string, type: string | undefined): void => {
    const name = trail.join('.');
    tokens.push({ name, value, category: typeToCategory(type) ?? categorize(`--${trail.join('-')}`, value), source, scope: 'json' });
  };
  visit(json, [], undefined);
  return tokens;
}

function isGroup(v: unknown): boolean {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function typeToCategory(type: string | undefined): TokenCategory | undefined {
  switch (type) {
    case 'color':
      return 'color';
    case 'fontFamily':
      return 'font-family';
    case 'fontWeight':
      return 'font-weight';
    case 'dimension':
      return undefined; // ambiguous: decided by name
    case 'shadow':
      return 'shadow';
    case 'duration':
      return 'duration';
    case 'cubicBezier':
      return 'easing';
    default:
      return undefined;
  }
}

// ── Tailwind v3 config (static) ──────────────────────────────────────────────

interface AstNode {
  type: string;
  [key: string]: unknown;
}

export function extractTailwindConfigTokens(sourceText: string, source: string): { tokens: DesignToken[]; skipped: TokenReport['skipped'] } {
  const tokens: DesignToken[] = [];
  const skipped: TokenReport['skipped'] = [];
  let ast: AstNode;
  try {
    ast = parseJs(sourceText, { sourceType: 'unambiguous', plugins: ['typescript'], errorRecovery: true }) as unknown as AstNode;
  } catch (error) {
    skipped.push({ source, name: '(file)', reason: `could not be parsed: ${(error as Error).message}` });
    return { tokens, skipped };
  }
  const config = findConfigObject(ast);
  if (!config) {
    skipped.push({ source, name: '(file)', reason: 'no statically readable configuration object' });
    return { tokens, skipped };
  }
  const theme = property(config, 'theme');
  if (!theme) return { tokens, skipped };
  if (theme.type !== 'ObjectExpression') {
    skipped.push({ source, name: 'theme', reason: 'not an object literal' });
    return { tokens, skipped };
  }
  const read = (obj: AstNode, scope: string): void => {
    for (const prop of (obj.properties as AstNode[]) ?? []) {
      if (prop.type !== 'ObjectProperty') continue;
      const key = keyName(prop);
      if (!key) continue;
      if (key === 'extend' && scope === 'tailwind.theme') {
        const value = unwrap(prop.value as AstNode);
        if (value.type === 'ObjectExpression') read(value, 'tailwind.theme.extend');
        continue;
      }
      const category = TAILWIND_KEYS[key];
      if (!category) continue;
      flatten(unwrap(prop.value as AstNode), [key], (name, value, line) => {
        tokens.push({ name, value, category, source: `${source}:${line}`, scope });
      }, (name, reason) => skipped.push({ source, name, reason }));
    }
  };
  read(theme, 'tailwind.theme');
  return { tokens, skipped };
}

function flatten(node: AstNode, trail: string[], emit: (name: string, value: string, line: number) => void, skip: (name: string, reason: string) => void): void {
  const name = trail.join('.');
  const literal = literalValue(node);
  if (literal !== undefined) {
    emit(name, literal, lineOfNode(node));
    return;
  }
  if (node.type === 'ArrayExpression') {
    const parts = (node.elements as AstNode[]).map((e) => (e ? literalValue(unwrap(e)) : undefined));
    // fontSize: ['1rem', { lineHeight: '1.5rem' }] → the size; fontFamily: ['Inter', 'sans-serif'] → joined.
    if (parts.length > 0 && parts.every((p) => p !== undefined)) emit(name, parts.join(', '), lineOfNode(node));
    else if (parts[0] !== undefined) emit(name, parts[0], lineOfNode(node));
    else skip(name, 'array with non-literal values');
    return;
  }
  if (node.type === 'ObjectExpression') {
    for (const prop of node.properties as AstNode[]) {
      if (prop.type === 'SpreadElement') {
        skip(`${name}.…`, 'spread of a value computed elsewhere');
        continue;
      }
      if (prop.type !== 'ObjectProperty') continue;
      const key = keyName(prop);
      if (key) flatten(unwrap(prop.value as AstNode), [...trail, key], emit, skip);
    }
    return;
  }
  skip(name, `${describe(node)} is not a literal`);
}

function describe(node: AstNode): string {
  switch (node.type) {
    case 'Identifier':
      return `the variable "${String(node.name)}"`;
    case 'CallExpression':
      return 'a function call';
    case 'MemberExpression':
      return 'a property reference';
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return 'a function';
    default:
      return `a ${node.type}`;
  }
}

function literalValue(node: AstNode): string | undefined {
  if (node.type === 'StringLiteral') return String(node.value);
  if (node.type === 'NumericLiteral') return String(node.value);
  if (node.type === 'TemplateLiteral' && (node.expressions as unknown[]).length === 0) {
    const quasi = (node.quasis as AstNode[])[0];
    return quasi ? String((quasi.value as { cooked: string }).cooked) : '';
  }
  return undefined;
}

/** Strips TypeScript wrappers: `x as const`, `x satisfies Config`, `(x)`. */
function unwrap(node: AstNode): AstNode {
  let n = node;
  while (n.type === 'TSAsExpression' || n.type === 'TSSatisfiesExpression' || n.type === 'ParenthesizedExpression' || n.type === 'TSNonNullExpression') {
    n = n.expression as AstNode;
  }
  return n;
}

function keyName(prop: AstNode): string | undefined {
  const key = prop.key as AstNode;
  if (prop.computed) return key.type === 'StringLiteral' ? String(key.value) : undefined;
  if (key.type === 'Identifier') return String(key.name);
  if (key.type === 'StringLiteral' || key.type === 'NumericLiteral') return String(key.value);
  return undefined;
}

function property(obj: AstNode, name: string): AstNode | undefined {
  for (const prop of (obj.properties as AstNode[]) ?? []) {
    if (prop.type === 'ObjectProperty' && keyName(prop) === name) return unwrap(prop.value as AstNode);
  }
  return undefined;
}

function lineOfNode(node: AstNode): number {
  return (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
}

/**
 * The configuration object: `export default {…}`, `module.exports = {…}`,
 * `defineConfig({…})`, or a top-level `const config = {…}` exported by name.
 */
function findConfigObject(ast: AstNode): AstNode | undefined {
  const program = (ast.program as AstNode | undefined) ?? ast;
  const body = (program.body as AstNode[]) ?? [];
  const consts = new Map<string, AstNode>();
  for (const stmt of body) {
    if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations as AstNode[]) {
        const id = d.id as AstNode;
        if (id.type === 'Identifier' && d.init) consts.set(String(id.name), unwrap(d.init as AstNode));
      }
    }
  }
  const resolve = (node: AstNode | undefined): AstNode | undefined => {
    if (!node) return undefined;
    const n = unwrap(node);
    if (n.type === 'ObjectExpression') return n;
    if (n.type === 'Identifier') return resolve(consts.get(String(n.name)));
    if (n.type === 'CallExpression') {
      const arg = (n.arguments as AstNode[])[0];
      return arg ? resolve(arg) : undefined;
    }
    return undefined;
  };
  for (const stmt of body) {
    if (stmt.type === 'ExportDefaultDeclaration') return resolve(stmt.declaration as AstNode);
    if (stmt.type === 'ExpressionStatement') {
      const e = unwrap(stmt.expression as AstNode);
      if (e.type === 'AssignmentExpression') {
        const left = e.left as AstNode;
        const isModuleExports =
          left.type === 'MemberExpression' &&
          (left.object as AstNode).type === 'Identifier' &&
          (left.object as AstNode).name === 'module' &&
          keyName({ type: 'ObjectProperty', key: left.property, computed: left.computed }) === 'exports';
        if (isModuleExports) return resolve(e.right as AstNode);
      }
    }
  }
  return undefined;
}

// ── Workspace scan ───────────────────────────────────────────────────────────

const MAX_FILE_BYTES = 512 * 1024;
const MAX_CSS_FILES = 200;

/**
 * Reads tokens from the given candidate files plus every CSS file in the
 * workspace (up to a limit), in a stable order.
 */
export async function extractWorkspaceTokens(root: string, candidates: readonly string[] = [], signal?: AbortSignal): Promise<TokenReport> {
  const files = new Set<string>(candidates);
  let cssCount = 0;
  for await (const entry of walk(root, { include: ['**/*.css', '**/*.scss', '**/tokens.json', '**/*.tokens.json', '**/design-tokens.json'], ...(signal ? { signal } : {}) })) {
    if (entry.type !== 'file') continue;
    if (/\.s?css$/.test(entry.relative) && ++cssCount > MAX_CSS_FILES) continue;
    files.add(entry.relative);
  }
  const report: TokenReport = { tokens: [], sources: [], skipped: [] };
  for (const rel of [...files].sort()) {
    const abs = path.join(root, rel);
    let size: number;
    try {
      size = (await stat(abs)).size;
    } catch {
      continue;
    }
    if (size > MAX_FILE_BYTES) {
      report.skipped.push({ source: rel, name: '(file)', reason: 'larger than 512 KiB' });
      continue;
    }
    const text = stripBom(await readFile(abs, 'utf8'));
    let found: DesignToken[] = [];
    if (/\.s?css$/.test(rel)) found = extractCssTokens(text, rel);
    else if (rel.endsWith('.json') && !rel.endsWith('components.json')) {
      try {
        found = extractJsonTokens(JSON.parse(text), rel);
      } catch {
        report.skipped.push({ source: rel, name: '(file)', reason: 'invalid JSON' });
      }
    } else if (/tailwind\.config\.[cm]?[jt]s$/.test(rel)) {
      const r = extractTailwindConfigTokens(text, rel);
      found = r.tokens;
      report.skipped.push(...r.skipped);
    }
    if (found.length > 0) {
      report.sources.push(rel);
      report.tokens.push(...found);
    }
  }
  return report;
}
