/**
 * TEST FIXTURE: a local HTTP server that implements the documented Juice
 * Platform contract (its OpenAPI document) closely enough to test the
 * adapter and the design pipeline end to end without credentials.
 *
 * It is NOT the Juice service and never ships in the CLI. Behavior it models:
 * bearer auth, idempotent creates (200 replay), job progression
 * pending → processing → completed over polls, `count`, `include=artifacts`,
 * `/html` 409 until completed, cancel, delete tombstones, /me, /models, and
 * scripted failures (429 + Retry-After, 500, 503, 402, failed jobs).
 */
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FixtureJob {
  id: string;
  prompt: string;
  model: string;
  seed: number | null;
  images: string[];
  referenceIds: string[];
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'canceled' | 'deleted';
  polls: number;
  createdAt: string;
  completedAt: string | null;
}

export interface FixtureOptions {
  apiKey?: string;
  /** Polls in `pending` and `processing` before completing. */
  pendingPolls?: number;
  processingPolls?: number;
  /** Responses to inject before normal handling, matched by method + path prefix, consumed in order. */
  failures?: Array<{ method: string; path: string; status: number; code: string; retryAfter?: string; details?: Record<string, unknown> }>;
  /** Makes every job with a prompt containing this text fail with the given error code. */
  failPromptsContaining?: { text: string; code: string; message: string };
  /** For `wait: "completed"` creates: finish the job during the wait (201) instead of timing out (202). */
  completeDuringWait?: boolean;
  /** Produces the page for a job. Default: a small page that echoes the brief. */
  render?: (job: FixtureJob) => string;
}

export interface JuiceFixture {
  url: string;
  baseUrl: string;
  apiKey: string;
  jobs: Map<string, FixtureJob>;
  requests: Array<{ method: string; path: string; headers: IncomingMessage['headers']; body: unknown }>;
  close(): Promise<void>;
}

export async function startJuiceFixture(options: FixtureOptions = {}): Promise<JuiceFixture> {
  const apiKey = options.apiKey ?? 'ms_live_fixture_key_0123456789';
  const jobs = new Map<string, FixtureJob>();
  const idempotency = new Map<string, { ids: string[]; batch: boolean }>();
  const requests: JuiceFixture['requests'] = [];
  const failures = [...(options.failures ?? [])];
  let base = '';

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => send(res, 500, err('INTERNAL_ERROR', String(error))));
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const path = url.pathname.replace(/^\/v1/, '');
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    requests.push({ method: req.method ?? 'GET', path: url.pathname + url.search, headers: req.headers, body });

    if (path === '/openapi.json') return send(res, 200, { openapi: '3.1.0', info: { version: '2026-10-15' } });
    // Asset URLs are public and unguessable in the real service; here, a tiny JPEG.
    if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
      const known = [...jobs.keys()].some((id) => url.pathname.startsWith(`/assets/${id}/`));
      if (!known) return send(res, 404, err('NOT_FOUND', 'No such asset.'));
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': FIXTURE_JPEG.length, 'cache-control': 'max-age=3600' });
      res.end(FIXTURE_JPEG);
      return;
    }
    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      return send(res, 401, err('UNAUTHORIZED', 'A valid API key is required.'));
    }
    const failIndex = failures.findIndex((f) => f.method === req.method && path.startsWith(f.path));
    if (failIndex !== -1) {
      const f = failures.splice(failIndex, 1)[0]!;
      return send(res, f.status, err(f.code, `Injected ${f.code}`, f.details), f.retryAfter ? { 'retry-after': f.retryAfter } : {});
    }

    if (req.method === 'GET' && path === '/me') {
      const active = [...jobs.values()].filter((j) => j.status === 'pending' || j.status === 'processing').length;
      return send(res, 200, {
        api_key: { id: 'key_1', name: 'fixture', prefix: apiKey.slice(0, 12), created_at: now(), last_used_at: now() },
        active_jobs: active,
        limits: { retention_days: null, wait_timeout_max_ms: 60000, max_active_jobs: 12 },
      });
    }
    if (req.method === 'GET' && path === '/models') {
      return send(res, 200, {
        object: 'list',
        data: [{ id: 'juice-1', object: 'model', default: true, name: 'Juice 1', aliases: ['juice-latest'] }],
      });
    }
    if (req.method === 'POST' && path === '/generations') {
      const b = body as { prompt?: string; model?: string; count?: number; seed?: number; images?: string[]; reference_ids?: string[]; wait?: string };
      if (typeof b?.prompt !== 'string' || b.prompt.trim().length === 0) {
        return send(res, 400, err('INVALID_REQUEST', 'prompt is required', { issues: [{ path: 'prompt', message: 'Required' }] }));
      }
      for (const ref of b.reference_ids ?? []) {
        const j = jobs.get(ref);
        if (!j || j.status !== 'completed') return send(res, 400, err('INVALID_REQUEST', `reference ${ref} is not a completed generation`));
      }
      const key = req.headers['idempotency-key'];
      if (typeof key === 'string' && idempotency.has(key)) {
        const prior = idempotency.get(key)!;
        const gens = prior.ids.map((id) => serialize(jobs.get(id)!, true));
        return send(res, 200, prior.batch ? { object: 'list', data: gens } : gens[0]);
      }
      const count = b.count ?? 1;
      const created: FixtureJob[] = [];
      for (let i = 0; i < count; i++) {
        const job: FixtureJob = {
          id: `gen_${randomBytes(18).toString('base64url').slice(0, 24)}`,
          prompt: b.prompt,
          model: b.model === 'juice-latest' ? 'juice-1' : (b.model ?? 'juice-1'),
          seed: b.seed === undefined ? null : b.seed + i,
          images: b.images ?? [],
          referenceIds: b.reference_ids ?? [],
          status: 'pending',
          polls: 0,
          createdAt: now(),
          completedAt: null,
        };
        jobs.set(job.id, job);
        created.push(job);
      }
      if (typeof key === 'string') idempotency.set(key, { ids: created.map((j) => j.id), batch: count > 1 });
      let status = 201;
      if (b.wait === 'completed') {
        if (options.completeDuringWait) {
          for (const j of created) {
            j.status = 'completed';
            j.completedAt = now();
          }
        } else {
          status = 202; // the documented wait timeout: jobs are still running
        }
      }
      const gens = created.map((j) => serialize(j, true));
      return send(res, status, count > 1 ? { object: 'list', data: gens } : gens[0]);
    }
    if (req.method === 'GET' && path === '/generations') {
      return send(res, 200, { object: 'list', data: [...jobs.values()].reverse().map((j) => serialize(j, false)), next_cursor: null });
    }
    const m = /^\/generations\/(gen_[A-Za-z0-9_-]{24})(\/html|\/cancel)?$/.exec(path);
    if (m) {
      const job = jobs.get(m[1]!);
      if (!job) return send(res, 404, err('NOT_FOUND', 'No such generation for this account.'));
      if (req.method === 'GET' && !m[2]) {
        advance(job);
        return send(res, 200, serialize(job, url.searchParams.get('include') === 'artifacts'));
      }
      if (req.method === 'GET' && m[2] === '/html') {
        if (job.status !== 'completed') return send(res, 409, err('GENERATION_NOT_COMPLETED', 'The job has no page.'));
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(page(job));
        return;
      }
      if (req.method === 'POST' && m[2] === '/cancel') {
        if (job.status === 'pending' || job.status === 'processing') job.status = 'canceled';
        return send(res, 200, serialize(job, false));
      }
      if (req.method === 'DELETE' && !m[2]) {
        job.status = 'deleted';
        return send(res, 200, { id: job.id, object: 'generation', status: 'deleted', deleted_at: now() });
      }
    }
    return send(res, 404, err('NOT_FOUND', `No route ${req.method} ${path}`));
  }

  function advance(job: FixtureJob): void {
    if (job.status !== 'pending' && job.status !== 'processing') return;
    job.polls++;
    const pending = options.pendingPolls ?? 1;
    const processing = options.processingPolls ?? 1;
    if (job.polls > pending + processing) {
      const f = options.failPromptsContaining;
      if (f && job.prompt.includes(f.text)) {
        job.status = 'failed';
      } else {
        job.status = 'completed';
        job.completedAt = now();
      }
    } else if (job.polls > pending) {
      job.status = 'processing';
    }
  }

  function page(job: FixtureJob): string {
    return options.render ? options.render(job) : defaultPage(job, base);
  }

  function serialize(job: FixtureJob, withArtifacts: boolean): Record<string, unknown> {
    const done = job.status === 'completed';
    const failedCfg = job.status === 'failed' ? options.failPromptsContaining : undefined;
    return {
      id: job.id,
      object: 'generation',
      status: job.status,
      source: 'api',
      model: job.model,
      prompt: job.status === 'deleted' ? '' : job.prompt,
      seed: job.seed,
      external_reference: null,
      client_request_id: null,
      client_user_id: null,
      images: job.images.map((u) => ({ url: u, width: 100, height: 100, content_type: 'image/png' })),
      reference_ids: job.referenceIds,
      title: done ? 'Fixture design' : null,
      share_url: null,
      stages: {
        page: { status: done ? 'completed' : job.status === 'processing' ? 'processing' : 'pending', started_at: null, completed_at: null, duration_ms: null, chars: null, finish_reason: null },
        images: { status: done ? 'completed' : 'pending', started_at: null, completed_at: null, duration_ms: null, generated: done ? 1 : 0, total: 1 },
      },
      usage: done ? { prompt_tokens: 1200, completion_tokens: 3400, images_generated: 1 } : null,
      warnings: [],
      error: failedCfg ? { code: failedCfg.code, message: failedCfg.message } : null,
      attempts: 1,
      ...(withArtifacts
        ? {
            artifacts: done
              ? {
                  html: page(job),
                  assets: [{ url: `${base}/assets/${job.id}/0.jpg`, width: 1536, height: 960, alt: 'Fixture image', content_type: 'image/jpeg', bytes: 1234 }],
                }
              : null,
          }
        : {}),
      created_at: job.createdAt,
      updated_at: now(),
      started_at: null,
      completed_at: job.completedAt,
      failed_at: null,
      canceled_at: null,
      deleted_at: null,
      expires_at: null,
    };
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  return {
    url: base,
    baseUrl: `${base}/v1`,
    apiKey,
    jobs,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** A valid 1×1 JPEG. */
export const FIXTURE_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);

function defaultPage(job: FixtureJob, base: string): string {
  const safe = job.prompt.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fixture design</title>
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#1d1f1a;background:#fbfbf7}main{max-width:960px;margin:0 auto;padding:48px 24px}h1{font-size:40px;line-height:1.1;margin:0 0 16px}img{max-width:100%;height:auto;display:block}</style>
</head><body><main><h1>Fixture design</h1><p>${safe}</p><img src="${base}/assets/${job.id}/0.jpg" alt="Fixture image" width="1536" height="960"></main></body></html>`;
}

function err(code: string, message: string, details?: Record<string, unknown>): Record<string, unknown> {
  return { error: { code, message, request_id: `req_${randomBytes(10).toString('hex')}`, ...(details ? { details } : {}) } };
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function now(): string {
  return new Date().toISOString();
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return text ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    return undefined;
  }
}
