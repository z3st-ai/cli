import { mkdirSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import { ZestError, addUsage, isAlive, newId, redactor, type ContentPart, type Message, type ProviderState, type Usage } from '@zest/core';
import { MIGRATIONS, SCHEMA_VERSION } from './schema.js';

export type SessionStatus = 'active' | 'idle' | 'interrupted' | 'completed' | 'failed';
export type SessionMode = 'agent' | 'pipeline';

export interface SessionRecord {
  id: string;
  title: string | null;
  status: SessionStatus;
  mode: SessionMode;
  createdAt: number;
  updatedAt: number;
  /** Models per role, effort, permission mode: what the session ran with. */
  modelConfig: Record<string, unknown>;
  /** Snapshot of the project (inspection result, instruction file digest). */
  projectContext: Record<string, unknown> | null;
  usage: Usage;
  contextEpoch: number;
  ownerPid: number | null;
  ownerHost: string | null;
  heartbeatAt: number | null;
}

export interface StoredMessage extends Message {
  seq: number;
  epoch: number;
  kind: 'message' | 'summary' | 'recovery';
  model: string | null;
  usage: Usage | null;
  stopReason: string | null;
  createdAt: number;
}

export type ToolCallStatus = 'running' | 'succeeded' | 'failed' | 'denied' | 'interrupted';

export interface ToolCallRecord {
  callId: string;
  name: string;
  input: unknown;
  status: ToolCallStatus;
  output: unknown;
  error: string | null;
  permission: unknown;
  startedAt: number;
  finishedAt: number | null;
}

export interface ArtifactRecord {
  id: string;
  kind: string;
  path: string | null;
  description: string | null;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface EvaluationRecord {
  iteration: number;
  source: 'diagnostics' | 'critique' | 'comparison' | 'acceptance';
  target: string;
  viewport: string | null;
  passed: boolean | null;
  findings: unknown[];
  summary: string | null;
  createdAt: number;
}

export interface IterationRecord {
  number: number;
  phase: string;
  summary: string;
  data: Record<string, unknown>;
  createdAt: number;
}

export interface DecisionRecord {
  decision: string;
  rationale: string | null;
  createdAt: number;
}

export interface SessionStoreOptions {
  /** Injected for tests. */
  now?: () => number;
  pid?: number;
  host?: string;
  isProcessAlive?: (pid: number) => boolean;
  /** An owner whose heartbeat is older than this is gone. Default 2 minutes. */
  staleAfterMs?: number;
}

/** The text a recovered conversation gets for a tool call that never finished. */
export const INTERRUPTED_RESULT = 'Interrupted: Zest stopped before this tool call finished. Its effects, if any, are unknown; check before retrying.';

const DEFAULT_STALE_MS = 2 * 60_000;

/**
 * One SQLite database per workspace (`.zest/sessions/zest.db`), opened with
 * Node's built-in `node:sqlite`. Writes are synchronous and
 * small; WAL mode lets a second Zest process read while one writes.
 * Everything stored passes through the redactor first.
 */
export class SessionStore {
  readonly file: string;
  readonly #db: DatabaseSyncType;
  readonly #now: () => number;
  readonly #pid: number;
  readonly #host: string;
  readonly #isAlive: (pid: number) => boolean;
  readonly #staleMs: number;
  #depth = 0;
  #open = true;

  private constructor(file: string, db: DatabaseSyncType, options: SessionStoreOptions) {
    this.file = file;
    this.#db = db;
    this.#now = options.now ?? Date.now;
    this.#pid = options.pid ?? process.pid;
    this.#host = options.host ?? hostname();
    this.#isAlive = options.isProcessAlive ?? isAlive;
    this.#staleMs = options.staleAfterMs ?? DEFAULT_STALE_MS;
  }

  /** Opens (creating if needed) and migrates the database. Use ":memory:" for an in-memory store. */
  static open(file: string, options: SessionStoreOptions = {}): SessionStore {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    const { DatabaseSync } = loadSqlite();
    let db: DatabaseSyncType;
    try {
      db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
      db.exec('PRAGMA busy_timeout = 5000');
      if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = NORMAL');
    } catch (error) {
      throw new ZestError('io_error', `Could not open the session database ${file}: ${(error as Error).message}`, { cause: error });
    }
    const store = new SessionStore(file, db, options);
    store.#migrate();
    return store;
  }

  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.#db.close();
  }

  #migrate(): void {
    const row = this.#db.prepare('PRAGMA user_version').get() as { user_version: number };
    const current = row.user_version;
    if (current > SCHEMA_VERSION) {
      throw new ZestError('conflict', `The session database was created by a newer Zest (schema ${current}, this version understands ${SCHEMA_VERSION}).`, {
        hint: 'Upgrade Zest, or move .zest/sessions aside to start a new history.',
      });
    }
    for (let v = current; v < SCHEMA_VERSION; v++) {
      this.transaction(() => {
        this.#db.exec(MIGRATIONS[v]!);
        this.#db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  /** Runs `fn` in an immediate transaction (rolled back if it throws). Nested calls join the outer one. */
  transaction<T>(fn: () => T): T {
    if (this.#depth > 0) {
      this.#depth++;
      try {
        return fn();
      } finally {
        this.#depth--;
      }
    }
    this.#db.exec('BEGIN IMMEDIATE');
    this.#depth = 1;
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    } finally {
      this.#depth = 0;
    }
  }

  // ── Sessions ────────────────────────────────────────────────────────────

  createSession(input: { mode: SessionMode; title?: string; modelConfig: Record<string, unknown>; projectContext?: Record<string, unknown> }): SessionRecord {
    const id = newId('ses');
    const now = this.#now();
    this.#db
      .prepare(
        `INSERT INTO sessions (id, title, status, mode, created_at, updated_at, model_config, project_context, owner_pid, owner_host, heartbeat_at)
         VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.title ?? null, input.mode, now, now, json(input.modelConfig), input.projectContext ? json(input.projectContext) : null, this.#pid, this.#host, now);
    return this.getSession(id)!;
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    return row ? toSession(row) : undefined;
  }

  /** Finds a session by full id or unique prefix (as typed by a user). */
  findSession(idOrPrefix: string): SessionRecord {
    const exact = this.getSession(idOrPrefix);
    if (exact) return exact;
    const rows = this.#db
      .prepare("SELECT * FROM sessions WHERE id LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 2")
      .all(`${idOrPrefix.replace(/[\\%_]/g, '\\$&')}%`) as unknown as SessionRow[];
    if (rows.length === 1) return toSession(rows[0]!);
    if (rows.length === 0) throw new ZestError('not_found', `No session matches "${idOrPrefix}".`, { hint: 'Run `zest sessions` to list sessions.' });
    throw new ZestError('usage', `"${idOrPrefix}" matches more than one session; type more of the id.`);
  }

  listSessions(options: { limit?: number; status?: SessionStatus } = {}): SessionRecord[] {
    const limit = options.limit ?? 50;
    const rows = (
      options.status
        ? this.#db.prepare('SELECT * FROM sessions WHERE status = ? ORDER BY updated_at DESC LIMIT ?').all(options.status, limit)
        : this.#db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?').all(limit)
    ) as unknown as SessionRow[];
    return rows.map(toSession);
  }

  mostRecentSession(): SessionRecord | undefined {
    return this.listSessions({ limit: 1 })[0];
  }

  renameSession(id: string, title: string): void {
    this.#update(id, 'UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?', title, this.#now(), id);
  }

  deleteSession(id: string): void {
    const session = this.findSession(id);
    if (this.#ownedByOtherLiveProcess(session)) {
      throw new ZestError('conflict', `Session ${session.id} is in use by another Zest process (pid ${session.ownerPid}).`);
    }
    this.#db.prepare('DELETE FROM sessions WHERE id = ?').run(session.id);
  }

  /** Whether another process that is still alive holds the session. */
  #ownedByOtherLiveProcess(s: SessionRecord): boolean {
    if (s.status !== 'active' || s.ownerPid === null) return false;
    if (s.ownerPid === this.#pid && s.ownerHost === this.#host) return false;
    const fresh = s.heartbeatAt !== null && this.#now() - s.heartbeatAt < this.#staleMs;
    if (!fresh) return false;
    // A process on another machine (shared folder) can only be judged by its heartbeat.
    return s.ownerHost !== this.#host || this.#isAlive(s.ownerPid);
  }

  /** Claims a session for this process (resume). Fails if another live process holds it. */
  acquire(id: string): SessionRecord {
    return this.transaction(() => {
      const session = this.findSession(id);
      if (this.#ownedByOtherLiveProcess(session)) {
        throw new ZestError('conflict', `Session ${session.id} is open in another Zest process (pid ${session.ownerPid} on ${session.ownerHost}).`, {
          hint: 'Close the other Zest, or wait two minutes after it stopped responding.',
        });
      }
      if (session.status === 'active') this.#interruptLocked(session.id);
      const now = this.#now();
      this.#db
        .prepare("UPDATE sessions SET status = 'active', owner_pid = ?, owner_host = ?, heartbeat_at = ?, updated_at = ? WHERE id = ?")
        .run(this.#pid, this.#host, now, now, session.id);
      return this.getSession(session.id)!;
    });
  }

  heartbeat(id: string): void {
    this.#db.prepare('UPDATE sessions SET heartbeat_at = ? WHERE id = ? AND owner_pid = ? AND owner_host = ?').run(this.#now(), id, this.#pid, this.#host);
  }

  /** Releases ownership; the session can be resumed later. */
  release(id: string, status: Exclude<SessionStatus, 'active' | 'interrupted'> = 'idle'): void {
    this.#db
      .prepare('UPDATE sessions SET status = ?, owner_pid = NULL, owner_host = NULL, heartbeat_at = NULL, updated_at = ? WHERE id = ? AND owner_pid = ? AND owner_host = ?')
      .run(status, this.#now(), id, this.#pid, this.#host);
  }

  addUsage(id: string, usage: Usage): void {
    const session = this.getSession(id);
    if (!session) throw new ZestError('not_found', `No session ${id}.`);
    this.#update(id, 'UPDATE sessions SET usage = ?, updated_at = ? WHERE id = ?', json(addUsage(session.usage, usage)), this.#now(), id);
  }

  setProjectContext(id: string, context: Record<string, unknown>): void {
    this.#update(id, 'UPDATE sessions SET project_context = ?, updated_at = ? WHERE id = ?', json(context), this.#now(), id);
  }

  // ── Conversation ────────────────────────────────────────────────────────

  appendMessage(
    sessionId: string,
    message: Message,
    meta: { kind?: StoredMessage['kind']; model?: string; usage?: Usage; stopReason?: string } = {},
  ): number {
    return this.transaction(() => {
      const session = this.getSession(sessionId);
      if (!session) throw new ZestError('not_found', `No session ${sessionId}.`);
      const seq = this.#nextSeq(sessionId);
      const now = this.#now();
      this.#db
        .prepare(
          `INSERT INTO messages (session_id, seq, epoch, kind, role, content, provider_state, model, usage, stop_reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          seq,
          session.contextEpoch,
          meta.kind ?? 'message',
          message.role,
          json(message.content),
          message.providerState ? storableState(message.providerState) : null,
          meta.model ?? null,
          meta.usage ? json(meta.usage) : null,
          meta.stopReason ?? null,
          now,
        );
      this.#db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
      return seq;
    });
  }

  /** The messages the model should see: the current context epoch, in order. */
  loadContext(sessionId: string): StoredMessage[] {
    const session = this.getSession(sessionId);
    if (!session) throw new ZestError('not_found', `No session ${sessionId}.`);
    const rows = this.#db
      .prepare('SELECT * FROM messages WHERE session_id = ? AND epoch = ? ORDER BY seq')
      .all(sessionId, session.contextEpoch) as unknown as MessageRow[];
    return rows.map(toMessage);
  }

  /** Every message across all epochs (the full transcript). */
  loadTranscript(sessionId: string): StoredMessage[] {
    const rows = this.#db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY seq').all(sessionId) as unknown as MessageRow[];
    return rows.map(toMessage);
  }

  /**
   * Compaction: starts a new context epoch whose first message is the
   * summary. Earlier messages stay in the transcript; history is never edited.
   */
  compact(sessionId: string, summary: string): number {
    return this.transaction(() => {
      const session = this.getSession(sessionId);
      if (!session) throw new ZestError('not_found', `No session ${sessionId}.`);
      const epoch = session.contextEpoch + 1;
      this.#db.prepare('UPDATE sessions SET context_epoch = ?, updated_at = ? WHERE id = ?').run(epoch, this.#now(), sessionId);
      this.appendMessage(sessionId, { role: 'user', content: [{ type: 'text', text: summary }] }, { kind: 'summary' });
      return epoch;
    });
  }

  #nextSeq(sessionId: string): number {
    const row = this.#db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE session_id = ?').get(sessionId) as { next: number };
    return row.next;
  }

  // ── Tool calls ──────────────────────────────────────────────────────────

  recordToolStart(sessionId: string, call: { callId: string; name: string; input: unknown; permission?: unknown }): void {
    this.#db
      .prepare(
        `INSERT INTO tool_calls (session_id, call_id, name, input, status, permission, started_at) VALUES (?, ?, ?, ?, 'running', ?, ?)
         ON CONFLICT (session_id, call_id) DO UPDATE SET status = 'running', input = excluded.input, permission = excluded.permission, started_at = excluded.started_at`,
      )
      .run(sessionId, call.callId, call.name, json(call.input), call.permission === undefined ? null : json(call.permission), this.#now());
  }

  recordToolEnd(sessionId: string, callId: string, result: { status: Exclude<ToolCallStatus, 'running'>; output?: unknown; error?: string; permission?: unknown }): void {
    const changed = this.#db
      .prepare('UPDATE tool_calls SET status = ?, output = ?, error = ?, permission = COALESCE(?, permission), finished_at = ? WHERE session_id = ? AND call_id = ?')
      .run(
        result.status,
        result.output === undefined ? null : json(result.output),
        result.error === undefined ? null : redactor.redact(result.error),
        result.permission === undefined ? null : json(result.permission),
        this.#now(),
        sessionId,
        callId,
      );
    if (changed.changes === 0) throw new ZestError('not_found', `No tool call ${callId} in session ${sessionId}.`);
  }

  listToolCalls(sessionId: string): ToolCallRecord[] {
    const rows = this.#db.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY id').all(sessionId) as unknown as ToolCallRow[];
    return rows.map((r) => ({
      callId: r.call_id,
      name: r.name,
      input: parse(r.input),
      status: r.status,
      output: r.output === null ? null : parse(r.output),
      error: r.error,
      permission: r.permission === null ? null : parse(r.permission),
      startedAt: r.started_at,
      finishedAt: r.finished_at,
    }));
  }

  // ── Artifacts, evaluations, iterations, decisions ───────────────────────

  addArtifact(sessionId: string, a: { kind: string; path?: string; description?: string; metadata?: Record<string, unknown> }): string {
    const id = newId('art');
    this.#db
      .prepare('INSERT INTO artifacts (id, session_id, kind, path, description, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, sessionId, a.kind, a.path ?? null, a.description ?? null, json(a.metadata ?? {}), this.#now());
    return id;
  }

  listArtifacts(sessionId: string): ArtifactRecord[] {
    const rows = this.#db.prepare('SELECT * FROM artifacts WHERE session_id = ? ORDER BY created_at, rowid').all(sessionId) as unknown as ArtifactRow[];
    return rows.map((r) => ({ id: r.id, kind: r.kind, path: r.path, description: r.description, metadata: parse(r.metadata) as Record<string, unknown>, createdAt: r.created_at }));
  }

  addEvaluation(sessionId: string, e: Omit<EvaluationRecord, 'createdAt'>): void {
    this.#db
      .prepare('INSERT INTO evaluations (session_id, iteration, source, target, viewport, passed, findings, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(sessionId, e.iteration, e.source, e.target, e.viewport, e.passed === null ? null : e.passed ? 1 : 0, json(e.findings), e.summary, this.#now());
  }

  listEvaluations(sessionId: string): EvaluationRecord[] {
    const rows = this.#db.prepare('SELECT * FROM evaluations WHERE session_id = ? ORDER BY iteration, id').all(sessionId) as unknown as EvaluationRow[];
    return rows.map((r) => ({
      iteration: r.iteration,
      source: r.source,
      target: r.target,
      viewport: r.viewport,
      passed: r.passed === null ? null : r.passed === 1,
      findings: parse(r.findings) as unknown[],
      summary: r.summary,
      createdAt: r.created_at,
    }));
  }

  addIteration(sessionId: string, it: { number: number; phase: string; summary: string; data?: Record<string, unknown> }): void {
    this.#db
      .prepare('INSERT INTO iterations (session_id, number, phase, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sessionId, it.number, it.phase, it.summary, json(it.data ?? {}), this.#now());
  }

  listIterations(sessionId: string): IterationRecord[] {
    const rows = this.#db.prepare('SELECT * FROM iterations WHERE session_id = ? ORDER BY number, id').all(sessionId) as unknown as IterationRow[];
    return rows.map((r) => ({ number: r.number, phase: r.phase, summary: r.summary, data: parse(r.data) as Record<string, unknown>, createdAt: r.created_at }));
  }

  addDecision(sessionId: string, decision: string, rationale?: string): void {
    this.#db.prepare('INSERT INTO decisions (session_id, decision, rationale, created_at) VALUES (?, ?, ?, ?)').run(sessionId, redactor.redact(decision), rationale ? redactor.redact(rationale) : null, this.#now());
  }

  listDecisions(sessionId: string): DecisionRecord[] {
    const rows = this.#db.prepare('SELECT * FROM decisions WHERE session_id = ? ORDER BY id').all(sessionId) as unknown as DecisionRow[];
    return rows.map((r) => ({ decision: r.decision, rationale: r.rationale, createdAt: r.created_at }));
  }

  // ── Crash recovery ──────────────────────────────────────────────────────

  /**
   * Marks sessions whose owner is gone as `interrupted`, ends their running
   * tool calls, and gives unanswered tool calls a synthetic result so the
   * conversation is valid for any provider. Safe to run at every start.
   */
  recover(): { interrupted: string[] } {
    const active = this.listSessions({ status: 'active', limit: 10_000 });
    const interrupted: string[] = [];
    for (const session of active) {
      if (session.ownerPid === this.#pid && session.ownerHost === this.#host) continue;
      if (this.#ownedByOtherLiveProcess(session)) continue;
      this.transaction(() => this.#interruptLocked(session.id));
      interrupted.push(session.id);
    }
    return { interrupted };
  }

  #interruptLocked(sessionId: string): void {
    const now = this.#now();
    this.#db
      .prepare("UPDATE tool_calls SET status = 'interrupted', error = ?, finished_at = ? WHERE session_id = ? AND status = 'running'")
      .run(INTERRUPTED_RESULT, now, sessionId);
    this.#db
      .prepare("UPDATE sessions SET status = 'interrupted', owner_pid = NULL, owner_host = NULL, heartbeat_at = NULL, updated_at = ? WHERE id = ?")
      .run(now, sessionId);
    const missing = unansweredToolCalls(this.loadContext(sessionId));
    if (missing.length > 0) {
      const content: ContentPart[] = missing.map((id) => ({ type: 'tool_result', callId: id, content: [{ type: 'text', text: INTERRUPTED_RESULT }], isError: true }));
      this.appendMessage(sessionId, { role: 'user', content }, { kind: 'recovery' });
    }
  }

  #update(id: string, sql: string, ...params: SQLInputValue[]): void {
    const result = this.#db.prepare(sql).run(...params);
    if (result.changes === 0) throw new ZestError('not_found', `No session ${id}.`);
  }
}

/** Tool calls in the last assistant message that no later message answers. */
export function unansweredToolCalls(messages: readonly Message[]): string[] {
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'assistant') {
      lastAssistant = i;
      break;
    }
  }
  if (lastAssistant === -1) return [];
  const calls = messages[lastAssistant]!.content.filter((p) => p.type === 'tool_call').map((p) => (p as { id: string }).id);
  const answered = new Set(
    messages
      .slice(lastAssistant + 1)
      .flatMap((m) => m.content)
      .filter((p) => p.type === 'tool_result')
      .map((p) => (p as { callId: string }).callId),
  );
  return calls.filter((id) => !answered.has(id));
}

let sqliteModule: typeof import('node:sqlite') | undefined;

/**
 * Loads node:sqlite on first use, so commands that never touch sessions do
 * not load it. Node 22 prints an ExperimentalWarning for it; the CLI filters
 * that one warning.
 */
function loadSqlite(): typeof import('node:sqlite') {
  if (!sqliteModule) {
    try {
      sqliteModule = process.getBuiltinModule('node:sqlite');
    } catch (error) {
      throw new ZestError('unsupported', `This Node.js (${process.version}) has no node:sqlite module.`, {
        hint: 'Zest needs Node.js 22.13 or later.',
        cause: error,
      });
    }
    if (!sqliteModule) {
      throw new ZestError('unsupported', `This Node.js (${process.version}) has no node:sqlite module.`, { hint: 'Zest needs Node.js 22.13 or later.' });
    }
  }
  return sqliteModule;
}

/**
 * Provider state may be signed (Anthropic thinking blocks), so it cannot be
 * edited. If redaction would change it, it is not stored: a resumed session
 * then replays that turn from its neutral content instead.
 */
function storableState(state: ProviderState): string | null {
  const raw = JSON.stringify(state);
  return JSON.stringify(redactor.redactValue(state)) === raw ? raw : null;
}

function json(value: unknown): string {
  return JSON.stringify(redactor.redactValue(value));
}

function parse(text: string): unknown {
  return JSON.parse(text) as unknown;
}

interface SessionRow {
  id: string;
  title: string | null;
  status: SessionStatus;
  mode: SessionMode;
  created_at: number;
  updated_at: number;
  model_config: string;
  project_context: string | null;
  usage: string;
  context_epoch: number;
  owner_pid: number | null;
  owner_host: string | null;
  heartbeat_at: number | null;
}
interface MessageRow {
  seq: number;
  epoch: number;
  kind: StoredMessage['kind'];
  role: 'user' | 'assistant';
  content: string;
  provider_state: string | null;
  model: string | null;
  usage: string | null;
  stop_reason: string | null;
  created_at: number;
}
interface ToolCallRow {
  call_id: string;
  name: string;
  input: string;
  status: ToolCallStatus;
  output: string | null;
  error: string | null;
  permission: string | null;
  started_at: number;
  finished_at: number | null;
}
interface ArtifactRow {
  id: string;
  kind: string;
  path: string | null;
  description: string | null;
  metadata: string;
  created_at: number;
}
interface EvaluationRow {
  iteration: number;
  source: EvaluationRecord['source'];
  target: string;
  viewport: string | null;
  passed: number | null;
  findings: string;
  summary: string | null;
  created_at: number;
}
interface IterationRow {
  number: number;
  phase: string;
  summary: string;
  data: string;
  created_at: number;
}
interface DecisionRow {
  decision: string;
  rationale: string | null;
  created_at: number;
}

function toSession(r: SessionRow): SessionRecord {
  return {
    id: r.id,
    title: r.title,
    status: r.status,
    mode: r.mode,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    modelConfig: parse(r.model_config) as Record<string, unknown>,
    projectContext: r.project_context === null ? null : (parse(r.project_context) as Record<string, unknown>),
    usage: parse(r.usage) as Usage,
    contextEpoch: r.context_epoch,
    ownerPid: r.owner_pid,
    ownerHost: r.owner_host,
    heartbeatAt: r.heartbeat_at,
  };
}

function toMessage(r: MessageRow): StoredMessage {
  return {
    role: r.role,
    content: parse(r.content) as ContentPart[],
    ...(r.provider_state ? { providerState: parse(r.provider_state) as ProviderState } : {}),
    seq: r.seq,
    epoch: r.epoch,
    kind: r.kind,
    model: r.model,
    usage: r.usage === null ? null : (parse(r.usage) as Usage),
    stopReason: r.stop_reason,
    createdAt: r.created_at,
  };
}
