import { z } from 'zod';
import { inspectProject, loadInstructions } from '@zest/workspace';
import { defineTool } from './types.js';

export const inspectProjectTool = defineTool({
  name: 'inspect_project',
  description:
    'Describe the workspace from its metadata: frameworks, package manager, language, styling system, UI libraries, scripts and the dev-server command, ' +
    'HTML entry points, component folders, files that define design tokens, and whether ZEST.md exists. Nothing is executed. Call this before planning changes.',
  readOnly: true,
  input: z.strictObject({}),
  output: z.object({
    name: z.string().nullable(),
    hasPackageJson: z.boolean(),
    packageManager: z.string().nullable(),
    frameworks: z.array(z.string()),
    language: z.string().nullable(),
    styling: z.array(z.string()),
    uiLibraries: z.array(z.string()),
    scripts: z.record(z.string(), z.string()),
    devCommand: z.string().nullable(),
    htmlEntries: z.array(z.string()),
    componentDirs: z.array(z.string()),
    tokenSources: z.array(z.string()),
    monorepo: z.boolean(),
    git: z.boolean(),
    instructions: z.object({ present: z.boolean(), truncated: z.boolean() }),
  }),
  async prepare(_input, ctx) {
    return { checks: [{ effect: 'read', summary: 'Inspect the project', paths: [{ path: ctx.workspace.root, inside: true }] }], state: undefined };
  },
  async run(_input, _state, ctx) {
    const { root: _root, zestMd: _zestMd, ...info } = await inspectProject(ctx.workspace.root);
    const instructions = await loadInstructions(ctx.workspace.root);
    return { ...info, instructions: { present: instructions !== undefined, truncated: instructions?.truncated ?? false } };
  },
});
