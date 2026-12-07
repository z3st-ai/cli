import path from 'node:path';
import { InvalidArgumentError, Option, type Command } from 'commander';
import { stripImageData } from '@zest/agent';
import { ZestError, pathExists, textOf, toolCallsOf, writeFileAtomic, type Message } from '@zest/core';
import { SessionStore, type SessionRecord, type SessionStatus } from '@zest/sessions';
import type { BaseContext } from '../context.js';
import type { App, Options, Positional } from '../main.js';
import type { CommandResult } from '../output.js';
import { formatUsage } from '../reporter.js';
import { runAgent } from '../run.js';
import { openRun, sessionDbPath } from '../runtime.js';
import { table } from '../style.js';
import { promptFrom, refineSession } from './design.js';

/** The workspace's sessions, without creating .zest/ when there are none yet. */
async function existingStore(base: BaseContext): Promise<SessionStore | undefined> {
  const file = sessionDbPath(base.root);
  if (!(await pathExists(file))) return undefined;
  const store = SessionStore.open(file);
  store.recover();
  return store;
}

function when(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
}

function sessionJson(s: SessionRecord): unknown {
  return { id: s.id, title: s.title, mode: s.mode, status: s.status, createdAt: new Date(s.createdAt).toISOString(), updatedAt: new Date(s.updatedAt).toISOString(), modelConfig: s.modelConfig, usage: s.usage };
}

function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError('Expected a whole number ≥ 1.');
  return n;
}

async function list(base: BaseContext, _args: Positional, opts: Options): Promise<CommandResult> {
  const store = await existingStore(base);
  try {
    const sessions = store?.listSessions({ limit: (opts.limit as number | undefined) ?? 20, ...(opts.status ? { status: opts.status as SessionStatus } : {}) }) ?? [];
    const s = base.out;
    const text =
      sessions.length === 0
        ? 'No sessions in this workspace yet. Start one with zest design "…".'
        : table([
            [s.dim('ID'), s.dim('UPDATED'), s.dim('MODE'), s.dim('STATUS'), s.dim('TITLE')],
            ...sessions.map((x) => [x.id, when(x.updatedAt), x.mode, x.status === 'interrupted' ? s.yellow(x.status) : x.status, x.title ?? s.dim('(untitled)')]),
          ]);
    return { json: { sessions: sessions.map(sessionJson) }, text };
  } finally {
    store?.close();
  }
}

/** Everything recorded for a session, with image data left out. */
export function sessionExport(store: SessionStore, s: SessionRecord): Record<string, unknown> {
  return {
    session: sessionJson(s),
    projectContext: s.projectContext ? { project: s.projectContext.project ?? null } : null,
    messages: store.loadTranscript(s.id).map((m) => ({ seq: m.seq, epoch: m.epoch, kind: m.kind, role: m.role, model: m.model, stopReason: m.stopReason, usage: m.usage, createdAt: new Date(m.createdAt).toISOString(), content: stripImageData(m.content) })),
    toolCalls: store.listToolCalls(s.id).map((c) => ({ ...c, output: stripImageData(c.output), startedAt: new Date(c.startedAt).toISOString(), finishedAt: c.finishedAt ? new Date(c.finishedAt).toISOString() : null })),
    artifacts: store.listArtifacts(s.id),
    evaluations: store.listEvaluations(s.id),
    iterations: store.listIterations(s.id),
    decisions: store.listDecisions(s.id),
  };
}

export function sessionMarkdown(store: SessionStore, s: SessionRecord): string {
  const out: string[] = [`# ${s.title ?? s.id}`, '', `- Session: \`${s.id}\``, `- Mode: ${s.mode}`, `- Status: ${s.status}`, `- Created: ${when(s.createdAt)} UTC`, `- Updated: ${when(s.updatedAt)} UTC`];
  const models = Object.entries(s.modelConfig).filter(([, v]) => v !== null && v !== undefined);
  if (models.length) out.push(`- Models: ${models.map(([k, v]) => `${k} ${String(v)}`).join(', ')}`);
  const usage = formatUsage(s.usage, null);
  if (usage) out.push(`- Usage: ${usage}`);
  out.push('', '## Conversation', '');
  for (const m of store.loadTranscript(s.id)) {
    if (m.kind === 'summary') {
      out.push('> **Context summary**', '>', ...textOf(m).split('\n').map((l) => `> ${l}`), '');
      continue;
    }
    if (m.kind === 'recovery') {
      out.push('_Recovered after an interruption: unfinished tool calls were closed._', '');
      continue;
    }
    const text = textOf(m as Message).trim();
    const calls = toolCallsOf(m as Message);
    const results = m.content.filter((p) => p.type === 'tool_result');
    if (m.role === 'user' && !text && results.length) continue;
    if (text) out.push(`**${m.role === 'user' ? 'User' : 'Zest'}**${m.model ? ` _(${m.model})_` : ''}`, '', text, '');
    for (const c of calls) out.push(`- \`${c.name}\` ${'`'}${JSON.stringify(c.input ?? {}).slice(0, 200)}${'`'}`);
    if (calls.length) out.push('');
  }
  const artifacts = store.listArtifacts(s.id);
  if (artifacts.length) {
    out.push('## Artifacts', '');
    for (const a of artifacts) out.push(`- ${a.kind}: ${a.path ?? '(no file)'}${a.description ? ` (${a.description})` : ''}`);
    out.push('');
  }
  const evaluations = store.listEvaluations(s.id);
  if (evaluations.length) {
    out.push('## Evaluations', '');
    for (const e of evaluations) out.push(`- Round ${e.iteration}, ${e.source}${e.viewport ? ` (${e.viewport})` : ''}: ${e.passed === null ? '' : e.passed ? 'passed. ' : 'not passed. '}${e.summary ?? ''}`);
    out.push('');
  }
  const decisions = store.listDecisions(s.id);
  if (decisions.length) {
    out.push('## Decisions', '');
    for (const d of decisions) out.push(`- ${d.decision}${d.rationale ? `: ${d.rationale}` : ''}`);
    out.push('');
  }
  return `${out.join('\n').trimEnd()}\n`;
}

async function withSession<T>(base: BaseContext, id: string | undefined, fn: (store: SessionStore, s: SessionRecord) => Promise<T> | T): Promise<T> {
  const store = await existingStore(base);
  if (!store) throw new ZestError('not_found', 'There are no sessions in this workspace yet.', { hint: 'Start one with zest design "…".' });
  try {
    const session = id ? store.findSession(id) : store.mostRecentSession();
    if (!session) throw new ZestError('not_found', 'There are no sessions in this workspace yet.', { hint: 'Start one with zest design "…".' });
    return await fn(store, session);
  } finally {
    store.close();
  }
}

async function show(base: BaseContext, args: Positional): Promise<CommandResult> {
  return withSession(base, args[0] as string | undefined, (store, s) => ({ json: sessionExport(store, s), text: sessionMarkdown(store, s) }));
}

async function remove(base: BaseContext, args: Positional): Promise<CommandResult> {
  return withSession(base, args[0] as string, (store, s) => {
    store.deleteSession(s.id);
    return { json: { deleted: s.id }, text: `Deleted session ${s.id}.` };
  });
}

async function rename(base: BaseContext, args: Positional): Promise<CommandResult> {
  const title = (args[1] as string[] | undefined)?.join(' ').trim();
  if (!title) throw new ZestError('usage', 'Give the new title.');
  return withSession(base, args[0] as string, (store, s) => {
    store.renameSession(s.id, title);
    return { json: { id: s.id, title }, text: `Renamed ${s.id} to "${title}".` };
  });
}

async function exportSession(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const format = base.globals.json ? 'json' : (opts.format as 'md' | 'json');
  return withSession(base, args[0] as string | undefined, async (store, s) => {
    const data = sessionExport(store, s);
    const body = format === 'json' ? `${JSON.stringify(data, null, 2)}\n` : sessionMarkdown(store, s);
    if (opts.out) {
      const file = path.resolve(base.cwd, opts.out as string);
      await writeFileAtomic(file, body);
      return { json: { session: s.id, format, file }, text: `Exported ${s.id} to ${path.relative(base.cwd, file) || file}.` };
    }
    return { json: data, text: body };
  });
}

export const RECOVERY_PROMPT =
  'Continue where you left off: the last run was interrupted. Check the current state of the files before you change anything, then finish the request.';

async function resume(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const words = [...((args[1] as string[] | undefined) ?? [])];
  const run = await openRun(base, { browser: true, designTool: true });
  try {
    let session: SessionRecord | undefined;
    const first = args[0] as string | undefined;
    if (first && first !== '-') {
      try {
        session = run.store.findSession(first);
      } catch (error) {
        if (!(error instanceof ZestError && error.code === 'not_found')) throw error;
        words.unshift(first); // Not a session id: it is the start of the prompt.
      }
    } else if (first === '-') words.unshift('-');
    session ??= run.store.mostRecentSession();
    if (!session) throw new ZestError('not_found', 'There is no session to resume in this workspace.', { hint: 'Start one with zest design "…".' });
    let prompt = await promptFrom(base, words);
    if (!prompt && session.status === 'interrupted' && session.mode === 'agent') prompt = RECOVERY_PROMPT;
    if (!prompt) {
      throw new ZestError('usage', `Say how to continue session ${session.id}, e.g. zest resume ${session.id} "Make the header sticky".`, {
        hint: `zest sessions show ${session.id} shows what it did so far.`,
      });
    }
    base.info(base.err.dim(`Resuming ${session.id}${session.title ? ` "${session.title}"` : ''} (${session.mode}).`));
    if (session.mode === 'pipeline') return await refineSession(run, session, prompt, opts);
    return await runAgent(run, { prompt, session });
  } finally {
    await run.dispose();
  }
}

export function registerSessionCommands(program: Command, app: App): void {
  const sessions = program
    .command('sessions')
    .description("list this workspace's sessions (and show, rename or delete one)")
    .option('-n, --limit <n>', 'how many to list', positiveInt, 20)
    .addOption(new Option('--status <status>', 'only sessions with this status').choices(['active', 'idle', 'interrupted', 'completed', 'failed']))
    .action(app.action(list));
  sessions.command('show').description('show what a session did (default: the most recent)').argument('[session]', 'id or unique prefix').action(app.action(show));
  sessions.command('rename').description('rename a session').argument('<session>', 'id or unique prefix').argument('<title...>', 'the new title').action(app.action(rename));
  sessions.command('delete').description('delete a session and its records').argument('<session>', 'id or unique prefix').action(app.action(remove));

  program
    .command('resume')
    .description('continue a session (default: the most recent) with a new request')
    .argument('[session]', 'id or unique prefix (omit to use the most recent)')
    .argument('[prompt...]', 'what to do next ("-" reads it from stdin); omitted: finish an interrupted run')
    .option('-r, --requirement <text>', 'pipeline sessions: an explicit requirement (repeatable)', (v: string, p: string[] | undefined) => [...(p ?? []), v])
    .action(app.action(resume));

  program
    .command('export')
    .description('export a session (default: the most recent) as Markdown or JSON')
    .argument('[session]', 'id or unique prefix')
    .addOption(new Option('-f, --format <format>', 'output format').choices(['md', 'json']).default('md'))
    .option('-o, --out <file>', 'write to a file instead of stdout')
    .action(app.action(exportSession));
}
