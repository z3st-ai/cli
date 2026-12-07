#!/usr/bin/env node
/**
 * TEST FIXTURE: a small MCP server on stdio, built with the official SDK, for
 * the MCP client tests (`@zest/mcp`) and the CLI's agent tests. It is never
 * registered or shipped; tests configure it as `mcp.servers.<name>` with
 * `command: process.execPath` and this file as the argument.
 *
 * Tools: echo, env (reports chosen variables), image (a 1×1 PNG), fail
 * (isError), slow (progress notifications, honors cancellation), spawn_child
 * (starts a grandchild process and returns its pid), add_tool (adds "late"
 * and sends tools/list_changed), dotted.name (a name providers reject).
 *
 * Flags: --exit (write to stderr and exit 3 before the handshake),
 * --silent (read stdin, never answer).
 */
import { spawn } from 'node:child_process';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const args = process.argv.slice(2);
if (args.includes('--exit')) {
  process.stderr.write('fixture: missing configuration file, giving up\n');
  process.exit(3);
}
if (args.includes('--silent')) {
  process.stdin.resume();
  setInterval(() => {}, 1000);
} else {
  const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const children = [];
  const tools = [
    { name: 'echo', description: 'Echo the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    { name: 'env', description: 'Report environment variables.', inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } }, required: ['names'] } },
    { name: 'image', description: 'Return a 1x1 PNG.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'fail', description: 'Always fails.', inputSchema: { type: 'object', properties: {} } },
    { name: 'slow', description: 'Wait, reporting progress.', inputSchema: { type: 'object', properties: { ms: { type: 'number' } } } },
    { name: 'spawn_child', description: 'Start a grandchild process.', inputSchema: { type: 'object', properties: {} } },
    { name: 'add_tool', description: 'Add the tool "late".', inputSchema: { type: 'object', properties: {} } },
    { name: 'dotted.name', description: 'A name with a dot.', inputSchema: { type: 'object', properties: {} } },
  ];
  const server = new Server({ name: 'zest-fixture', version: '1.2.3' }, { capabilities: { tools: { listChanged: true } }, instructions: 'Fixture server for tests.' });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const a = request.params.arguments ?? {};
    const text = (t) => ({ content: [{ type: 'text', text: t }] });
    switch (request.params.name) {
      case 'echo':
        return text(`echo: ${a.text}`);
      case 'env':
        return text(JSON.stringify(Object.fromEntries(a.names.map((n) => [n, process.env[n] ?? null]))));
      case 'image':
        return { content: [{ type: 'text', text: 'one pixel' }, { type: 'image', data: PNG_1x1, mimeType: 'image/png' }] };
      case 'fail':
        return { content: [{ type: 'text', text: 'it broke' }], isError: true };
      case 'slow': {
        const ms = typeof a.ms === 'number' ? a.ms : 1000;
        const token = request.params._meta?.progressToken;
        const steps = 4;
        for (let i = 1; i <= steps; i++) {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, ms / steps);
            extra.signal.addEventListener('abort', () => {
              clearTimeout(t);
              reject(new Error('cancelled'));
            });
          });
          if (token !== undefined) await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: i, total: steps, message: `step ${i}` } });
        }
        return text('slow done');
      }
      case 'spawn_child': {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        children.push(child);
        return text(String(child.pid));
      }
      case 'add_tool':
        if (!tools.some((t) => t.name === 'late')) tools.push({ name: 'late', description: 'Added later.', inputSchema: { type: 'object', properties: {} } });
        await server.sendToolListChanged();
        return text('added');
      case 'late':
        return text('late tool ran');
      case 'dotted.name':
        return text('dotted ran');
      default:
        return { content: [{ type: 'text', text: `unknown tool ${request.params.name}` }], isError: true };
    }
  });
  process.stderr.write('fixture: ready\n');
  await server.connect(new StdioServerTransport());
}
