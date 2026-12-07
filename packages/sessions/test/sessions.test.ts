import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { redactor, type Message } from '@zest/core';
import { INTERRUPTED_RESULT, SCHEMA_VERSION, SessionStore, unansweredToolCalls } from '@zest/sessions';

let dir: string;
let file: string;
let clock: number;
const stores: SessionStore[] = [];

const open = (opts: { pid?: number; host?: string; alive?: (pid: number) => boolean } = {}): SessionStore => {
  const s = SessionStore.open(file, {
    now: () => clock,
    pid: opts.pid ?? 1000,
    host: opts.host ?? 'devbox',
    isProcessAlive: opts.alive ?? (() => true),
  });
  stores.push(s);
  return s;
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'zest-sessions-'));
  file = path.join(dir, '.zest', 'sessions', 'zest.db');
  clock = 1_700_000_000_000;
});
afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  await rm(dir, { recursive: true, force: true });
});

const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] });

describe('SessionStore', () => {
  it('creates the database with the current schema and reopens it', () => {
    const a = open();
    const s = a.createSession({ mode: 'agent', title: 'Landing page', modelConfig: { orchestration: 'anthropic/claude-opus-5-5' } });
    a.close();
    const b = open();
    expect(b.getSession(s.id)).toMatchObject({ title: 'Landing page', status: 'active', mode: 'agent', modelConfig: { orchestration: 'anthropic/claude-opus-5-5' } });
    expect(SCHEMA_VERSION).toBe(1);
  });

  it('stores the conversation with provider state, usage and order', () => {
    const store = open();
    const s = store.createSession({ mode: 'agent', modelConfig: {} });
    store.appendMessage(s.id, user('Design a pricing page'));
    store.appendMessage(
      s.id,
      { role: 'assistant', content: [{ type: 'text', text: 'On it.' }], providerState: { provider: 'anthropic', model: 'claude-opus-5-5', data: [{ type: 'thinking', thinking: 'plan', signature: 'sig' }] } },
      { model: 'claude-opus-5-5', usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'end_turn' },
    );
    store.addUsage(s.id, { inputTokens: 10, outputTokens: 5 });
    store.addUsage(s.id, { inputTokens: 1, outputTokens: 2, cacheReadTokens: 7 });
    const context = store.loadContext(s.id);
    expect(context.map((m) => [m.seq, m.role, m.kind])).toEqual([
      [1, 'user', 'message'],
      [2, 'assistant', 'message'],
    ]);
    expect(context[1]).toMatchObject({ providerState: { provider: 'anthropic', data: [{ signature: 'sig' }] }, usage: { inputTokens: 10 }, stopReason: 'end_turn' });
    expect(store.getSession(s.id)!.usage).toEqual({ inputTokens: 11, outputTokens: 7, cacheReadTokens: 7 });
  });

  it('redacts secrets, and drops signed provider state rather than editing it', () => {
    redactor.addSecret('ms_live_supersecretvalue123');
    const store = open();
    const s = store.createSession({ mode: 'agent', modelConfig: {} });
    store.appendMessage(s.id, user('my key is ms_live_supersecretvalue123'));
    store.appendMessage(s.id, {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      providerState: { provider: 'anthropic', model: 'm', data: [{ type: 'thinking', thinking: 'the key ms_live_supersecretvalue123', signature: 's' }] },
    });
    const [first, second] = store.loadContext(s.id);
    expect(JSON.stringify(first!.content)).not.toContain('supersecret');
    expect(second!.providerState).toBeUndefined();
  });

  it('compacts by starting a new context epoch and keeps the full transcript', () => {
    const store = open();
    const s = store.createSession({ mode: 'agent', modelConfig: {} });
    store.appendMessage(s.id, user('one'));
    store.appendMessage(s.id, { role: 'assistant', content: [{ type: 'text', text: 'two' }] });
    expect(store.compact(s.id, 'Summary: the user asked for one; Zest answered two.')).toBe(1);
    store.appendMessage(s.id, user('three'));
    expect(store.loadContext(s.id).map((m) => [m.kind, m.epoch])).toEqual([
      ['summary', 1],
      ['message', 1],
    ]);
    expect(store.loadTranscript(s.id)).toHaveLength(4);
  });

  it('records tool calls, artifacts, evaluations, iterations and decisions', () => {
    const store = open();
    const s = store.createSession({ mode: 'pipeline', modelConfig: {} });
    store.recordToolStart(s.id, { callId: 'c1', name: 'write_file', input: { path: 'index.html' }, permission: { allowed: true, via: 'policy' } });
    clock += 25;
    store.recordToolEnd(s.id, 'c1', { status: 'succeeded', output: { bytes: 120 } });
    expect(() => store.recordToolEnd(s.id, 'nope', { status: 'failed' })).toThrow(/No tool call/);
    expect(store.listToolCalls(s.id)).toEqual([
      expect.objectContaining({ callId: 'c1', status: 'succeeded', output: { bytes: 120 }, permission: { allowed: true, via: 'policy' }, finishedAt: clock }),
    ]);

    store.addArtifact(s.id, { kind: 'design', path: 'index.html', metadata: { generationId: 'gen_x' } });
    store.addEvaluation(s.id, { iteration: 1, source: 'diagnostics', target: 'index.html', viewport: 'mobile', passed: false, findings: [{ kind: 'overflow' }], summary: '1 problem' });
    store.addIteration(s.id, { number: 1, phase: 'refine', summary: 'Fixed overflow' });
    store.addDecision(s.id, 'Use the existing Button component', 'Consistency with the design system');
    expect(store.listArtifacts(s.id)).toEqual([expect.objectContaining({ kind: 'design', metadata: { generationId: 'gen_x' } })]);
    expect(store.listEvaluations(s.id)).toEqual([expect.objectContaining({ passed: false, findings: [{ kind: 'overflow' }] })]);
    expect(store.listIterations(s.id)[0]).toMatchObject({ number: 1, phase: 'refine' });
    expect(store.listDecisions(s.id)[0]).toMatchObject({ rationale: 'Consistency with the design system' });
  });

  it('create → append → crash (no release) → recover → resume', () => {
    // Process 1000 starts a turn: the model calls two tools, one finishes, then the process dies.
    const crashed = open({ pid: 1000 });
    const s = crashed.createSession({ mode: 'agent', modelConfig: {} });
    crashed.appendMessage(s.id, user('Build it'));
    crashed.appendMessage(s.id, {
      role: 'assistant',
      content: [
        { type: 'tool_call', id: 'call_a', name: 'read_file', input: { path: 'a' } },
        { type: 'tool_call', id: 'call_b', name: 'execute_command', input: { command: 'npm run build' } },
      ],
    });
    crashed.recordToolStart(s.id, { callId: 'call_a', name: 'read_file', input: {} });
    crashed.recordToolEnd(s.id, 'call_a', { status: 'succeeded' });
    crashed.recordToolStart(s.id, { callId: 'call_b', name: 'execute_command', input: {} });
    // No release; the handle is simply abandoned.

    // Process 2000 starts while 1000 is still alive: nothing is touched.
    clock += 1000;
    const second = open({ pid: 2000, alive: (pid) => pid === 1000 });
    expect(second.recover().interrupted).toEqual([]);
    expect(() => second.acquire(s.id)).toThrow(/open in another Zest process/);

    // 1000 is gone.
    const third = open({ pid: 3000, alive: () => false });
    expect(third.recover().interrupted).toEqual([s.id]);
    expect(third.getSession(s.id)).toMatchObject({ status: 'interrupted', ownerPid: null });
    expect(third.listToolCalls(s.id).map((c) => c.status)).toEqual(['succeeded', 'interrupted']);
    const context = third.loadContext(s.id);
    expect(context.at(-1)).toMatchObject({
      kind: 'recovery',
      role: 'user',
      content: [
        { type: 'tool_result', callId: 'call_a', isError: true, content: [{ type: 'text', text: INTERRUPTED_RESULT }] },
        { type: 'tool_result', callId: 'call_b', isError: true },
      ],
    });
    expect(unansweredToolCalls(context)).toEqual([]);

    // Resume, by id prefix.
    const resumed = third.acquire(s.id.slice(0, 12));
    expect(resumed).toMatchObject({ id: s.id, status: 'active', ownerPid: 3000 });
    third.appendMessage(s.id, user('continue'));
    third.release(s.id, 'completed');
    expect(third.getSession(s.id)).toMatchObject({ status: 'completed', ownerPid: null });
    // Recovery is idempotent.
    expect(third.recover().interrupted).toEqual([]);
  });

  it('treats an owner with a stale heartbeat as gone, even if its pid is reused', () => {
    const a = open({ pid: 1000 });
    const s = a.createSession({ mode: 'agent', modelConfig: {} });
    clock += 3 * 60_000;
    const b = open({ pid: 2000, alive: () => true });
    expect(b.recover().interrupted).toEqual([s.id]);
  });

  it('judges owners on other machines by heartbeat only', () => {
    const a = open({ pid: 1000, host: 'laptop' });
    const s = a.createSession({ mode: 'agent', modelConfig: {} });
    clock += 30_000;
    a.heartbeat(s.id);
    const b = open({ pid: 1000, host: 'desktop', alive: () => false });
    expect(b.recover().interrupted).toEqual([]);
    clock += 3 * 60_000;
    expect(b.recover().interrupted).toEqual([s.id]);
  });

  it('lists, finds by prefix, renames and deletes', () => {
    const store = open();
    const one = store.createSession({ mode: 'agent', modelConfig: {} });
    clock += 1;
    const two = store.createSession({ mode: 'pipeline', modelConfig: {} });
    clock += 1;
    store.renameSession(one.id, 'Checkout');
    expect(store.listSessions().map((x) => x.id)).toEqual([one.id, two.id]);
    expect(store.mostRecentSession()!.id).toBe(one.id);
    expect(() => store.findSession('ses_')).toThrow(/more than one/);
    expect(() => store.findSession('nothing')).toThrow(/No session/);
    store.deleteSession(two.id);
    expect(store.getSession(two.id)).toBeUndefined();
  });

  it('refuses a database from a newer schema', () => {
    const store = open();
    store.transaction(() => store.createSession({ mode: 'agent', modelConfig: {} }));
    store.close();
    const raw = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(file);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    expect(() => open()).toThrow(/newer Zest/);
  });

  it('rolls back a failed transaction', () => {
    const store = open();
    const s = store.createSession({ mode: 'agent', modelConfig: {} });
    expect(() =>
      store.transaction(() => {
        store.appendMessage(s.id, user('kept?'));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(store.loadContext(s.id)).toHaveLength(0);
  });
});
