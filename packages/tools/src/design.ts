import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ZestError, writeFileAtomic } from '@zest/core';
import { defineTool, type ToolCallContext } from './types.js';

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif' };
/** The largest image any supported generator accepts (Juice-1 documents 20 MB each). */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function design(ctx: ToolCallContext) {
  if (!ctx.design) {
    throw new ZestError('unsupported', 'No design model is configured for this run.', { hint: 'models.design "auto" uses the orchestration model; or set it to any provider/model, or to a design service such as juice/juice-1.' });
  }
  return ctx.design;
}

type ImageRef = { kind: 'url'; value: string } | { kind: 'file'; real: string; relative: string; mediaType: string };

export const generateDesignTool = defineTool({
  name: 'generate_design',
  description:
    'Generate a complete, responsive HTML page with the design model from a written brief, and save it in the workspace. ' +
    'Use it for new pages and screens or a full redesign; edit files directly for targeted changes. ' +
    'Write the brief like a design lead: purpose, audience, content and sections, brand and tokens to use, constraints. ' +
    'To refine an earlier result, pass its generation id in referenceIds (the model sees that page and its HTML) and say exactly what to change; ' +
    'screenshots (workspace paths) can go in images. Each call counts against the run\'s design-generation budget and can take minutes.',
  readOnly: false,
  timeoutMs: 70 * 60_000,
  input: z.strictObject({
    prompt: z.string().min(1).max(32_000),
    output: z.string().min(1).describe('HTML file to write, relative to the workspace root, e.g. "designs/pricing.html".'),
    images: z.array(z.string().min(1)).max(4).optional().describe('Reference images: https URLs, data URLs, or image files in the workspace (e.g. a screenshot path).'),
    referenceIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)).max(5).optional().describe('Earlier generation ids (from this tool\'s results) to build on.'),
    seed: z.number().int().min(0).max(2_147_483_647).optional(),
  }),
  output: z.object({
    generationId: z.string(),
    title: z.string().nullable(),
    path: z.string(),
    bytes: z.number(),
    replaced: z.boolean(),
    assets: z.array(z.object({ url: z.string(), width: z.number(), height: z.number(), alt: z.string() })),
    warnings: z.array(z.string()),
    durationMs: z.number(),
  }),
  async prepare(input, ctx) {
    const d = design(ctx);
    const caps = d.generator.capabilities;
    if (input.prompt.length > caps.maxPromptChars) throw new ZestError('invalid_request', `The brief has ${input.prompt.length} characters; the limit is ${caps.maxPromptChars}.`);
    if ((input.images?.length ?? 0) > caps.maxImages) throw new ZestError('invalid_request', `At most ${caps.maxImages} images are accepted.`);
    if ((input.referenceIds?.length ?? 0) > caps.maxReferences) throw new ZestError('invalid_request', `At most ${caps.maxReferences} reference ids are accepted.`);
    if (!/\.html?$/i.test(input.output)) throw new ZestError('invalid_request', `The output must be an .html file, not ${input.output}.`);
    const out = await ctx.workspace.resolveInside(input.output);
    const images: ImageRef[] = [];
    const reads: Array<{ path: string; inside: boolean }> = [];
    for (const image of input.images ?? []) {
      if (/^https:\/\//i.test(image) || /^data:image\//i.test(image)) {
        images.push({ kind: 'url', value: image });
        continue;
      }
      const r = await ctx.workspace.resolve(image);
      const mediaType = IMAGE_TYPES[path.extname(r.real).toLowerCase()];
      if (!r.exists || !mediaType) throw new ZestError('invalid_request', `${image} is not an https URL, a data URL, or an image file (PNG, JPEG, WebP, GIF, AVIF).`);
      images.push({ kind: 'file', real: r.real, relative: r.relative ?? r.real, mediaType });
      reads.push({ path: r.real, inside: r.inside });
    }
    return {
      checks: [
        { effect: 'design', summary: `Generate a design with ${d.generator.provider}/${d.generator.model}` },
        { effect: 'write', summary: `Write the generated design to ${out.relative}${out.exists ? ' (replacing it; a backup is kept)' : ''}`, paths: [{ path: out.real, inside: true }] },
        ...(reads.length ? [{ effect: 'read' as const, summary: `Send ${reads.length} image(s) to ${d.generator.provider}`, paths: reads }] : []),
      ],
      state: { out, images },
    };
  },
  async run(input, { out, images }, ctx) {
    const d = design(ctx);
    const urls: string[] = [];
    for (const image of images) {
      if (image.kind === 'url') {
        urls.push(image.value);
        continue;
      }
      const s = await stat(image.real);
      if (s.size > MAX_IMAGE_BYTES) throw new ZestError('invalid_request', `${image.relative} is larger than 20 MB.`);
      urls.push(`data:${image.mediaType};base64,${(await readFile(image.real)).toString('base64')}`);
    }
    // Generators that build on pages rather than ids get the file as it is now (the agent may have edited it since).
    const pages = (d.generator.capabilities.maxReferenceDocuments ?? 0) > 0 && input.referenceIds?.length && out.exists ? [await readFile(out.real, 'utf8')] : [];
    // Counted before the request is sent, so a failed call still uses its slot only if it reached the model or service.
    d.takeGeneration();
    const [artifact] = await d.generator.generate(
      {
        prompt: input.prompt,
        ...(urls.length ? { images: urls } : {}),
        ...(input.referenceIds?.length ? { referenceIds: input.referenceIds } : {}),
        ...(pages.length ? { referenceHtml: pages } : {}),
        ...(input.seed !== undefined ? { seed: input.seed } : {}),
      },
      { signal: ctx.signal, onProgress: (p) => ctx.progress(p.detail) },
    );
    if (!artifact) throw new ZestError('provider_error', `${d.generator.provider} returned no design.`);
    d.recordUsage?.(artifact.usage);
    const replaced = out.exists;
    if (replaced) await ctx.backups.save(out.real);
    await mkdir(path.dirname(out.real), { recursive: true });
    await writeFileAtomic(out.real, artifact.html);
    return {
      generationId: artifact.generationId,
      title: artifact.title,
      path: out.relative,
      bytes: Buffer.byteLength(artifact.html),
      replaced,
      assets: artifact.assets.map((a) => ({ url: a.url, width: a.width, height: a.height, alt: a.alt })),
      warnings: artifact.warnings,
      durationMs: artifact.durationMs,
    };
  },
  toModel(o) {
    const lines = [
      `Generated ${o.generationId}${o.title ? ` ("${o.title}")` : ''} in ${Math.round(o.durationMs / 1000)} s and ${o.replaced ? 'replaced' : 'wrote'} ${o.path} (${o.bytes} bytes).`,
      o.assets.length ? `Hosted images:\n${o.assets.map((a) => `- ${a.url} (${a.width}×${a.height}, alt "${a.alt}")`).join('\n')}` : 'No images.',
      ...o.warnings.map((w) => `Warning: ${w}`),
      `Render it with browser_navigate (target "${o.path}") and check it before reporting it as done.`,
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
