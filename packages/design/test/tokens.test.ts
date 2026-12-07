import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { categorize, extractCssTokens, extractJsonTokens, extractTailwindConfigTokens, extractWorkspaceTokens } from '@zest/design';

describe('CSS custom properties', () => {
  it('reads tokens with scope, category and line, ignoring comments and strings', () => {
    const css = `/* --not-a-token: 1px; */
:root {
  --color-brand: oklch(0.72 0.19 132);
  --font-sans: "Inter", system-ui, sans-serif;
  --space-4: 1rem;
  --radius-md: 6px;
  content: "--fake: 1";
}
.dark { --color-brand: #9be15d }
@media (prefers-color-scheme: dark) {
  :root { --surface: #0b0d0a; }
}
@theme inline {
  --breakpoint-md: 48rem;
  --shadow-card: 0 1px 2px rgb(0 0 0 / 0.08);
}
.btn { color: var(--color-brand); }
`;
    const tokens = extractCssTokens(css, 'src/app.css');
    expect(tokens.map((t) => [t.name, t.value, t.category, t.scope, t.source])).toEqual([
      ['--color-brand', 'oklch(0.72 0.19 132)', 'color', ':root', 'src/app.css:3'],
      ['--font-sans', '"Inter", system-ui, sans-serif', 'font-family', ':root', 'src/app.css:4'],
      ['--space-4', '1rem', 'spacing', ':root', 'src/app.css:5'],
      ['--radius-md', '6px', 'radius', ':root', 'src/app.css:6'],
      ['--color-brand', '#9be15d', 'color', '.dark', 'src/app.css:9'],
      ['--surface', '#0b0d0a', 'color', '@media (prefers-color-scheme: dark) :root', 'src/app.css:11'],
      ['--breakpoint-md', '48rem', 'breakpoint', '@theme', 'src/app.css:14'],
      ['--shadow-card', '0 1px 2px rgb(0 0 0 / 0.08)', 'shadow', '@theme', 'src/app.css:15'],
    ]);
  });

  it('categorizes unknown names by value', () => {
    expect(categorize('--x', '#fff')).toBe('color');
    expect(categorize('--x', 'cubic-bezier(0.2, 0, 0, 1)')).toBe('easing');
    expect(categorize('--x', '150ms')).toBe('duration');
    expect(categorize('--x', 'auto')).toBe('other');
  });
});

describe('token JSON', () => {
  it('reads W3C DTCG and Style Dictionary formats with inherited types', () => {
    const dtcg = { color: { $type: 'color', brand: { primary: { $value: '#9be15d' } } }, size: { gap: { $type: 'dimension', $value: '8px' } } };
    expect(extractJsonTokens(dtcg, 'tokens.json')).toEqual([
      { name: 'color.brand.primary', value: '#9be15d', category: 'color', source: 'tokens.json', scope: 'json' },
      { name: 'size.gap', value: '8px', category: 'spacing', source: 'tokens.json', scope: 'json' },
    ]);
    const sd = { font: { body: { value: 'Inter', type: 'fontFamily' } } };
    expect(extractJsonTokens(sd, 't.json')[0]).toMatchObject({ name: 'font.body', value: 'Inter', category: 'font-family' });
  });
});

describe('Tailwind v3 config', () => {
  it('reads literal theme values from TypeScript without executing it, and reports what it cannot read', () => {
    const source = `import type { Config } from 'tailwindcss';
import palette from './palette';
export default {
  content: ['./src/**/*.tsx'],
  theme: {
    screens: { md: '768px' },
    extend: {
      colors: { brand: { 500: '#9be15d', DEFAULT: \`#9be15d\` }, accent: palette.accent, ...palette.extra },
      fontFamily: { sans: ['Inter', 'system-ui'] },
      fontSize: { hero: ['3.5rem', { lineHeight: '1.05' }] },
      spacing: { 18: '4.5rem' },
      borderRadius: { card: require('./radius') },
    },
  },
  plugins: [],
} satisfies Config;
`;
    const { tokens, skipped } = extractTailwindConfigTokens(source, 'tailwind.config.ts');
    expect(tokens.map((t) => [t.name, t.value, t.category, t.scope])).toEqual([
      ['screens.md', '768px', 'breakpoint', 'tailwind.theme'],
      ['colors.brand.500', '#9be15d', 'color', 'tailwind.theme.extend'],
      ['colors.brand.DEFAULT', '#9be15d', 'color', 'tailwind.theme.extend'],
      ['fontFamily.sans', 'Inter, system-ui', 'font-family', 'tailwind.theme.extend'],
      ['fontSize.hero', '3.5rem', 'font-size', 'tailwind.theme.extend'],
      ['spacing.18', '4.5rem', 'spacing', 'tailwind.theme.extend'],
    ]);
    expect(tokens[0]!.source).toBe('tailwind.config.ts:6');
    expect(skipped.map((s) => [s.name, s.reason])).toEqual([
      ['colors.accent', 'a property reference is not a literal'],
      ['colors.…', 'spread of a value computed elsewhere'],
      ['borderRadius.card', 'a function call is not a literal'],
    ]);
  });

  it('handles module.exports, defineConfig and named constants', () => {
    expect(extractTailwindConfigTokens(`module.exports = { theme: { colors: { ink: '#111' } } }`, 'a.js').tokens).toHaveLength(1);
    expect(extractTailwindConfigTokens(`const config = { theme: { colors: { ink: '#111' } } }; export default config;`, 'b.mjs').tokens).toHaveLength(1);
    expect(extractTailwindConfigTokens(`export default defineConfig({ theme: { colors: { ink: '#111' } } })`, 'c.ts').tokens).toHaveLength(1);
    expect(extractTailwindConfigTokens(`export default makeConfig()`, 'd.ts').skipped[0]!.reason).toMatch(/no statically readable/);
  });
});


describe('workspace scan', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'zest-tokens-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('collects tokens from CSS, JSON and Tailwind config, skipping node_modules', async () => {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'lib'), { recursive: true });
    await writeFile(path.join(root, 'src', 'index.css'), ':root { --color-ink: #111; }');
    await writeFile(path.join(root, 'node_modules', 'lib', 'x.css'), ':root { --color-vendor: red; }');
    await writeFile(path.join(root, 'tokens.json'), JSON.stringify({ space: { sm: { $value: '4px', $type: 'dimension' } } }));
    await writeFile(path.join(root, 'tailwind.config.js'), `module.exports = { theme: { extend: { borderRadius: { card: '10px' } } } }`);
    const report = await extractWorkspaceTokens(root, ['tailwind.config.js']);
    expect(report.sources).toEqual(['src/index.css', 'tailwind.config.js', 'tokens.json']);
    expect(report.tokens.map((t) => t.name)).toEqual(['--color-ink', 'borderRadius.card', 'space.sm']);
  });
});
