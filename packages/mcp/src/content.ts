import type { ImageMediaType, JsonSchema } from '@zest/core';
import type { ModelContent } from '@zest/tools';

/** Provider tool-name rules, intersected: Anthropic, OpenAI and Gemini all accept `[A-Za-z0-9_-]{1,64}`. */
const MAX_TOOL_NAME = 64;
const MODEL_IMAGE_TYPES = new Set<ImageMediaType>(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** Providers cap base64 images near 5 MB. */
const MAX_IMAGE_BASE64 = 6_500_000;
const MAX_TEXT_BLOCK = 200_000;

/**
 * The name the model sees for an external tool: `mcp__<server>__<tool>`,
 * reduced to characters every provider accepts and made unique among `taken`.
 */
export function mcpToolName(server: string, tool: string, taken: ReadonlySet<string>): string {
  const clean = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, '_');
  let name = `mcp__${clean(server)}__${clean(tool)}`.slice(0, MAX_TOOL_NAME);
  if (!taken.has(name)) return name;
  for (let i = 2; ; i++) {
    const suffix = `_${i}`;
    const candidate = name.slice(0, MAX_TOOL_NAME - suffix.length) + suffix;
    if (!taken.has(candidate)) {
      name = candidate;
      return name;
    }
  }
}

/** An MCP tool's input schema as a provider tool schema: always an object schema, without `$schema`. */
export function toolInputSchema(schema: unknown): JsonSchema {
  const s = schema && typeof schema === 'object' && !Array.isArray(schema) ? { ...(schema as Record<string, unknown>) } : {};
  delete s.$schema;
  s.type = 'object';
  if (!s.properties || typeof s.properties !== 'object') s.properties = {};
  return s;
}

/** One block of an MCP tool result (the 2025-11-25 content types; unknown types are described, not dropped silently). */
export type McpContentBlock = { type: string; [key: string]: unknown };

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function cut(text: string): string {
  return text.length > MAX_TEXT_BLOCK ? `${text.slice(0, MAX_TEXT_BLOCK)}\n… (${text.length - MAX_TEXT_BLOCK} more characters)` : text;
}

/**
 * An MCP tool result as model content. Text stays text, images the model can
 * see become image parts, everything else (audio, binary resources, links)
 * is described in a line. The content is untrusted data from the server.
 */
export function fromMcpContent(content: readonly McpContentBlock[], structured?: unknown): ModelContent {
  const out: ModelContent = [];
  for (const block of content) {
    switch (block.type) {
      case 'text':
        out.push({ type: 'text', text: cut(str(block.text) ?? '') });
        break;
      case 'image': {
        const mediaType = str(block.mimeType) as ImageMediaType | undefined;
        const data = str(block.data) ?? '';
        if (mediaType && MODEL_IMAGE_TYPES.has(mediaType) && data.length <= MAX_IMAGE_BASE64) {
          out.push({ type: 'image', source: { kind: 'base64', mediaType, data }, label: 'image from the MCP tool' });
        } else {
          out.push({ type: 'text', text: `[An image (${block.mimeType ?? 'unknown type'}, ${Math.floor((data.length * 3) / 4)} bytes) that cannot be shown to the model.]` });
        }
        break;
      }
      case 'audio':
        out.push({ type: 'text', text: `[Audio (${block.mimeType ?? 'unknown type'}), not shown.]` });
        break;
      case 'resource_link':
        out.push({ type: 'text', text: `Resource link: ${str(block.name) ?? str(block.uri) ?? ''} <${str(block.uri) ?? ''}>${block.mimeType ? ` (${block.mimeType})` : ''}${block.description ? `: ${block.description}` : ''}` });
        break;
      case 'resource': {
        const r = (block.resource ?? {}) as Record<string, unknown>;
        if (typeof r.text === 'string') out.push({ type: 'text', text: `Resource ${str(r.uri) ?? ''}${r.mimeType ? ` (${r.mimeType})` : ''}:\n${cut(r.text)}` });
        else out.push({ type: 'text', text: `[Binary resource ${str(r.uri) ?? ''}${r.mimeType ? ` (${r.mimeType})` : ''}, not shown.]` });
        break;
      }
      default:
        out.push({ type: 'text', text: `[Content of type "${block.type}", not shown.]` });
    }
  }
  if (out.length === 0 && structured !== undefined) out.push({ type: 'text', text: cut(JSON.stringify(structured, null, 2)) });
  return out;
}

/** The text of a result, for error messages. */
export function contentText(content: ModelContent, max = 4000): string {
  const text = content
    .filter((p): p is Extract<ModelContent[number], { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Model content as MCP content blocks (for `zest mcp serve`). */
export function toMcpContent(content: ModelContent): McpContentBlock[] {
  return content.map((part) =>
    part.type === 'text'
      ? { type: 'text', text: part.text }
      : part.source.kind === 'base64'
        ? { type: 'image', data: part.source.data, mimeType: part.source.mediaType }
        : { type: 'text', text: `Image: ${part.source.url}` },
  );
}
