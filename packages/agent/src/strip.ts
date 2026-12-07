/**
 * Tool outputs as stored in the session: base64 image data (screenshots,
 * images read from disk, diff images) is replaced by its size. The images the
 * model saw stay in the conversation messages; this keeps the tool-call log
 * small and searchable.
 */
export function stripImageData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripImageData);
  if (value === null || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  const isImage = typeof obj.mediaType === 'string' && obj.mediaType.startsWith('image/');
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (isImage && (k === 'data' || k === 'content') && typeof v === 'string' && v.length > 256) {
      out[k] = `[${Math.floor((v.length * 3) / 4)} bytes of image data not stored]`;
    } else {
      out[k] = stripImageData(v);
    }
  }
  return out;
}
