import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { InvalidArgumentError, Option, type Command } from 'commander';
import { ZestError } from '@zest/core';
import type { SessionRecord } from '@zest/sessions';
import type { BaseContext } from '../context.js';
import { collect, collectList } from '../globals.js';
import type { App, Options, Positional } from '../main.js';
import type { CommandResult } from '../output.js';
import { firstRequest, lastDesign, referenceImages, runAgent, runPipeline } from '../run.js';
import { openRun, type Run } from '../runtime.js';

function seed(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new InvalidArgumentError('Expected a whole number ≥ 0.');
  return n;
}

/** The prompt from the arguments, or from stdin when it is "-". */
export async function promptFrom(base: BaseContext, words: Positional[number]): Promise<string> {
  const text = (Array.isArray(words) ? words.join(' ') : (words ?? '')).trim();
  if (text !== '-') return text;
  let data = '';
  for await (const chunk of base.io.stdin) data += String(chunk);
  return data.trim();
}

function designOptions(cmd: Command): Command {
  return cmd
    .option('-o, --output <file>', 'HTML file the design pipeline writes (default: designs/<name>.html)')
    .option('-r, --requirement <text>', 'an explicit requirement the result is checked against (repeatable)', collect)
    .option('--image <file|url>', 'reference image: a PNG/JPEG/WebP/GIF file or an https URL (repeatable)', collect)
    .option('--viewport <names>', 'viewports to check, e.g. desktop,mobile', collectList)
    .addOption(new Option('--assets <where>', 'pipeline: keep image URLs hosted, or download them next to the page').choices(['remote', 'local']).default('remote'))
    .option('--seed <n>', 'pipeline: generation seed, for repeatable output', seed);
}

/** Agent mode when an orchestration model is available (or --agent); the design pipeline otherwise (or --pipeline). */
function chooseMode(run: Run, opts: Options): 'agent' | 'pipeline' {
  if (opts.agent && opts.pipeline) throw new ZestError('usage', 'Choose either --agent or --pipeline.');
  if (opts.pipeline) return 'pipeline';
  if (opts.agent || run.roles.orchestration) return 'agent';
  return 'pipeline';
}

export function agentPrompt(prompt: string, opts: Options, output: string | undefined): string {
  const notes: string[] = [];
  if (output) notes.push(`Save the page as ${output}.`);
  const reqs = (opts.requirement as string[] | undefined) ?? [];
  if (reqs.length) notes.push(`Requirements to verify before you finish:\n${reqs.map((r) => `- ${r}`).join('\n')}`);
  const vps = (opts.viewport as string[] | undefined) ?? [];
  if (vps.length) notes.push(`Check it at these viewports: ${vps.join(', ')}.`);
  return notes.length ? `${prompt}\n\n${notes.join('\n\n')}` : prompt;
}

async function design(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const prompt = await promptFrom(base, args[0]);
  if (!prompt) throw new ZestError('usage', 'Say what to design, e.g. zest design "A pricing page for a note-taking app".');
  const run = await openRun(base, { browser: true, designTool: true });
  try {
    const mode = chooseMode(run, opts);
    const images = await referenceImages(run, (opts.image as string[] | undefined) ?? []);
    if (mode === 'agent') {
      if (images.length) base.warn('--image is used by the design pipeline; in agent mode, name the image files in the prompt instead.');
      const output = opts.output as string | undefined;
      if (output) {
        const target = await run.workspace.resolveInside(path.resolve(base.cwd, output));
        run.grant({ kind: 'write-path', path: target.real });
      }
      return await runAgent(run, { prompt: agentPrompt(prompt, opts, output && path.relative(base.root, path.resolve(base.cwd, output)).split(path.sep).join('/')) });
    }
    return await runPipeline(run, {
      requirement: prompt,
      ...(opts.output ? { output: opts.output as string } : {}),
      images,
      requirements: (opts.requirement as string[] | undefined) ?? [],
      ...(opts.viewport ? { viewports: opts.viewport as string[] } : {}),
      assets: opts.assets as 'remote' | 'local',
      ...(opts.seed !== undefined ? { seed: opts.seed as number } : {}),
    });
  } finally {
    await run.dispose();
  }
}

/** Continues a session with a change request: the agent edits, or the pipeline regenerates from the last design. */
export async function refineSession(run: Run, session: SessionRecord, prompt: string, opts: Options): Promise<CommandResult> {
  if (session.mode === 'agent') {
    const request = prompt
      ? `Refine the current design: ${prompt}\n\nMake targeted changes, then render and evaluate it again at every relevant viewport before you finish.`
      : 'Refine the current design: render it, evaluate it at every relevant viewport, and fix what you find with targeted changes.';
    return runAgent(run, { prompt: agentPrompt(request, opts, undefined), session });
  }
  const last = lastDesign(run, session.id);
  if (!last) throw new ZestError('not_found', `Session ${session.id} has no design to refine.`, { hint: 'Start one with zest design "…".' });
  const original = firstRequest(run, session.id);
  const requirement = prompt ? `${original}\n\nRequested change: ${prompt}` : original;
  // Generators that build on pages get the file as it is now (it may have been edited since).
  const current = await readFile(path.join(run.base.root, last.path), 'utf8').catch(() => undefined);
  return runPipeline(run, {
    requirement,
    output: path.join(run.base.root, last.path),
    images: await referenceImages(run, (opts.image as string[] | undefined) ?? []),
    requirements: (opts.requirement as string[] | undefined) ?? [],
    ...(opts.viewport ? { viewports: opts.viewport as string[] } : {}),
    assets: (opts.assets as 'remote' | 'local' | undefined) ?? 'remote',
    ...(last.generationId ? { referenceIds: [last.generationId] } : {}),
    ...(current ? { referenceHtml: [current] } : {}),
    session,
  });
}

async function refine(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const prompt = await promptFrom(base, args[0]);
  const run = await openRun(base, { browser: true, designTool: true });
  try {
    const session = opts.session ? run.store.findSession(opts.session as string) : run.store.mostRecentSession();
    if (!session) throw new ZestError('not_found', 'There is no session to refine in this workspace.', { hint: 'Start one with zest design "…".' });
    return await refineSession(run, session, prompt, opts);
  } finally {
    await run.dispose();
  }
}

export function registerDesignCommands(program: Command, app: App): void {
  designOptions(
    program
      .command('design')
      .description('design a page or feature: generate, render, evaluate and refine it in this project')
      .argument('<prompt...>', 'what to design ("-" reads it from stdin)')
      .option('--agent', 'use agent mode (an orchestration model works through the tools)')
      .option('--pipeline', 'use the design pipeline (the design model generates; Zest renders, checks and refines)'),
  ).action(app.action(design));

  designOptions(
    program
      .command('refine')
      .description('refine the latest design (or --session) with a change request')
      .argument('[prompt...]', 'what to change; omitted: fix what the evaluation finds')
      .option('-s, --session <id>', 'the session to refine (default: the most recent)'),
  ).action(app.action(refine));
}
