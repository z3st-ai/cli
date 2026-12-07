import path from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from '@zest/core';
import { TOKEN_CATEGORIES, extractWorkspaceTokens, type DesignToken } from '@zest/design';
import { inspectProject, zestLayout } from '@zest/workspace';
import { defineTool } from './types.js';

const TokenSchema = z.object({ name: z.string(), value: z.string(), category: z.enum(TOKEN_CATEGORIES), source: z.string(), scope: z.string() });

export const inspectDesignTokensTool = defineTool({
  name: 'inspect_design_tokens',
  description:
    "Read the project's design tokens without running any code: CSS custom properties (including Tailwind v4 @theme), token JSON files, and literal values in Tailwind v3 config files. " +
    'Returns tokens grouped by category (color, font-family, font-size, spacing, radius, shadow, breakpoint, …) with the file and line of each. ' +
    'Use them instead of inventing new values. With save, also writes them to .zest/design-tokens.json.',
  readOnly: false,
  timeoutMs: 60_000,
  input: z.strictObject({
    category: z.enum(TOKEN_CATEGORIES).optional().describe('Only this category.'),
    save: z.boolean().default(false).describe('Write the result to .zest/design-tokens.json.'),
  }),
  output: z.object({
    tokens: z.array(TokenSchema),
    counts: z.record(z.string(), z.number()),
    sources: z.array(z.string()),
    skipped: z.array(z.object({ source: z.string(), name: z.string(), reason: z.string() })),
    savedTo: z.string().optional(),
  }),
  async prepare(input, ctx) {
    const checks: Array<{ effect: 'read' | 'write'; summary: string; paths: Array<{ path: string; inside: boolean }> }> = [
      { effect: 'read', summary: 'Read design tokens', paths: [{ path: ctx.workspace.root, inside: true }] },
    ];
    if (input.save) checks.push({ effect: 'write', summary: 'Write .zest/design-tokens.json', paths: [{ path: zestLayout(ctx.workspace.root).designTokens, inside: true }] });
    return { checks, state: undefined };
  },
  async run(input, _state, ctx) {
    const project = await inspectProject(ctx.workspace.root);
    const report = await extractWorkspaceTokens(ctx.workspace.root, project.tokenSources, ctx.signal);
    const tokens = input.category ? report.tokens.filter((t) => t.category === input.category) : report.tokens;
    const counts: Record<string, number> = {};
    for (const t of tokens) counts[t.category] = (counts[t.category] ?? 0) + 1;
    let savedTo: string | undefined;
    if (input.save) {
      const file = zestLayout(ctx.workspace.root).designTokens;
      await writeFileAtomic(file, `${JSON.stringify({ generatedBy: 'zest inspect_design_tokens', tokens: report.tokens, sources: report.sources }, null, 2)}\n`);
      savedTo = path.relative(ctx.workspace.root, file).split(path.sep).join('/');
    }
    return { tokens, counts, sources: report.sources, skipped: report.skipped, ...(savedTo ? { savedTo } : {}) };
  },
  toModel(o) {
    if (o.tokens.length === 0) {
      return [{ type: 'text', text: `No design tokens found.${o.skipped.length ? ` Skipped: ${o.skipped.map((s) => `${s.source} ${s.name} (${s.reason})`).join('; ')}` : ''}` }];
    }
    const byCategory = new Map<string, DesignToken[]>();
    for (const t of o.tokens) byCategory.set(t.category, [...(byCategory.get(t.category) ?? []), t]);
    const sections = [...byCategory.entries()].map(
      ([category, list]) => `## ${category} (${list.length})\n${list.map((t) => `${t.name}: ${t.value}  [${t.scope} · ${t.source}]`).join('\n')}`,
    );
    const skipped = o.skipped.length ? `\n\nNot read statically:\n${o.skipped.map((s) => `- ${s.source} ${s.name}: ${s.reason}`).join('\n')}` : '';
    const saved = o.savedTo ? `\n\nSaved to ${o.savedTo}.` : '';
    return [{ type: 'text', text: `Sources: ${o.sources.join(', ')}\n\n${sections.join('\n\n')}${skipped}${saved}` }];
  },
});
