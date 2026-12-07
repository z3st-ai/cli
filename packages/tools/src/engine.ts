import { z } from 'zod';
import {
  ZestError,
  isAbortError,
  redactor,
  timeoutSignal,
  toZestError,
  truncateMiddle,
  type JsonSchema,
  type ToolResultPart,
  type ToolSpec,
} from '@zest/core';
import type { AuthorizationResult, PermissionManager } from '@zest/permissions';
import type { AnyTool, ModelContent, ToolCallContext, ToolContext } from './types.js';

export type ToolStatus = 'succeeded' | 'failed' | 'denied' | 'invalid' | 'cancelled';

export interface ToolExecution {
  callId: string;
  name: string;
  status: ToolStatus;
  input: unknown;
  /** The full structured result (validated against the tool's output schema). */
  output?: unknown;
  error?: { code: string; message: string; hint?: string };
  permissions: Array<AuthorizationResult & { effect: string; summary: string }>;
  /** What goes back to the model: redacted and size-limited. */
  modelContent: ModelContent;
  truncated: boolean;
  durationMs: number;
}

export interface ToolCallRequest {
  id: string;
  name: string;
  input: unknown;
}

export interface EngineOptions {
  /** Characters of text per result sent to the model. Default 40 000. */
  maxModelChars?: number;
  defaultTimeoutMs?: number;
}

/**
 * Runs tool calls: validates input, asks the permission manager for every
 * check the tool states, enforces the timeout and cancellation, validates the
 * output, and shapes what the model sees. A call whose input is invalid or
 * whose permission is refused never reaches `run`.
 */
export class ToolEngine {
  readonly #tools = new Map<string, AnyTool>();
  readonly #context: ToolContext;
  readonly #permissions: PermissionManager;
  readonly #maxChars: number;
  readonly #defaultTimeout: number;

  constructor(tools: readonly AnyTool[], context: ToolContext, permissions: PermissionManager, options: EngineOptions = {}) {
    for (const tool of tools) {
      if (this.#tools.has(tool.name)) throw new ZestError('internal', `Duplicate tool name: ${tool.name}`);
      this.#tools.set(tool.name, tool);
    }
    this.#context = context;
    this.#permissions = permissions;
    this.#maxChars = options.maxModelChars ?? 40_000;
    this.#defaultTimeout = options.defaultTimeoutMs ?? 60_000;
  }

  /** Adds a tool (an external tool that appeared after the engine was built). */
  register(tool: AnyTool): void {
    if (this.#tools.has(tool.name)) throw new ZestError('internal', `Duplicate tool name: ${tool.name}`);
    this.#tools.set(tool.name, tool);
  }

  /** Removes a tool; calls to it are then answered as unknown. */
  unregister(name: string): boolean {
    return this.#tools.delete(name);
  }

  get names(): string[] {
    return [...this.#tools.keys()];
  }

  has(name: string): boolean {
    return this.#tools.has(name);
  }

  isReadOnly(name: string): boolean {
    return this.#tools.get(name)?.readOnly ?? false;
  }

  /** Tool specs for providers, with JSON Schema generated from each Zod input schema. */
  specs(filter?: (name: string) => boolean): ToolSpec[] {
    return [...this.#tools.values()].filter((t) => !filter || filter(t.name)).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputJsonSchema ?? inputJsonSchema(t.input) }));
  }

  async execute(call: ToolCallRequest, signal: AbortSignal, progress: (message: string) => void = () => {}): Promise<ToolExecution> {
    const started = Date.now();
    const base = { callId: call.id, name: call.name, input: call.input, permissions: [] as ToolExecution['permissions'] };
    const finish = (rest: Omit<ToolExecution, keyof typeof base | 'durationMs' | 'truncated'> & { truncated?: boolean }): ToolExecution => ({
      ...base,
      truncated: false,
      ...rest,
      durationMs: Date.now() - started,
    });
    const failure = (status: ToolStatus, error: ZestError): ToolExecution =>
      finish({
        status,
        error: { code: error.code, message: redactor.redact(error.message), ...(error.hint ? { hint: error.hint } : {}) },
        modelContent: [{ type: 'text', text: redactor.redact(errorText(status, error)) }],
      });

    const tool = this.#tools.get(call.name);
    if (!tool) {
      return failure('invalid', new ZestError('invalid_request', `There is no tool named "${call.name}". Available: ${this.names.join(', ')}.`));
    }
    if (typeof call.input === 'string') {
      return failure('invalid', new ZestError('invalid_request', 'The tool input was not valid JSON (it may have been cut off). Send the call again with complete arguments.'));
    }
    const parsed = tool.input.safeParse(call.input ?? {});
    if (!parsed.success) {
      return failure('invalid', new ZestError('invalid_request', `Invalid input for ${tool.name}: ${z.prettifyError(parsed.error)}`));
    }
    const input = parsed.data;
    const timeoutMs = typeof tool.timeoutMs === 'function' ? tool.timeoutMs(input) : (tool.timeoutMs ?? this.#defaultTimeout);
    const callSignal = timeoutSignal(timeoutMs, signal, `${tool.name}`);
    const ctx: ToolCallContext = { ...this.#context, signal: callSignal, progress };

    try {
      const prepared = await tool.prepare(input, ctx);
      for (const check of prepared.checks) {
        const result = await this.#permissions.authorize({ tool: tool.name, ...check }, signal);
        base.permissions.push({ ...result, effect: check.effect, summary: check.summary });
        if (!result.allowed) {
          return failure('denied', new ZestError('permission_denied', `Permission denied: ${result.reason}`, { hint: 'Do not retry the same operation; ask the user or choose another approach.' }));
        }
      }
      const output = await tool.run(input, prepared.state, ctx);
      const checked = tool.output.safeParse(output);
      if (!checked.success) {
        throw new ZestError('internal', `${tool.name} produced output that does not match its schema: ${z.prettifyError(checked.error)}`);
      }
      const content = tool.toModel ? tool.toModel(checked.data, input) : [{ type: 'text' as const, text: JSON.stringify(checked.data, null, 2) }];
      const { content: limited, truncated } = this.#limit(content);
      return finish({ status: 'succeeded', output: checked.data, modelContent: limited, truncated });
    } catch (error) {
      if (signal.aborted) return failure('cancelled', new ZestError('cancelled', 'Cancelled by the user.'));
      // Our own deadline: the signal's reason is a `timeout` ZestError.
      if (callSignal.aborted) return failure('failed', toZestError(callSignal.reason));
      const err = toZestError(error);
      if (isAbortError(error)) return failure('cancelled', new ZestError('cancelled', 'Cancelled.'));
      if (err.code === 'permission_denied') return failure('denied', err);
      return failure('failed', err);
    }
  }

  #limit(content: ModelContent): { content: ModelContent; truncated: boolean } {
    let truncated = false;
    const out = content.map((part) => {
      if (part.type !== 'text') return part;
      const r = truncateMiddle(redactor.redact(part.text), this.#maxChars);
      truncated ||= r.truncated;
      return { type: 'text' as const, text: r.text };
    });
    return { content: out, truncated };
  }
}

function errorText(status: ToolStatus, error: ZestError): string {
  const prefix = status === 'denied' ? 'Permission denied' : status === 'invalid' ? 'Invalid tool call' : status === 'cancelled' ? 'Cancelled' : 'Tool failed';
  const message = error.message.startsWith(prefix) ? error.message : `${prefix}: ${error.message}`;
  return error.hint ? `${message}\nHint: ${error.hint}` : message;
}

export function inputJsonSchema(schema: z.ZodType): JsonSchema {
  const json = z.toJSONSchema(schema, { io: 'input', target: 'draft-2020-12', unrepresentable: 'any' }) as JsonSchema;
  delete json.$schema;
  return json;
}

export function toToolResultPart(execution: ToolExecution): ToolResultPart {
  return {
    type: 'tool_result',
    callId: execution.callId,
    content: execution.modelContent.length > 0 ? execution.modelContent : [{ type: 'text', text: '(no output)' }],
    ...(execution.status === 'succeeded' ? {} : { isError: true }),
  };
}
