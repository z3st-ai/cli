import { afterEach, describe, expect, it } from 'vitest';
import { JuiceClient, JuiceDesignGenerator, createDesignGenerator, type DesignProgress } from '@zest/providers';
import { startJuiceFixture, type FixtureOptions, type JuiceFixture } from '../../../tests/fixtures/juice-fixture-server.js';

let fixture: JuiceFixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

const fastRetry = { maxAttempts: 5, baseDelayMs: 5, maxDelayMs: 50, jitter: false };

async function setup(options: FixtureOptions = {}): Promise<{ fx: JuiceFixture; gen: JuiceDesignGenerator }> {
  fixture = await startJuiceFixture(options);
  const gen = new JuiceDesignGenerator({
    apiKey: fixture.apiKey,
    baseUrl: fixture.baseUrl,
    pollIntervalMs: 10,
    unsafeAllowFastPolling: true,
    retryPolicy: fastRetry,
    userAgent: 'zest-test/0.1.0',
  });
  return { fx: fixture, gen };
}

describe('JuiceDesignGenerator', () => {
  it('creates a job, follows it to completion, and returns the page with assets and usage', async () => {
    const { fx, gen } = await setup({ pendingPolls: 2, processingPolls: 2 });
    const progress: DesignProgress[] = [];
    const [artifact, ...rest] = await gen.generate({ prompt: 'A landing page for a family bakery in Lisbon' }, { onProgress: (p) => progress.push(p) });
    expect(rest).toHaveLength(0);
    expect(artifact).toMatchObject({
      provider: 'juice',
      model: 'juice-1',
      title: 'Fixture design',
      usage: { inputTokens: 1200, outputTokens: 3400, imagesGenerated: 1 },
      assets: [{ width: 1536, height: 960, alt: 'Fixture image', contentType: 'image/jpeg', bytes: 1234 }],
    });
    expect(artifact!.generationId).toMatch(/^gen_[A-Za-z0-9_-]{24}$/);
    expect(artifact!.html).toContain('family bakery in Lisbon');
    // The create response (pending) is reported first, then each poll.
    expect(progress.map((p) => p.status)).toEqual(['pending', 'pending', 'pending', 'processing', 'processing', 'completed']);
    expect(progress.at(-1)!.detail).toBe('page completed · images 1/1');

    const create = fx.requests.find((r) => r.method === 'POST' && r.path === '/v1/generations')!;
    expect(create.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(create.headers['user-agent']).toBe('zest-test/0.1.0');
    expect(create.body).toEqual({ prompt: 'A landing page for a family bakery in Lisbon', model: 'juice-1', wait: 'none' });
    // Artifacts are fetched once with include=artifacts after completion.
    expect(fx.requests.filter((r) => r.path.includes('include=artifacts'))).toHaveLength(1);
  });

  it('sends images, references, seed and count, and returns one artifact per variant', async () => {
    const { fx, gen } = await setup();
    const [first] = await gen.generate({ prompt: 'Base screen' });
    const variants = await gen.generate({
      prompt: 'Refine it',
      images: ['data:image/png;base64,iVBORw0KGgo='],
      referenceIds: [first!.generationId],
      seed: 7,
      variants: 3,
    });
    expect(variants).toHaveLength(3);
    expect(variants.map((v) => v.seed)).toEqual([7, 8, 9]);
    const create = fx.requests.filter((r) => r.method === 'POST' && r.path === '/v1/generations').at(-1)!;
    expect(create.body).toMatchObject({ count: 3, seed: 7, reference_ids: [first!.generationId], images: ['data:image/png;base64,iVBORw0KGgo='] });
  });

  it('retries 500 with the same Idempotency-Key, so only one job is created', async () => {
    const { fx, gen } = await setup({ failures: [{ method: 'POST', path: '/generations', status: 500, code: 'INTERNAL_ERROR' }] });
    await gen.generate({ prompt: 'Retry me' });
    const creates = fx.requests.filter((r) => r.method === 'POST' && r.path === '/v1/generations');
    expect(creates).toHaveLength(2);
    expect(creates[0]!.headers['idempotency-key']).toBe(creates[1]!.headers['idempotency-key']);
    expect(fx.jobs.size).toBe(1);
  });

  it('waits for Retry-After on 429 and retries 503', async () => {
    const { fx, gen } = await setup({
      failures: [
        { method: 'POST', path: '/generations', status: 429, code: 'TOO_MANY_REQUESTS', retryAfter: '0' },
        { method: 'GET', path: '/generations/', status: 503, code: 'PLATFORM_UNAVAILABLE' },
      ],
    });
    const [a] = await gen.generate({ prompt: 'Busy account' });
    expect(a!.html).toContain('Busy account');
    expect(fx.requests.filter((r) => r.method === 'POST' && r.path === '/v1/generations')).toHaveLength(2);
  });

  it('does not retry 401, 402 or 400, and maps them to actionable errors', async () => {
    fixture = await startJuiceFixture();
    const wrongKey = new JuiceDesignGenerator({ apiKey: 'ms_live_wrong_key_000000', baseUrl: fixture.baseUrl, retryPolicy: fastRetry });
    await expect(wrongKey.generate({ prompt: 'x' })).rejects.toMatchObject({ code: 'auth_failed', hint: expect.stringContaining('JUICE_API_KEY') });
    expect(fixture.requests).toHaveLength(1);
    await fixture.close();

    const { fx, gen } = await setup({
      failures: [
        {
          method: 'POST',
          path: '/generations',
          status: 402,
          code: 'INSUFFICIENT_FUNDS',
          details: { balance_usd: 0, in_flight_designs: 0, estimated_per_design_usd: 0.5, billing_url: 'https://tryjuice.ai/platform/billing' },
        },
      ],
    });
    await expect(gen.generate({ prompt: 'x' })).rejects.toMatchObject({
      code: 'insufficient_funds',
      hint: 'Add credits at https://tryjuice.ai/platform/billing.',
      details: expect.objectContaining({ status: 402, code: 'INSUFFICIENT_FUNDS', requestId: expect.stringMatching(/^req_/) }),
    });
    expect(fx.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  it('validates documented limits before sending', async () => {
    const { fx, gen } = await setup();
    await expect(gen.generate({ prompt: '   ' })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(gen.generate({ prompt: 'x'.repeat(32_001) })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(gen.generate({ prompt: 'x', images: ['a', 'b', 'c', 'd', 'e'] })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(gen.generate({ prompt: 'x', images: ['http://insecure.example/a.png'] })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(gen.generate({ prompt: 'x', referenceIds: ['not-an-id'] })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(gen.generate({ prompt: 'x', variants: 5 })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fx.requests).toHaveLength(0);
  });

  it('cancels the job on the server when the caller aborts', async () => {
    const { fx, gen } = await setup({ pendingPolls: 1000 });
    const controller = new AbortController();
    const promise = gen.generate({ prompt: 'Long job' }, { signal: controller.signal, onProgress: () => setTimeout(() => controller.abort(), 20) });
    await expect(promise).rejects.toMatchObject({ code: 'cancelled' });
    const job = [...fx.jobs.values()][0]!;
    expect(job.status).toBe('canceled');
    expect(fx.requests.some((r) => r.method === 'POST' && r.path.endsWith('/cancel'))).toBe(true);
  });

  it('reports failed jobs with their documented error code', async () => {
    const { gen } = await setup({ failPromptsContaining: { text: 'forbidden', code: 'CONTENT_FILTERED', message: 'The brief was filtered.' } });
    await expect(gen.generate({ prompt: 'something forbidden' })).rejects.toMatchObject({
      code: 'content_refused',
      message: expect.stringContaining('CONTENT_FILTERED'),
    });
  });

  it('gives up after maxWaitMs and cancels', async () => {
    fixture = await startJuiceFixture({ pendingPolls: 1000 });
    const gen = new JuiceDesignGenerator({ apiKey: fixture.apiKey, baseUrl: fixture.baseUrl, pollIntervalMs: 10, unsafeAllowFastPolling: true, maxWaitMs: 60 });
    await expect(gen.generate({ prompt: 'never finishes' })).rejects.toMatchObject({ code: 'timeout' });
    expect([...fixture.jobs.values()][0]!.status).toBe('canceled');
  });

  it('clamps the poll interval to the documented 2–5 s range', () => {
    expect(new JuiceDesignGenerator({ apiKey: 'ms_live_x_00000000', pollIntervalMs: 50 }).pollIntervalMs).toBe(2000);
    expect(new JuiceDesignGenerator({ apiKey: 'ms_live_x_00000000', pollIntervalMs: 60_000 }).pollIntervalMs).toBe(5000);
    expect(new JuiceDesignGenerator({ apiKey: 'ms_live_x_00000000' }).pollIntervalMs).toBe(3000);
  });

  it('refuses to start without a key', () => {
    expect(() => createDesignGenerator({ id: 'juice', type: 'juice' }, 'juice-1')).toThrow(/No Juice API key/);
  });
});

describe('JuiceClient', () => {
  it('reads /me, /models and lists, deletes and fetches HTML', async () => {
    const { gen } = await setup();
    const client: JuiceClient = gen.client;
    expect((await client.me()).limits.max_active_jobs).toBe(12);
    expect((await client.listModels()).data[0]).toMatchObject({ id: 'juice-1', default: true });
    const [a] = await gen.generate({ prompt: 'Keep me' });
    expect(await client.getGenerationHtml(a!.generationId)).toContain('Keep me');
    expect((await client.listGenerations({ limit: 5 })).data).toHaveLength(1);
    expect((await client.deleteGeneration(a!.generationId)).status).toBe('deleted');
    expect((await client.getGeneration(a!.generationId)).status).toBe('deleted');
  });

  it('returns 202 when a wait times out, then the job can be followed; 201 when it completes in time', async () => {
    const { fx, gen } = await setup();
    const timedOut = await gen.client.createGeneration({ prompt: 'slow', wait: 'completed', wait_timeout_ms: 1000 });
    expect(timedOut.status).toBe(202);
    expect(timedOut.generations[0]!.status).toBe('pending');
    await fx.close();

    const { gen: quick } = await setup({ completeDuringWait: true });
    const done = await quick.client.createGeneration({ prompt: 'fast', wait: 'completed', wait_timeout_ms: 1000 });
    expect(done.status).toBe(201);
    expect(done.generations[0]).toMatchObject({ status: 'completed', artifacts: { html: expect.stringContaining('fast') } });
  });

  it('maps 409 for HTML of an unfinished job, and rejects bad ids locally', async () => {
    const { gen } = await setup({ pendingPolls: 1000 });
    const { generations } = await gen.client.createGeneration({ prompt: 'unfinished' });
    await expect(gen.client.getGenerationHtml(generations[0]!.id)).rejects.toMatchObject({ code: 'conflict' });
    await expect(gen.client.getGeneration('gen_short')).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

describe('JuiceDesignGenerator.verify', () => {
  it('checks the key and the model with /me and /models, and starts no job', async () => {
    const { fx, gen } = await setup();
    await expect(gen.verify()).resolves.toMatch(/^key ms_live_fixt… \(fixture\) works; juice-1 is available; 0\/12 active jobs$/);
    expect(fx.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /v1/me', 'GET /v1/models']);
    expect(fx.jobs.size).toBe(0);

    const latest = new JuiceDesignGenerator({ apiKey: fx.apiKey, baseUrl: fx.baseUrl, model: 'juice-latest', retryPolicy: fastRetry });
    await expect(latest.verify()).resolves.toContain('juice-latest is available');
    const unknown = new JuiceDesignGenerator({ apiKey: fx.apiKey, baseUrl: fx.baseUrl, model: 'juice-9', retryPolicy: fastRetry });
    await expect(unknown.verify()).rejects.toMatchObject({ code: 'not_found' });
    const wrongKey = new JuiceDesignGenerator({ apiKey: 'ms_live_wrong_key_000000000', baseUrl: fx.baseUrl, retryPolicy: fastRetry });
    await expect(wrongKey.verify()).rejects.toMatchObject({ code: 'auth_failed' });
  });
});
