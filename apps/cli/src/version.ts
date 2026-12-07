import { readFileSync } from 'node:fs';

/** Set by the release build (scripts/release/bundle.mjs); absent when running from src/ or dist/. */
declare const __ZEST_MANIFEST__: { name: string; version: string } | undefined;

/** The package's own name and version: injected by the release build, else read from package.json (one level above src/ and dist/). */
function readManifest(): { name: string; version: string } {
  if (typeof __ZEST_MANIFEST__ !== 'undefined') return __ZEST_MANIFEST__;
  const raw = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name?: unknown; version?: unknown };
  return { name: typeof raw.name === 'string' ? raw.name : '@z3st-ai/cli', version: typeof raw.version === 'string' ? raw.version : '0.0.0' };
}

export const PACKAGE = readManifest();
export const VERSION = PACKAGE.version;
export const REPOSITORY_URL = 'https://github.com/z3st-ai/cli';
/** Sent to providers. Identifies the client only, never the user. */
export const USER_AGENT = `zest/${VERSION} (+${REPOSITORY_URL})`;
/** How Zest introduces itself to MCP servers, and as an MCP server. */
export const CLIENT_INFO = { name: 'zest', version: VERSION };
