import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ZestError, stripBom, writeFileAtomic, type ImageMediaType } from '@zest/core';
import { isBinaryFile, searchFiles, walk } from '@zest/workspace';
import { defineTool, type ModelContent, type ToolCallContext } from './types.js';

const READ_DEFAULT_LINES = 2000;
const MAX_LINE_CHARS = 2000;
const MAX_TEXT_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const IMAGE_TYPES: Record<string, ImageMediaType> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

async function resolveForRead(ctx: ToolCallContext, p: string): Promise<{ real: string; relative: string | undefined; inside: boolean }> {
  const r = await ctx.workspace.resolve(p);
  if (!r.exists) throw new ZestError('not_found', `${p} does not exist.`);
  return r;
}

const display = (r: { relative: string | undefined; real: string }): string => r.relative ?? r.real;

// ── read_file ────────────────────────────────────────────────────────────────

export const readFileTool = defineTool({
  name: 'read_file',
  description:
    'Read a text file from the workspace (or, with permission, elsewhere). Returns numbered lines; use offset and limit for long files. ' +
    'Image files (PNG, JPEG, WebP, GIF) are returned as images so you can look at them.',
  readOnly: true,
  input: z.strictObject({
    path: z.string().min(1).describe('File path, relative to the workspace root or absolute.'),
    offset: z.number().int().min(1).optional().describe('First line to return (1-based). Default 1.'),
    limit: z.number().int().min(1).max(10_000).optional().describe(`Number of lines. Default ${READ_DEFAULT_LINES}.`),
  }),
  output: z.object({
    path: z.string(),
    kind: z.enum(['text', 'image']),
    content: z.string(),
    startLine: z.number(),
    endLine: z.number(),
    totalLines: z.number(),
    truncated: z.boolean(),
    mediaType: z.string().optional(),
    bytes: z.number(),
  }),
  async prepare(input, ctx) {
    const r = await resolveForRead(ctx, input.path);
    return { checks: [{ effect: 'read', summary: `Read ${display(r)}`, paths: [{ path: r.real, inside: r.inside }] }], state: r };
  },
  async run(input, r) {
    const s = await stat(r.real);
    if (s.isDirectory()) throw new ZestError('invalid_request', `${input.path} is a directory; use list_directory.`);
    const media = IMAGE_TYPES[path.extname(r.real).toLowerCase()];
    if (media) {
      if (s.size > MAX_IMAGE_BYTES) throw new ZestError('invalid_request', `${input.path} is ${Math.round(s.size / 1024)} KiB; images over 5 MiB are not read.`);
      const data = (await readFile(r.real)).toString('base64');
      return { path: display(r), kind: 'image' as const, content: data, startLine: 0, endLine: 0, totalLines: 0, truncated: false, mediaType: media, bytes: s.size };
    }
    if (s.size > MAX_TEXT_BYTES) throw new ZestError('invalid_request', `${input.path} is larger than 10 MiB; search it with search_files instead.`);
    if (await isBinaryFile(r.real)) throw new ZestError('invalid_request', `${input.path} is a binary file.`);
    const lines = stripBom(await readFile(r.real, 'utf8')).split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    const start = input.offset ?? 1;
    const count = input.limit ?? READ_DEFAULT_LINES;
    const slice = lines.slice(start - 1, start - 1 + count);
    let clipped = false;
    const content = slice
      .map((line) => {
        if (line.length <= MAX_LINE_CHARS) return line;
        clipped = true;
        return `${line.slice(0, MAX_LINE_CHARS)}… [line truncated]`;
      })
      .join('\n');
    const endLine = start - 1 + slice.length;
    return { path: display(r), kind: 'text' as const, content, startLine: slice.length ? start : 0, endLine, totalLines: lines.length, truncated: clipped || endLine < lines.length, bytes: s.size };
  },
  toModel(o): ModelContent {
    if (o.kind === 'image') return [{ type: 'image', source: { kind: 'base64', mediaType: o.mediaType as ImageMediaType, data: o.content }, label: o.path }];
    if (o.totalLines === 0) return [{ type: 'text', text: `${o.path} is empty.` }];
    const width = String(o.endLine).length;
    const numbered = o.content
      .split('\n')
      .map((line, i) => `${String(o.startLine + i).padStart(width)}\t${line}`)
      .join('\n');
    const more = o.endLine < o.totalLines ? `\n[Lines ${o.startLine}–${o.endLine} of ${o.totalLines}. Use offset ${o.endLine + 1} to continue.]` : '';
    return [{ type: 'text', text: `${o.path}\n${numbered}${more}` }];
  },
});

// ── write_file ───────────────────────────────────────────────────────────────

export const writeFileTool = defineTool({
  name: 'write_file',
  description:
    'Create a file or replace its whole content. Parent folders are created. The previous content of an existing file is backed up. ' +
    'Prefer edit_file for changing part of an existing file.',
  readOnly: false,
  input: z.strictObject({
    path: z.string().min(1).describe('File path, relative to the workspace root.'),
    content: z.string().describe('The complete new content.'),
  }),
  output: z.object({ path: z.string(), bytes: z.number(), created: z.boolean(), backupId: z.string().optional() }),
  async prepare(input, ctx) {
    const r = await ctx.workspace.resolve(input.path);
    return {
      checks: [{ effect: 'write', summary: `${r.exists ? 'Overwrite' : 'Create'} ${display(r)}`, paths: [{ path: r.real, inside: r.inside }] }],
      state: r,
    };
  },
  async run(input, r, ctx) {
    if (r.exists && (await stat(r.real)).isDirectory()) throw new ZestError('invalid_request', `${input.path} is a directory.`);
    const backup = r.exists ? await ctx.backups.save(r.real) : undefined;
    await mkdir(path.dirname(r.real), { recursive: true });
    await writeFileAtomic(r.real, input.content);
    return { path: display(r), bytes: Buffer.byteLength(input.content), created: !r.exists, ...(backup ? { backupId: backup.id } : {}) };
  },
  toModel: (o) => [{ type: 'text', text: `${o.created ? 'Created' : 'Wrote'} ${o.path} (${o.bytes} bytes).` }],
});

// ── edit_file ────────────────────────────────────────────────────────────────

const EditSchema = z.strictObject({
  oldText: z.string().min(1).describe('Exact text to replace, including indentation. Must occur exactly once unless replaceAll is true.'),
  newText: z.string().describe('Replacement text.'),
  replaceAll: z.boolean().optional().describe('Replace every occurrence.'),
});

export const editFileTool = defineTool({
  name: 'edit_file',
  description:
    'Replace exact text in an existing file. Edits apply in order; if any edit does not match, nothing is written. ' +
    'Line endings and a byte-order mark are preserved. Read the file first so oldText matches exactly.',
  readOnly: false,
  input: z.strictObject({
    path: z.string().min(1).describe('File path, relative to the workspace root.'),
    edits: z.array(EditSchema).min(1).max(100),
  }),
  output: z.object({
    path: z.string(),
    replacements: z.number(),
    changes: z.array(z.object({ line: z.number(), removedLines: z.number(), addedLines: z.number() })),
    backupId: z.string().optional(),
  }),
  async prepare(input, ctx) {
    const r = await resolveForRead(ctx, input.path);
    return { checks: [{ effect: 'write', summary: `Edit ${display(r)}`, paths: [{ path: r.real, inside: r.inside }] }], state: r };
  },
  async run(input, r, ctx) {
    const raw = await readFile(r.real, 'utf8');
    const bom = raw.startsWith('﻿');
    let text = bom ? raw.slice(1) : raw;
    const crlf = /\r\n/.test(text) && !/(^|[^\r])\n/.test(text);
    const toFile = (s: string): string => (crlf ? s.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') : s);
    const changes: Array<{ line: number; removedLines: number; addedLines: number }> = [];
    let replacements = 0;
    for (const [i, edit] of input.edits.entries()) {
      const oldText = toFile(edit.oldText);
      const newText = toFile(edit.newText);
      const count = occurrences(text, oldText);
      if (count === 0) {
        throw new ZestError('invalid_request', `Edit ${i + 1}: oldText was not found in ${input.path}${input.edits.length > 1 ? ' (after the earlier edits)' : ''}. Nothing was written.`, {
          hint: 'Read the file again and copy the exact text, including whitespace.',
        });
      }
      if (count > 1 && !edit.replaceAll) {
        throw new ZestError('invalid_request', `Edit ${i + 1}: oldText occurs ${count} times in ${input.path}. Nothing was written.`, {
          hint: 'Include more surrounding text so it is unique, or set replaceAll.',
        });
      }
      let from = 0;
      for (;;) {
        const at = text.indexOf(oldText, from);
        if (at === -1) break;
        changes.push({ line: lineAt(text, at), removedLines: lineCount(oldText), addedLines: lineCount(newText) });
        text = text.slice(0, at) + newText + text.slice(at + oldText.length);
        replacements++;
        from = at + newText.length;
        if (!edit.replaceAll) break;
      }
    }
    const backup = await ctx.backups.save(r.real);
    await writeFileAtomic(r.real, (bom ? '﻿' : '') + text);
    return { path: display(r), replacements, changes, ...(backup ? { backupId: backup.id } : {}) };
  },
  toModel: (o) => [{ type: 'text', text: `Edited ${o.path}: ${o.replacements} replacement${o.replacements === 1 ? '' : 's'} (at line${o.changes.length === 1 ? '' : 's'} ${o.changes.map((c) => c.line).join(', ')}).` }],
});

function occurrences(text: string, needle: string): number {
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count++;
  return count;
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function lineCount(text: string): number {
  return text === '' ? 0 : text.split('\n').length;
}

// ── list_directory ───────────────────────────────────────────────────────────

export const listDirectoryTool = defineTool({
  name: 'list_directory',
  description:
    'List files and folders, honoring .gitignore (node_modules, .git and Zest state are never listed). ' +
    'Use depth to see nested folders and glob to filter files, for example "src/**/*.tsx".',
  readOnly: true,
  input: z.strictObject({
    path: z.string().default('.').describe('Folder, relative to the workspace root. Default: the root.'),
    depth: z.number().int().min(1).max(10).default(2).describe('How many levels to descend. Default 2.'),
    glob: z.array(z.string()).optional().describe('Only files matching these globs (relative to the workspace root).'),
    includeIgnored: z.boolean().default(false).describe('Also list files .gitignore excludes.'),
    limit: z.number().int().min(1).max(5000).default(500),
  }),
  output: z.object({
    path: z.string(),
    entries: z.array(z.object({ path: z.string(), type: z.enum(['file', 'directory', 'symlink']), size: z.number().optional() })),
    truncated: z.boolean(),
  }),
  async prepare(input, ctx) {
    const r = await ctx.workspace.resolveInside(input.path);
    if (!r.exists) throw new ZestError('not_found', `${input.path} does not exist.`);
    return { checks: [{ effect: 'read', summary: `List ${r.relative}`, paths: [{ path: r.real, inside: true }] }], state: r };
  },
  async run(input, r, ctx) {
    const entries: Array<{ path: string; type: 'file' | 'directory' | 'symlink'; size?: number }> = [];
    let truncated = false;
    for await (const e of walk(ctx.workspace.root, {
      ...(r.relative === '.' ? {} : { from: r.relative }),
      maxDepth: input.depth,
      includeIgnored: input.includeIgnored,
      ...(input.glob ? { include: input.glob } : {}),
      maxEntries: input.limit + 1,
      signal: ctx.signal,
    })) {
      if (entries.length === input.limit) {
        truncated = true;
        break;
      }
      entries.push({ path: e.relative, type: e.type, ...(e.size === undefined ? {} : { size: e.size }) });
    }
    return { path: r.relative, entries, truncated };
  },
  toModel: (o) => [
    {
      type: 'text',
      text:
        (o.entries.length === 0 ? `${o.path}: no entries.` : o.entries.map((e) => (e.type === 'directory' ? `${e.path}/` : e.type === 'symlink' ? `${e.path} -> (link)` : `${e.path} (${formatBytes(e.size ?? 0)})`)).join('\n')) +
        (o.truncated ? `\n[Showing the first ${o.entries.length} entries. Narrow the path or glob to see more.]` : ''),
    },
  ],
});

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

// ── search_files ─────────────────────────────────────────────────────────────

export const searchFilesTool = defineTool({
  name: 'search_files',
  description:
    'Search file contents in the workspace for text or a regular expression, honoring .gitignore. Returns file, line and column of each match. ' +
    'Binary and very large files are skipped.',
  readOnly: true,
  timeoutMs: 120_000,
  input: z.strictObject({
    query: z.string().min(1),
    regex: z.boolean().default(false).describe('Treat query as a JavaScript regular expression.'),
    caseSensitive: z.boolean().default(false),
    path: z.string().default('.').describe('Folder to search, relative to the workspace root.'),
    glob: z.array(z.string()).optional().describe('Only files matching these globs, e.g. ["**/*.css"].'),
    maxResults: z.number().int().min(1).max(1000).default(100),
  }),
  output: z.object({
    matches: z.array(z.object({ path: z.string(), line: z.number(), column: z.number(), text: z.string() })),
    filesSearched: z.number(),
    truncated: z.boolean(),
    skipped: z.object({ binary: z.number(), large: z.number() }),
  }),
  async prepare(input, ctx) {
    const r = await ctx.workspace.resolveInside(input.path);
    return { checks: [{ effect: 'read', summary: `Search ${r.relative} for ${JSON.stringify(input.query)}`, paths: [{ path: r.real, inside: true }] }], state: r };
  },
  async run(input, r, ctx) {
    return searchFiles(ctx.workspace.root, {
      query: input.query,
      regex: input.regex,
      caseSensitive: input.caseSensitive,
      ...(r.relative === '.' ? {} : { from: r.relative }),
      ...(input.glob ? { include: input.glob } : {}),
      maxResults: input.maxResults,
      signal: ctx.signal,
    });
  },
  toModel: (o) => [
    {
      type: 'text',
      text:
        (o.matches.length === 0 ? `No matches (${o.filesSearched} files searched).` : o.matches.map((m) => `${m.path}:${m.line}:${m.column}: ${m.text.trim()}`).join('\n')) +
        (o.truncated ? `\n[Stopped at ${o.matches.length} matches. Narrow the search to see more.]` : ''),
    },
  ],
});
