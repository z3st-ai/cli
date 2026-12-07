import { mkdir, open, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ZestError, isAbortError, writeFileAtomic } from '@zest/core';
import { walk } from '@zest/workspace';
import { formatBytes } from './files.js';
import { defineTool } from './types.js';

const ASSET_EXTENSIONS = /\.(png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|mp4|webm)$/i;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const DOWNLOAD_TYPES = /^(image\/|font\/|video\/(mp4|webm)|application\/(font-woff2?|x-font-ttf|octet-stream))/i;

export interface ImageSize {
  width: number;
  height: number;
  format: 'png' | 'jpeg' | 'gif' | 'webp' | 'svg';
}

/** Reads image dimensions from the file header (PNG, JPEG, GIF, WebP) or SVG attributes. */
export function imageSize(bytes: Uint8Array): ImageSize | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('ascii', 12, 16) === 'IHDR') {
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), format: 'png' };
  }
  if (b.length >= 10 && (b.toString('ascii', 0, 6) === 'GIF87a' || b.toString('ascii', 0, 6) === 'GIF89a')) {
    return { width: b.readUInt16LE(6), height: b.readUInt16LE(8), format: 'gif' };
  }
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3), format: 'webp' };
    if (chunk === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff, format: 'webp' };
    if (chunk === 'VP8L') {
      const bits = b.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, format: 'webp' };
    }
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < b.length) {
      if (b[offset] !== 0xff) return undefined;
      const marker = b[offset + 1]!;
      const length = b.readUInt16BE(offset + 2);
      // Start-of-frame markers, excluding DHT (C4), JPG (C8) and DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: b.readUInt16BE(offset + 5), width: b.readUInt16BE(offset + 7), format: 'jpeg' };
      }
      offset += 2 + length;
    }
    return undefined;
  }
  const head = b.toString('utf8', 0, Math.min(b.length, 4096));
  const svg = /<svg\b[^>]*>/i.exec(head);
  if (svg) {
    const attr = (name: string): number | undefined => {
      const m = new RegExp(`\\b${name}\\s*=\\s*["']\\s*([\\d.]+)(px)?\\s*["']`, 'i').exec(svg[0]);
      return m ? Number(m[1]) : undefined;
    };
    const viewBox = /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(svg[0]);
    const width = attr('width') ?? (viewBox ? Number(viewBox[1]) : undefined);
    const height = attr('height') ?? (viewBox ? Number(viewBox[2]) : undefined);
    if (width && height) return { width, height, format: 'svg' };
  }
  return undefined;
}

async function readHead(file: string, bytes = 64 * 1024): Promise<Uint8Array> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const AssetSchema = z.object({
  path: z.string(),
  bytes: z.number(),
  width: z.number().optional(),
  height: z.number().optional(),
  format: z.string().optional(),
});

export const manageAssetsTool = defineTool({
  name: 'manage_assets',
  description:
    'Work with image, font and video assets. "list" finds assets in the workspace with their size and pixel dimensions. ' +
    '"download" saves a remote asset (for example an image from a generated design) into the workspace. "delete" removes an asset file.',
  readOnly: false,
  timeoutMs: 120_000,
  input: z.discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('list'),
      path: z.string().default('.').describe('Folder to search, relative to the workspace root.'),
      limit: z.number().int().min(1).max(2000).default(300),
    }),
    z.strictObject({
      action: z.literal('download'),
      url: z.url({ protocol: /^https?$/ }).describe('http(s) URL of the asset.'),
      to: z.string().min(1).describe('Destination file, relative to the workspace root, e.g. "public/images/hero.jpg".'),
    }),
    z.strictObject({ action: z.literal('delete'), path: z.string().min(1) }),
  ]),
  output: z.discriminatedUnion('action', [
    z.object({ action: z.literal('list'), assets: z.array(AssetSchema), truncated: z.boolean() }),
    z.object({ action: z.literal('download'), asset: AssetSchema, contentType: z.string(), backupId: z.string().optional() }),
    z.object({ action: z.literal('delete'), path: z.string(), backupId: z.string().optional() }),
  ]),
  async prepare(input, ctx) {
    if (input.action === 'list') {
      const r = await ctx.workspace.resolveInside(input.path);
      return { checks: [{ effect: 'read' as const, summary: `List assets in ${r.relative}`, paths: [{ path: r.real, inside: true }] }], state: r };
    }
    if (input.action === 'download') {
      const r = await ctx.workspace.resolve(input.to);
      return {
        checks: [
          { effect: 'network' as const, summary: `Download ${input.url}`, url: input.url },
          { effect: 'write' as const, summary: `Save it as ${r.relative ?? r.real}`, paths: [{ path: r.real, inside: r.inside }] },
        ],
        state: r,
      };
    }
    const r = await ctx.workspace.resolve(input.path);
    if (!r.exists) throw new ZestError('not_found', `${input.path} does not exist.`);
    return { checks: [{ effect: 'destructive' as const, summary: `Delete ${r.relative ?? r.real}`, paths: [{ path: r.real, inside: r.inside }] }], state: r };
  },
  async run(input, r, ctx) {
    if (input.action === 'list') {
      const assets: Array<z.infer<typeof AssetSchema>> = [];
      let truncated = false;
      for await (const e of walk(ctx.workspace.root, { ...(r.relative === '.' ? {} : { from: r.relative }), signal: ctx.signal })) {
        if (e.type !== 'file' || !ASSET_EXTENSIONS.test(e.relative)) continue;
        if (assets.length === input.limit) {
          truncated = true;
          break;
        }
        const size = imageSize(await readHead(e.absolute));
        assets.push({ path: e.relative, bytes: e.size ?? 0, ...(size ? { width: size.width, height: size.height, format: size.format } : {}) });
      }
      return { action: 'list' as const, assets, truncated };
    }

    if (input.action === 'download') {
      const fetchImpl = ctx.fetchImpl ?? fetch;
      let response: Response;
      try {
        response = await fetchImpl(input.url, { signal: ctx.signal, redirect: 'follow' });
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw new ZestError('io_error', `Could not download ${input.url}: ${(error as Error).message}`, { cause: error });
      }
      if (!response.ok) throw new ZestError('io_error', `Downloading ${input.url} failed: HTTP ${response.status}.`);
      const contentType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim();
      if (!DOWNLOAD_TYPES.test(contentType)) {
        throw new ZestError('invalid_request', `${input.url} is ${contentType || 'of unknown type'}, not an image, font or video.`);
      }
      const declared = Number(response.headers.get('content-length') ?? 0);
      if (declared > MAX_DOWNLOAD_BYTES) throw new ZestError('invalid_request', `The asset is ${formatBytes(declared)}; the limit is 25 MiB.`);
      const bytes = await readLimited(response, MAX_DOWNLOAD_BYTES);
      const backup = r.exists ? await ctx.backups.save(r.real) : undefined;
      await mkdir(path.dirname(r.real), { recursive: true });
      await writeFileAtomic(r.real, bytes);
      const size = imageSize(bytes);
      return {
        action: 'download' as const,
        asset: { path: r.relative ?? r.real, bytes: bytes.length, ...(size ? { width: size.width, height: size.height, format: size.format } : {}) },
        contentType,
        ...(backup ? { backupId: backup.id } : {}),
      };
    }

    if ((await stat(r.real)).isDirectory()) throw new ZestError('invalid_request', `${input.path} is a folder; manage_assets deletes files only.`);
    const backup = await ctx.backups.save(r.real);
    await rm(r.real);
    return { action: 'delete' as const, path: r.relative ?? r.real, ...(backup ? { backupId: backup.id } : {}) };
  },
  toModel(o) {
    if (o.action === 'list') {
      const lines = o.assets.map((a) => `${a.path} (${formatBytes(a.bytes)}${a.width ? `, ${a.width}×${a.height}` : ''})`);
      return [{ type: 'text', text: (lines.length ? lines.join('\n') : 'No assets found.') + (o.truncated ? '\n[More assets exist; narrow the path.]' : '') }];
    }
    if (o.action === 'download') {
      return [{ type: 'text', text: `Saved ${o.asset.path} (${o.contentType}, ${formatBytes(o.asset.bytes)}${o.asset.width ? `, ${o.asset.width}×${o.asset.height}` : ''}).` }];
    }
    return [{ type: 'text', text: `Deleted ${o.path} (a backup was kept).` }];
  },
});

async function readLimited(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.length;
    if (total > limit) throw new ZestError('invalid_request', `The asset is larger than ${formatBytes(limit)}.`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
