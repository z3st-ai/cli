import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ZestError, currentPlatformContext, resolveShell, sleep, type Message, type Usage } from '@zest/core';
import {
  AgentRuntime,
  BudgetTracker,
  SUMMARY_PREFIX,
  buildSystemPrompt,
  estimateTokens,
  eventPrompter,
  prepareMessages,
  runPipelineInSession,
  stripImageData,
  type BudgetLimits,
  type BudgetPricing,
  type RuntimeEvent,
} from '@zest/agent';
import { PermissionManager, type PermissionMode, type Prompter } from '@zest/permissions';
import type { ChatModel, ChatRequest, DesignBrief, DesignGenerator, ModelEvent, StopReason } from '@zest/providers';
import { SessionStore } from '@zest/sessions';
import { ToolEngine, defineTool, generateDesignTool, workspaceTools, type AnyTool, type ToolContext } from '@zest/tools';
import { BackupStore, WorkspaceBoundary } from '@zest/workspace';
import { JuiceDesignGenerator } from '@zest/providers';
import { startJuiceFixture } from '../../../tests/fixtures/juice-fixture-server.js';

const platform = currentPlatformContext();

// ── A scripted chat model (test double) ─────────────────────────────────────

interface Turn {
  text?: string;
  calls?: Array<{ name: string; input: unknown }>;
  stopReason?: StopReason;
  usage?: Usage;
}
type Step = Turn | Error | ((req: ChatRequest) => Turn | Error | Promise<Turn | Error>);

interface Scripted extends ChatModel {
  requests: ChatRequest[];
}

function scripted(steps: Step[], caps: Partial<ChatModel['capabilities']> = {}): Scripted {
  let i = 0;
  let callN = 0;
  const requests: ChatRequest[] = [];
  return {
    provider: 'scripted',
    model: 'scripted-1',
    requests,
    capabilities: { streaming: true, toolCalling: true, imageInput: true, structuredOutput: false, reasoning: false, contextWindow: 200_000, maxOutputTokens: 8000, ...caps },
    async *stream(req: ChatRequest): AsyncIterable<ModelEvent> {
      requests.push(structuredClone(req));
      let turn: Turn | Error;
      if (req.system.startsWith('You write the working summary')) turn = { text: 'Goal: tidy the page. Next: finish.' };
      else {
        const step = steps[i++] ?? { text: 'Done.' };
        turn = typeof step === 'function' ? await step(req) : step;
      }
      if (turn instanceof Error) throw turn;
      const content: Message['content'] = [];
      if (turn.text) {
        yield { type: 'text_delta', text: turn.text };
        content.push({ type: 'text', text: turn.text });
      }
      for (const c of turn.calls ?? []) {
        const id = `call_${++callN}`;
        yield { type: 'tool_call_start', id, name: c.name };
        content.push({ type: 'tool_call', id, name: c.name, input: c.input });
      }
      yield {
        type: 'message_complete',
        message: { role: 'assistant', content },
        stopReason: turn.stopReason ?? (turn.calls?.length ? 'tool_use' : 'end_turn'),
        usage: turn.usage ?? { inputTokens: 10, outputTokens: 5 },
        model: 'scripted-1',
      };
    },
  };
}

// ── Harness ─────────────────────────────────────────────────────────────────

let base: string;
let root: string;
let store: SessionStore;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'zest-agent-')));
  root = path.join(base, 'app');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src', 'page.css'), '.hero { padding: 8px; }\n');
  await writeFile(path.join(root, 'README.md'), '# App\n');
  store = SessionStore.open(path.join(base, 'zest.db'));
});
afterEach(async () => {
  store.close();
  await rm(base, { recursive: true, force: true });
});

const LIMITS: BudgetLimits = { maxIterations: 20, maxToolCalls: 50, maxDesignGenerations: 2, maxDurationMs: 60_000 };

let concurrent = 0;
let maxConcurrent = 0;
const probe = defineTool({
  name: 'probe',
  description: 'test probe',
  readOnly: true,
  input: z.strictObject({ ms: z.number().default(50) }),
  output: z.object({ ok: z.boolean() }),
  async prepare() {
    return { checks: [], state: undefined };
  },
  async run(input, _s, ctx) {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    try {
      await sleep(input.ms, ctx.signal);
    } finally {
      concurrent--;
    }
    return { ok: true };
  },
});

interface Setup {
  mode?: PermissionMode;
  limits?: Partial<BudgetLimits>;
  pricing?: BudgetPricing;
  prompter?: Prompter;
  tools?: AnyTool[];
  context?: Partial<ToolContext>;
  turnRetries?: number;
}

async function setup(model: ChatModel, s: Setup = {}) {
  const events: RuntimeEvent[] = [];
  const emit = (e: RuntimeEvent): void => {
    events.push(e);
  };
  const workspace = await WorkspaceBoundary.open(root, { platform: platform.platform, homedir: base });
  const permissions = new PermissionManager({
    policy: { mode: s.mode ?? 'workspace-auto', allowCommands: [], denyCommands: [], allowDomains: [], allowMcpTools: [] },
    prompter: s.prompter ?? eventPrompter(emit),
  });
  const budget = new BudgetTracker({ ...LIMITS, ...s.limits }, s.pricing ? { pricing: s.pricing } : {});
  const engine = new ToolEngine(
    [...workspaceTools(), probe, ...(s.tools ?? [])],
    { workspace, platform, shell: resolveShell(platform), backups: new BackupStore(path.join(root, '.zest', 'cache'), 'run_t'), scrubEnv: [], ...s.context },
    permissions,
  );
  const session = store.createSession({ mode: 'agent', modelConfig: { orchestration: 'scripted/scripted-1' } });
  store.acquire(session.id);
  const agent = new AgentRuntime({
    model,
    engine,
    store,
    sessionId: session.id,
    system: buildSystemPrompt({ viewports: ['desktop'], browser: false, platform: platform.platform, shell: 'posix' }),
    budget,
    emit,
    turnRetries: s.turnRetries ?? 2,
    turnRetryDelayMs: 0,
  });
  return { agent, events, budget, sessionId: session.id };
}

const run = (agent: AgentRuntime, prompt = 'Tidy the hero spacing.', signal = new AbortController().signal) => agent.run(prompt, signal);
const kinds = (events: RuntimeEvent[], type: RuntimeEvent['type']) => events.filter((e) => e.type === type);

// ── Tests ───────────────────────────────────────────────────────────────────

describe('agent runtime', () => {
  it('executes a multi-tool plan: parallel reads, ordered writes, recorded in the session', async () => {
    concurrent = maxConcurrent = 0;
    const model = scripted([
      { text: 'Looking first.', calls: [{ name: 'read_file', input: { path: 'src/page.css' } }, { name: 'probe', input: { ms: 80 } }, { name: 'probe', input: { ms: 80 } }] },
      { calls: [{ name: 'edit_file', input: { path: 'src/page.css', edits: [{ oldText: 'padding: 8px;', newText: 'padding: 24px;' }] } }] },
      { text: 'Increased the hero padding to 24px.' },
    ]);
    const { agent, events, sessionId } = await setup(model);
    const result = await run(agent);
    expect(result).toMatchObject({ status: 'completed', finalText: 'Increased the hero padding to 24px.', iterations: 3, toolCalls: 4 });
    expect(await readFile(path.join(root, 'src', 'page.css'), 'utf8')).toBe('.hero { padding: 24px; }\n');
    expect(maxConcurrent).toBe(2);

    const transcript = store.loadTranscript(sessionId);
    expect(transcript.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    expect(transcript[2]!.content.map((p) => p.type)).toEqual(['tool_result', 'tool_result', 'tool_result']);
    const calls = store.listToolCalls(sessionId);
    expect(calls.map((c) => [c.name, c.status])).toEqual([
      ['read_file', 'succeeded'],
      ['probe', 'succeeded'],
      ['probe', 'succeeded'],
      ['edit_file', 'succeeded'],
    ]);
    expect(store.getSession(sessionId)!.usage).toEqual({ inputTokens: 30, outputTokens: 15 });
    expect(kinds(events, 'phase').map((e) => (e as { phase: string }).phase)).toEqual(['understand', 'inspect', 'generate', 'deliver']);
    expect(events.at(-1)).toMatchObject({ type: 'run_finished', status: 'completed' });
    // The same system prompt and tools on every turn (prompt caching).
    expect(new Set(model.requests.map((r) => r.system)).size).toBe(1);
    expect(model.requests[1]!.tools!.map((t) => t.name)).toContain('edit_file');
  });

  it('stops at the iteration budget', async () => {
    const loop = { calls: [{ name: 'probe', input: { ms: 1 } }] };
    const { agent, events } = await setup(scripted([loop, loop, loop, loop]), { limits: { maxIterations: 2 } });
    expect(await run(agent)).toMatchObject({ status: 'budget_exhausted', iterations: 2 });
    expect(kinds(events, 'budget_exhausted')[0]).toMatchObject({ budget: 'iterations', limit: 2 });
  });

  it('stops at the tool-call budget and still answers every call', async () => {
    const { agent, events, sessionId } = await setup(scripted([{ calls: [{ name: 'probe', input: { ms: 1 } }, { name: 'probe', input: { ms: 1 } }, { name: 'probe', input: { ms: 1 } }] }]), {
      limits: { maxToolCalls: 2 },
    });
    expect(await run(agent)).toMatchObject({ status: 'budget_exhausted', toolCalls: 2 });
    expect(kinds(events, 'budget_exhausted')[0]).toMatchObject({ budget: 'tool_calls' });
    const last = store.loadTranscript(sessionId).at(-1)!;
    expect(last.content).toHaveLength(3);
    expect(last.content[2]).toMatchObject({ type: 'tool_result', isError: true, content: [{ text: expect.stringContaining('tool-call budget') }] });
    expect(store.listToolCalls(sessionId)).toHaveLength(2);
  });

  it('stops at the time budget, even inside a long tool call', async () => {
    const { agent, events } = await setup(scripted([{ calls: [{ name: 'probe', input: { ms: 5000 } }] }]), { limits: { maxDurationMs: 300 } });
    const started = Date.now();
    expect(await run(agent)).toMatchObject({ status: 'budget_exhausted' });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(kinds(events, 'budget_exhausted')[0]).toMatchObject({ budget: 'duration' });
  });

  it('stops at the token budget and at the cost budget', async () => {
    const turn = { calls: [{ name: 'probe', input: { ms: 1 } }], usage: { inputTokens: 80, outputTokens: 30 } };
    const t = await setup(scripted([turn, turn]), { limits: { maxTokens: 100 } });
    expect(await run(t.agent)).toMatchObject({ status: 'budget_exhausted', iterations: 1 });
    expect(kinds(t.events, 'budget_exhausted')[0]).toMatchObject({ budget: 'tokens', used: 110 });

    const c = await setup(scripted([turn, turn, turn]), { limits: { maxCostUsd: 0.0002 }, pricing: { chat: { inputPerMTok: 1, outputPerMTok: 2 } } });
    // 80 × $1/M + 30 × $2/M = $0.00014 per turn: the second turn passes the limit.
    expect(await run(c.agent)).toMatchObject({ status: 'budget_exhausted', iterations: 2 });
    expect(kinds(c.events, 'budget_exhausted')[0]).toMatchObject({ budget: 'cost' });
    expect(c.budget.costUsd).toBeCloseTo(0.00028);
  });

  it('warns when a cost limit cannot be enforced', async () => {
    const { agent, events } = await setup(scripted([{ text: 'ok' }]), { limits: { maxCostUsd: 1 } });
    await run(agent);
    expect(kinds(events, 'warning')[0]).toMatchObject({ message: expect.stringContaining('cannot be enforced') });
  });

  it('enforces the design generation budget inside generate_design', async () => {
    let jobs = 0;
    const generator: DesignGenerator = {
      provider: 'fake-design',
      model: 'd1',
      capabilities: { maxPromptChars: 32_000, maxImages: 4, maxReferences: 5, maxVariants: 4, seed: true, cancellation: true, streaming: false },
      async generate() {
        jobs++;
        return [{ generationId: `gen_${'a'.repeat(23)}${jobs}`, provider: 'fake-design', model: 'd1', title: 'T', html: '<!doctype html><title>T</title>', assets: [], seed: null, usage: {}, warnings: [], durationMs: 5 }];
      },
    };
    let budgetRef: BudgetTracker | undefined;
    const gen = { name: 'generate_design', input: { prompt: 'A page', output: 'designs/a.html' } };
    const model = scripted([{ calls: [gen] }, { calls: [gen] }, { text: 'Kept the first design.' }]);
    const t = await setup(model, {
      limits: { maxDesignGenerations: 1 },
      tools: [generateDesignTool],
      context: { design: { generator, takeGeneration: () => budgetRef!.takeDesignGeneration(), recordUsage: (u) => budgetRef!.recordDesignUsage(u) } },
    });
    budgetRef = t.budget;
    expect(await run(t.agent)).toMatchObject({ status: 'completed' });
    expect(jobs).toBe(1);
    const second = store.listToolCalls(t.sessionId)[1]!;
    expect(second).toMatchObject({ name: 'generate_design', status: 'failed', error: expect.stringContaining('design generation budget') });
    expect(await readFile(path.join(root, 'designs', 'a.html'), 'utf8')).toContain('<title>T</title>');
  });

  it('sends the file as it is now to generators that build on pages, and prices design by tokens', async () => {
    const briefs: DesignBrief[] = [];
    const generator: DesignGenerator = {
      provider: 'local',
      model: 'designer-1',
      capabilities: { maxPromptChars: 32_000, maxImages: 0, maxReferences: 4, maxReferenceDocuments: 1, maxVariants: 1, seed: false, cancellation: true, streaming: true },
      async generate(brief) {
        briefs.push(brief);
        return [{ generationId: 'gen_local_2', provider: 'local', model: 'designer-1', title: 'T', html: '<!doctype html><title>T</title>', assets: [], seed: null, usage: { inputTokens: 1000, outputTokens: 500 }, warnings: [], durationMs: 5 }];
      },
    };
    await mkdir(path.join(root, 'designs'), { recursive: true });
    await writeFile(path.join(root, 'designs', 'b.html'), '<!doctype html><title>Edited by hand</title>');
    const gen = { name: 'generate_design', input: { prompt: 'Tighten the spacing', output: 'designs/b.html', referenceIds: ['gen_local_1'] } };
    let budgetRef: BudgetTracker | undefined;
    const t = await setup(scripted([{ calls: [gen] }, { text: 'Done.' }]), {
      tools: [generateDesignTool],
      pricing: { design: { inputPerMTok: 2, outputPerMTok: 10 } },
      context: { design: { generator, takeGeneration: () => budgetRef!.takeDesignGeneration(), recordUsage: (u) => budgetRef!.recordDesignUsage(u) } },
    });
    budgetRef = t.budget;
    expect(await run(t.agent)).toMatchObject({ status: 'completed' });
    expect(briefs[0]).toMatchObject({ referenceIds: ['gen_local_1'], referenceHtml: ['<!doctype html><title>Edited by hand</title>'] });
    // 1000 × $2/M + 500 × $10/M for the one design request.
    expect(t.budget.costUsd).toBeCloseTo(0.007);
  });

  it('retries a turn after a retryable provider error', async () => {
    const model = scripted([new ZestError('provider_unavailable', 'Overloaded.', { retryable: true }), { text: 'Recovered.' }]);
    const { agent, events } = await setup(model);
    expect(await run(agent)).toMatchObject({ status: 'completed', finalText: 'Recovered.' });
    expect(kinds(events, 'retry')).toHaveLength(1);
  });

  it('fails on a non-retryable error and the session resumes cleanly', async () => {
    const failing = scripted([new ZestError('auth_failed', 'Bad key.')]);
    const first = await setup(failing);
    expect(await run(first.agent)).toMatchObject({ status: 'failed', reason: 'Bad key.' });
    expect(kinds(first.events, 'error')[0]).toMatchObject({ error: { code: 'auth_failed' } });

    // Resume the same session with a working model.
    const working = scripted([{ text: 'Resumed.' }]);
    const workspace = await WorkspaceBoundary.open(root, { platform: platform.platform, homedir: base });
    const engine = new ToolEngine(workspaceTools(), { workspace, platform, shell: resolveShell(platform), backups: new BackupStore(path.join(root, '.zest', 'cache'), 'r2'), scrubEnv: [] }, new PermissionManager({ policy: { mode: 'ask', allowCommands: [], denyCommands: [], allowDomains: [], allowMcpTools: [] }, prompter: async () => 'deny' }));
    const resumed = new AgentRuntime({ model: working, engine, store, sessionId: first.sessionId, system: 'S', budget: new BudgetTracker(LIMITS), emit: () => {} });
    expect(await resumed.run('Try again.', new AbortController().signal)).toMatchObject({ status: 'completed' });
    // The unanswered first request and the new one reach the model as one user message.
    const sent = working.requests[0]!.messages;
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content.map((p) => (p.type === 'text' ? p.text : p.type))).toEqual(['Tidy the hero spacing.', 'Try again.']);
  });

  it('is cancelled cleanly during a tool call', async () => {
    const controller = new AbortController();
    const { agent, sessionId } = await setup(scripted([{ calls: [{ name: 'probe', input: { ms: 5000 } }] }]));
    setTimeout(() => controller.abort(), 100);
    expect(await run(agent, 'x', controller.signal)).toMatchObject({ status: 'cancelled' });
    expect(store.listToolCalls(sessionId)[0]).toMatchObject({ status: 'interrupted' });
    expect(store.loadTranscript(sessionId).at(-1)!.content[0]).toMatchObject({ type: 'tool_result', isError: true });
  });

  it('asks the front end for permission through events', async () => {
    const t = await setup(scripted([{ calls: [{ name: 'write_file', input: { path: 'src/new.css', content: 'a{}' } }] }, { text: 'Wrote it.' }]), { mode: 'ask' });
    const pending = run(t.agent);
    for (let i = 0; i < 100 && kinds(t.events, 'permission_request').length === 0; i++) await sleep(10);
    const request = kinds(t.events, 'permission_request')[0] as Extract<RuntimeEvent, { type: 'permission_request' }>;
    expect(request.prompt.check).toMatchObject({ tool: 'write_file', effect: 'write' });
    request.respond('allow_once');
    expect(await pending).toMatchObject({ status: 'completed' });
    expect(await readFile(path.join(root, 'src', 'new.css'), 'utf8')).toBe('a{}');
  });

  it('reports refusals', async () => {
    const { agent } = await setup(scripted([{ text: '', stopReason: 'refusal' }]));
    expect(await run(agent)).toMatchObject({ status: 'refused' });
  });

  it('compacts the context when it grows past the window and continues', async () => {
    const big = 'x'.repeat(6000);
    await writeFile(path.join(root, 'big.txt'), big);
    const read = { calls: [{ name: 'read_file', input: { path: 'big.txt' } }] };
    const model = scripted([read, read, read, { text: 'Finished.' }], { contextWindow: 6000, maxOutputTokens: 1000 });
    const { agent, events, sessionId } = await setup(model);
    expect(await run(agent)).toMatchObject({ status: 'completed' });
    const compactions = kinds(events, 'compacted');
    expect(compactions.length).toBeGreaterThan(0);
    expect(compactions[0]).toMatchObject({ epoch: 1 });
    const ctx = store.loadContext(sessionId);
    expect(ctx[0]).toMatchObject({ kind: 'summary', role: 'user' });
    expect((ctx[0]!.content[0] as { text: string }).text.startsWith(SUMMARY_PREFIX)).toBe(true);
    // The turn after compaction starts from the summary.
    const after = model.requests.find((r, i) => i > 0 && r.messages[0]?.content.some((p) => p.type === 'text' && p.text.startsWith(SUMMARY_PREFIX)));
    expect(after).toBeDefined();
    // The full transcript is kept.
    expect(store.loadTranscript(sessionId).length).toBeGreaterThan(ctx.length);
  });
});

describe('context helpers', () => {
  it('estimates tokens with a fixed cost per image', () => {
    const m: Message = { role: 'user', content: [{ type: 'text', text: 'a'.repeat(400) }, { type: 'image', source: { kind: 'url', url: 'https://x/y.png' } }] };
    expect(estimateTokens('', [m])).toBe(Math.ceil((400 + 2) / 4) + 1600);
  });

  it('replaces images for models without image input and merges user turns', () => {
    const msgs: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'a' }] },
      { role: 'user', content: [{ type: 'tool_result', callId: 'c', content: [{ type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'AA' }, label: 'shot.png' }] }] },
    ];
    const out = prepareMessages(msgs, { capabilities: { imageInput: false } as ChatModel['capabilities'] });
    expect(out).toHaveLength(1);
    expect(out[0]!.content[0]).toMatchObject({ type: 'tool_result', content: [{ type: 'text', text: expect.stringContaining('shot.png not shown') }] });
    expect(out[0]!.content[1]).toEqual({ type: 'text', text: 'a' });
    expect(msgs[1]!.content[0]).toMatchObject({ content: [{ type: 'image' }] });
  });

  it('strips image data from recorded tool outputs only', () => {
    const data = 'A'.repeat(1000);
    expect(stripImageData({ shots: [{ path: 'a.png', image: { mediaType: 'image/png', data } }], note: data })).toEqual({
      shots: [{ path: 'a.png', image: { mediaType: 'image/png', data: '[750 bytes of image data not stored]' } }],
      note: data,
    });
  });
});

describe('design pipeline in a session', () => {
  it('records the request, the outcome and the delivered design', async () => {
    const fixture = await startJuiceFixture({ render: () => '<!doctype html><html lang="en"><title>P</title><p>Page</p></html>' });
    try {
      const workspace = await WorkspaceBoundary.open(root, { platform: platform.platform, homedir: base });
      const session = store.createSession({ mode: 'pipeline', modelConfig: { design: 'juice/juice-1' } });
      const events: RuntimeEvent[] = [];
      const r = await runPipelineInSession({
        store,
        sessionId: session.id,
        emit: (e) => events.push(e),
        signal: new AbortController().signal,
        pipeline: { requirement: 'A landing page.', output: 'designs/landing.html', budgets: { maxDesignGenerations: 2, maxRefinements: 1, maxDurationMs: 60_000 } },
        services: {
          generator: new JuiceDesignGenerator({ apiKey: fixture.apiKey, baseUrl: fixture.baseUrl, pollIntervalMs: 5, unsafeAllowFastPolling: true }),
          workspace,
          permissions: new PermissionManager({ policy: { mode: 'workspace-auto', allowCommands: [], denyCommands: [], allowDomains: [], allowMcpTools: [] }, prompter: async () => 'deny' }),
          backups: new BackupStore(path.join(root, '.zest', 'cache'), 'p1'),
        },
      });
      expect(r).toMatchObject({ status: 'completed', result: { status: 'unverified' } });
      const transcript = store.loadTranscript(session.id);
      expect(transcript.map((m) => m.role)).toEqual(['user', 'assistant']);
      expect((transcript[1]!.content[0] as { text: string }).text).toContain('Delivered designs/landing.html');
      expect(store.listArtifacts(session.id)).toEqual([expect.objectContaining({ kind: 'design', path: 'designs/landing.html' })]);
      expect(store.listDecisions(session.id).length).toBeGreaterThan(0);
      expect(store.getSession(session.id)!.usage).toMatchObject({ inputTokens: 1200, outputTokens: 3400, imagesGenerated: 1 });
      expect(kinds(events, 'phase').map((e) => (e as { phase: string }).phase)).toEqual(['understand', 'inspect', 'plan', 'generate', 'deliver']);
    } finally {
      await fixture.close();
    }
  });
});
