import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { ZestError } from '@zest/core';
import { toPosix } from '@zest/workspace';
import { requireRenderer, type Run } from './runtime.js';

export interface PreviewOutput {
  id: string;
  kind: 'static' | 'dev';
  url: string;
  root: string;
  command?: string;
  reused: boolean;
}

export interface ResolvedTarget {
  /** What the user asked for, as given. */
  input: string | null;
  /** The URL that gets rendered. */
  url: string;
  /** How it is served. */
  kind: 'url' | 'file' | 'static' | 'dev';
  preview?: PreviewOutput;
}

export interface TargetOptions {
  /** Force the dev server or a static server for a folder. */
  mode?: 'auto' | 'dev' | 'static';
  /** Dev-server command (overrides preview.command and package.json). */
  command?: string;
}

const isUrl = (t: string): boolean => /^https?:\/\//i.test(t) || /^file:/i.test(t);

async function firstHtml(dir: string): Promise<string | undefined> {
  const names = (await readdir(dir)).filter((n) => /\.html?$/i.test(n)).sort();
  return names.includes('index.html') ? 'index.html' : names[0];
}

/**
 * Turns a command's target into a URL, through the same tools (and so the
 * same permission checks) the agent uses:
 * - a URL is opened as is;
 * - an HTML file is served from the workspace root, so its relative links work;
 * - a folder with HTML is served statically; a source folder (e.g. ./src) or
 *   no target means the project's dev server, or a static server when the
 *   project has none.
 */
export async function resolveTarget(run: Run, target: string | undefined, options: TargetOptions = {}): Promise<ResolvedTarget> {
  requireRenderer(run);
  const t = target?.trim();
  if (t && isUrl(t)) {
    const nav = await run.tool<{ url: string }>('browser_navigate', { target: t });
    return { input: t, url: nav.url, kind: 'url' };
  }

  if (t) {
    const abs = path.resolve(run.base.cwd, t);
    const resolved = await run.workspace.resolveInside(abs);
    if (!resolved.exists) throw new ZestError('not_found', `${t} does not exist.`);
    const info = await stat(resolved.real);
    if (info.isFile()) {
      if (!/\.html?$/i.test(resolved.real)) throw new ZestError('usage', `${t} is not an HTML file. Pass an .html file, a folder, or a URL.`);
      const nav = await run.tool<{ url: string }>('browser_navigate', { target: resolved.relative });
      return { input: t, url: nav.url, kind: 'file' };
    }
    const html = options.mode === 'dev' ? undefined : await firstHtml(resolved.real);
    if (html || options.mode === 'static') {
      const preview = await run.tool<PreviewOutput>('start_preview', { mode: 'static', path: resolved.relative });
      const url = new URL(html ? encodeURIComponent(html) : '', preview.url).href;
      await run.tool('browser_navigate', { target: `${preview.id}/${html ?? ''}` });
      return { input: t, url, kind: 'static', preview };
    }
    // A folder without HTML is source code: render the project that builds it.
    return devOrStatic(run, t, options, `${toPosix(resolved.relative)} has no HTML file`);
  }
  return devOrStatic(run, null, options, 'the project has no HTML file at its root');
}

async function devOrStatic(run: Run, input: string | null, options: TargetOptions, why: string): Promise<ResolvedTarget> {
  const hasDev = Boolean(options.command ?? run.renderer?.preview.command ?? run.project.devCommand);
  if (options.mode === 'dev' || (options.mode !== 'static' && hasDev)) {
    const preview = await run.tool<PreviewOutput>('start_preview', { mode: 'dev', path: '.', ...(options.command ? { command: options.command } : {}) });
    await run.tool('browser_navigate', { target: preview.id });
    return { input, url: preview.url, kind: 'dev', preview };
  }
  const entry = run.project.htmlEntries[0];
  if (!entry) {
    throw new ZestError('not_found', `Nothing to render: ${why}, and no dev-server command was found.`, {
      hint: 'Pass an HTML file, a folder with an index.html, or a URL; or set preview.command (for example "npm run dev").',
    });
  }
  const nav = await run.tool<{ url: string }>('browser_navigate', { target: entry });
  return { input, url: nav.url, kind: 'file' };
}
