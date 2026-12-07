/**
 * Model-neutral conversation types. Providers translate these to and from their
 * wire formats; sessions persist them; the agent builds them. Keeping them in
 * core means none of those packages depends on another.
 */

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ImagePart {
  type: 'image';
  source: { kind: 'base64'; mediaType: ImageMediaType; data: string } | { kind: 'url'; url: string };
  /** Shown in transcripts instead of the bytes. */
  label?: string;
}

/** Visible reasoning summary, for display only. Replay state lives in `Message.providerState`. */
export interface ReasoningPart {
  type: 'reasoning';
  text: string;
}

export interface ToolCallPart {
  type: 'tool_call';
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResultPart {
  type: 'tool_result';
  callId: string;
  content: Array<TextPart | ImagePart>;
  isError?: boolean;
}

export type ContentPart = TextPart | ImagePart | ReasoningPart | ToolCallPart | ToolResultPart;

/**
 * Opaque provider data attached to an assistant message (for example signed
 * thinking blocks). Replayed unchanged to the same provider and model, dropped
 * for any other.
 */
export interface ProviderState {
  provider: string;
  model: string;
  data: unknown;
}

export interface Message {
  role: 'user' | 'assistant';
  content: ContentPart[];
  providerState?: ProviderState;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Design services that host generated images report them (Juice-1). */
  imagesGenerated?: number;
}

export function addUsage(a: Usage, b: Usage): Usage {
  const sum = (x?: number, y?: number): number | undefined => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  const out: Usage = {};
  const keys: Array<keyof Usage> = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'imagesGenerated'];
  for (const key of keys) {
    const v = sum(a[key], b[key]);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/** JSON Schema object handed to providers for a tool's input. */
export type JsonSchema = Record<string, unknown>;

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export function textOf(message: Message): string {
  return message.content
    .filter((p): p is TextPart => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

export function toolCallsOf(message: Message): ToolCallPart[] {
  return message.content.filter((p): p is ToolCallPart => p.type === 'tool_call');
}

export function userText(text: string): Message {
  return { role: 'user', content: [{ type: 'text', text }] };
}
