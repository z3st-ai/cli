import { ZestError } from '../errors.js';
import type { PlatformContext } from './env.js';
import { spawnProcess } from './process.js';
import { which } from './which.js';

export type ClipboardMethod = 'pbcopy' | 'powershell' | 'wl-copy' | 'xclip' | 'xsel' | 'osc52';

/**
 * Copies text to the system clipboard. Native tools first; when none is
 * available and stdout is a terminal, the OSC 52 escape sequence (supported by
 * Windows Terminal, iTerm2, kitty, WezTerm, tmux, and over SSH).
 */
export async function copyToClipboard(
  text: string,
  ctx: PlatformContext,
  options: { writeTerminal?: (s: string) => void } = {},
): Promise<ClipboardMethod> {
  const attempts: Array<[ClipboardMethod, string, string[]]> = [];
  if (ctx.platform === 'darwin') attempts.push(['pbcopy', 'pbcopy', []]);
  if (ctx.platform === 'win32') {
    attempts.push([
      'powershell',
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())'],
    ]);
  }
  if (ctx.platform === 'linux' || ctx.platform === 'other') {
    if (ctx.env.WAYLAND_DISPLAY) attempts.push(['wl-copy', 'wl-copy', []]);
    attempts.push(['xclip', 'xclip', ['-selection', 'clipboard']], ['xsel', 'xsel', ['--clipboard', '--input']]);
  }
  for (const [method, file, args] of attempts) {
    const resolved = method === 'powershell' ? file : which(file, ctx);
    if (!resolved) continue;
    try {
      const result = await spawnProcess(resolved, args, { stdin: text, timeoutMs: 5000 });
      if (result.exitCode === 0) return method;
    } catch {
      // Try the next method.
    }
  }
  if (options.writeTerminal) {
    options.writeTerminal(`\u001b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\u0007`);
    return 'osc52';
  }
  throw new ZestError('unsupported', 'No clipboard is available.', {
    hint: ctx.platform === 'linux' ? 'Install wl-clipboard (Wayland) or xclip (X11).' : undefined,
  });
}

const OPENABLE = /^(https?:|file:)/i;

/**
 * Opens a URL in the default browser. Only http, https and file URLs are
 * accepted, and no shell is involved, so a URL cannot inject a command.
 */
export async function openUrl(url: string, ctx: PlatformContext): Promise<void> {
  if (!OPENABLE.test(url)) throw new ZestError('invalid_request', `Refusing to open a non-http(s)/file URL: ${url}`);
  let file: string;
  let args: string[];
  if (ctx.platform === 'darwin') {
    file = 'open';
    args = [url];
  } else if (ctx.platform === 'win32') {
    file = 'rundll32.exe';
    args = ['url.dll,FileProtocolHandler', url];
  } else {
    const opener = which('xdg-open', ctx) ?? which('gio', ctx);
    if (!opener) throw new ZestError('unsupported', 'No URL opener found.', { hint: 'Install xdg-utils, or open the URL yourself.' });
    file = opener;
    args = opener.endsWith('gio') ? ['open', url] : [url];
  }
  const result = await spawnProcess(file, args, { timeoutMs: 10_000 });
  if (result.exitCode !== 0 && !result.timedOut) {
    throw new ZestError('tool_failed', `Could not open ${url} (exit code ${result.exitCode}).`);
  }
}
