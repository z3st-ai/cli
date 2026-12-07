import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathExists, stripBom } from '@zest/core';

export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun';

export interface ProjectInfo {
  root: string;
  name: string | null;
  hasPackageJson: boolean;
  packageManager: PackageManager | null;
  /** Detected frameworks, most specific first (e.g. ["next", "react"]). */
  frameworks: string[];
  language: 'typescript' | 'javascript' | null;
  styling: string[];
  uiLibraries: string[];
  scripts: Record<string, string>;
  /** The script that starts a dev server, as a full command (e.g. "pnpm run dev"). */
  devCommand: string | null;
  /** Plain HTML entry points at the root or in common folders. */
  htmlEntries: string[];
  componentDirs: string[];
  /** Files that likely define design tokens (theme config, token JSON, global CSS). */
  tokenSources: string[];
  monorepo: boolean;
  git: boolean;
  zestMd: boolean;
}

interface PackageJson {
  name?: string;
  packageManager?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: unknown;
}

/** [framework, dependency that indicates it], most specific first. */
const FRAMEWORKS: Array<[string, string]> = [
  ['next', 'next'],
  ['remix', '@remix-run/react'],
  ['react-router', '@react-router/dev'],
  ['gatsby', 'gatsby'],
  ['nuxt', 'nuxt'],
  ['sveltekit', '@sveltejs/kit'],
  ['astro', 'astro'],
  ['solid-start', '@solidjs/start'],
  ['qwik', '@builder.io/qwik'],
  ['angular', '@angular/core'],
  ['vue', 'vue'],
  ['svelte', 'svelte'],
  ['solid', 'solid-js'],
  ['preact', 'preact'],
  ['react', 'react'],
  ['lit', 'lit'],
  ['vite', 'vite'],
];

const STYLING: Array<[string, string[]]> = [
  ['tailwind', ['tailwindcss', '@tailwindcss/vite', '@tailwindcss/postcss']],
  ['unocss', ['unocss']],
  ['styled-components', ['styled-components']],
  ['emotion', ['@emotion/react', '@emotion/styled']],
  ['vanilla-extract', ['@vanilla-extract/css']],
  ['sass', ['sass', 'sass-embedded']],
  ['less', ['less']],
  ['stitches', ['@stitches/react']],
  ['panda', ['@pandacss/dev']],
];

const UI_LIBRARIES: Array<[string, string[]]> = [
  ['radix', ['@radix-ui/react-slot', '@radix-ui/themes', 'radix-ui']],
  ['mui', ['@mui/material']],
  ['chakra', ['@chakra-ui/react']],
  ['mantine', ['@mantine/core']],
  ['antd', ['antd']],
  ['headlessui', ['@headlessui/react', '@headlessui/vue']],
  ['shadcn-vue', ['shadcn-vue']],
  ['vuetify', ['vuetify']],
  ['daisyui', ['daisyui']],
];

const LOCKFILES: Array<[string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
];

const COMPONENT_DIRS = ['src/components', 'components', 'app/components', 'src/app/components', 'src/lib/components', 'src/ui', 'ui'];
const TOKEN_CANDIDATES = [
  'tailwind.config.ts',
  'tailwind.config.js',
  'tailwind.config.mjs',
  'tailwind.config.cjs',
  'design-tokens.json',
  'tokens.json',
  'src/tokens.json',
  'src/styles/tokens.css',
  'src/styles/globals.css',
  'src/app/globals.css',
  'app/globals.css',
  'src/index.css',
  'src/global.css',
  'styles/globals.css',
  'src/theme.ts',
  'theme.ts',
  'components.json',
  '.zest/design-tokens.json',
];
const HTML_DIRS = ['', 'public', 'src', 'site', 'docs'];

/**
 * Reads the project's own metadata (package.json, lockfiles, well-known files)
 * without executing anything. Detection is by declared dependency and file
 * presence; it reports what it found, not guesses.
 */
export async function inspectProject(root: string): Promise<ProjectInfo> {
  const pkg = await readPackageJson(root);
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const has = (name: string): boolean => name in deps;

  const frameworks = FRAMEWORKS.filter(([, dep]) => has(dep)).map(([name]) => name);
  const styling = STYLING.filter(([, d]) => d.some(has)).map(([name]) => name);
  if (!styling.includes('tailwind') && (await anyExists(root, TOKEN_CANDIDATES.filter((f) => f.startsWith('tailwind.config'))))) {
    styling.unshift('tailwind');
  }
  const uiLibraries = UI_LIBRARIES.filter(([, d]) => d.some(has)).map(([name]) => name);
  if (await pathExists(path.join(root, 'components.json'))) uiLibraries.unshift('shadcn');

  const packageManager = await detectPackageManager(root, pkg);
  const scripts = pkg?.scripts ?? {};
  const devScript = ['dev', 'start', 'serve', 'preview'].find((s) => typeof scripts[s] === 'string');
  const devCommand = devScript ? runCommand(packageManager ?? 'npm', devScript) : null;

  const htmlEntries: string[] = [];
  for (const dir of HTML_DIRS) {
    const names = await readdir(path.join(root, dir)).catch(() => [] as string[]);
    for (const n of names.sort()) if (/\.html?$/i.test(n)) htmlEntries.push(dir ? `${dir}/${n}` : n);
  }

  const language = has('typescript') || (await pathExists(path.join(root, 'tsconfig.json'))) ? 'typescript' : pkg ? 'javascript' : null;
  return {
    root,
    name: pkg?.name ?? null,
    hasPackageJson: pkg !== undefined,
    packageManager,
    frameworks: frameworks.length === 0 && htmlEntries.length > 0 ? ['static-html'] : frameworks,
    language,
    styling: styling.length === 0 && (htmlEntries.length > 0 || pkg) ? ['css'] : styling,
    uiLibraries,
    scripts,
    devCommand,
    htmlEntries,
    componentDirs: await existing(root, COMPONENT_DIRS),
    tokenSources: await existing(root, TOKEN_CANDIDATES),
    monorepo: Boolean(pkg?.workspaces) || (await pathExists(path.join(root, 'pnpm-workspace.yaml'))),
    git: await pathExists(path.join(root, '.git')),
    zestMd: await pathExists(path.join(root, 'ZEST.md')),
  };
}

export function runCommand(pm: PackageManager, script: string): string {
  return pm === 'npm' ? `npm run ${script}` : `${pm} run ${script}`;
}

async function readPackageJson(root: string): Promise<PackageJson | undefined> {
  try {
    const parsed = JSON.parse(stripBom(await readFile(path.join(root, 'package.json'), 'utf8'))) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as PackageJson) : undefined;
  } catch {
    return undefined;
  }
}

async function detectPackageManager(root: string, pkg: PackageJson | undefined): Promise<PackageManager | null> {
  const declared = pkg?.packageManager?.split('@')[0];
  if (declared === 'pnpm' || declared === 'npm' || declared === 'yarn' || declared === 'bun') return declared;
  for (const [file, pm] of LOCKFILES) if (await pathExists(path.join(root, file))) return pm;
  return pkg ? 'npm' : null;
}

async function existing(root: string, candidates: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const c of candidates) if (await pathExists(path.join(root, c))) out.push(c);
  return out;
}

async function anyExists(root: string, candidates: string[]): Promise<boolean> {
  return (await existing(root, candidates)).length > 0;
}
