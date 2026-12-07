/**
 * A scripted OpenAI-compatible chat server for tests: `POST /v1/chat/completions`
 * streams the next scripted turn as SSE (text and/or tool calls, then usage),
 * and `GET /v1/models` lists the model. It records every request body.
 *
 * Tests point Zest at it through their own configuration
 * (`providers.<id>.type = "openai-compatible"`, a 127.0.0.1 baseUrl). It is
 * never registered as a provider.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface ChatFixtureTurn {
  text?: string;
  calls?: Array<{ name: string; arguments: unknown }>;
  /** Default: "tool_calls" when there are calls, else "stop". */
  finishReason?: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
}

export interface ChatFixture {
  url: string;
  baseUrl: string;
  model: string;
  /** Request bodies of /chat/completions, in order. */
  requests: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

export async function startChatFixture(options: { model?: string; turns: ChatFixtureTurn[] }): Promise<ChatFixture> {
  const model = options.model ?? 'scripted-1';
  const turns = [...options.turns];
  const requests: Array<Record<string, unknown>> = [];
  let callN = 0;

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://fixture').pathname;
      if (req.method === 'GET' && path === '/v1/models') return send(res, 200, { object: 'list', data: [{ id: model, object: 'model' }] });
      if (req.method !== 'POST' || path !== '/v1/chat/completions') return send(res, 404, { error: { message: 'not found' } });
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        return send(res, 400, { error: { message: 'invalid JSON' } });
      }
      requests.push(body);
      const turn = turns.shift() ?? { text: 'Done.' };
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const data = (o: unknown): void => void res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (turn.text) data({ model, choices: [{ index: 0, delta: { role: 'assistant', content: turn.text } }] });
      (turn.calls ?? []).forEach((c, index) => {
        data({ model, choices: [{ index: 0, delta: { tool_calls: [{ index, id: `call_${++callN}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } }] } }] });
      });
      data({ model, choices: [{ index: 0, delta: {}, finish_reason: turn.finishReason ?? (turn.calls?.length ? 'tool_calls' : 'stop') }] });
      data({ model, choices: [], usage: turn.usage ?? { prompt_tokens: 100, completion_tokens: 20 } });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    baseUrl: `${url}/v1`,
    model,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
