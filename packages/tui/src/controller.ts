import type { RuntimeEvent } from '@zest/agent';

/** What the startup screen shows. */
export interface StartupInfo {
  version: string;
  tagline: string;
  /** Label/value rows: Model, Workspace, Renderer, Mode, Permissions. */
  rows: Array<[label: string, value: string]>;
  /** Problems to show under the rows (a missing credential, no browser). */
  notes: string[];
  placeholder: string;
}

/** What the status line shows; asked for after every event and command. */
export interface StatusSnapshot {
  model: string;
  mode: string;
  permissions: string;
  session?: string;
  tokens?: number;
  costUsd?: number | null;
}

/** Output of a slash command or a request, printed into the transcript. */
export type OutputBlock =
  | { kind: 'text'; text: string }
  | { kind: 'markdown'; text: string }
  /** A quiet progress line (grouped with tool lines). */
  | { kind: 'progress'; text: string }
  | { kind: 'notice'; level: 'info' | 'success' | 'warning' | 'error'; text: string; hint?: string };

export interface SlashCommand {
  name: string;
  description: string;
  /** Shown after the name in help and suggestions, e.g. "[target]". */
  args?: string;
  /** Suggestions for the argument being typed. */
  complete?(argument: string): Promise<string[]> | string[];
}

/** One request (a prompt or a slash command) as the interface sees it. */
export interface Turn {
  /** Runtime events of the request (streaming text, tools, permission requests, pipeline progress). */
  emit(event: RuntimeEvent): void;
  /** Prints a block into the transcript. */
  print(block: OutputBlock): void;
  /** Aborted by Esc or Ctrl+C. */
  signal: AbortSignal;
}

/**
 * Everything the interface needs from the rest of Zest. The CLI implements
 * it (apps/cli/src/interactive.ts); the interface itself holds no business
 * logic.
 */
export interface TuiController {
  startup(): StartupInfo;
  status(): StatusSnapshot;
  /** Slash commands the controller implements (the interface adds /help, /clear and /exit). */
  commands(): SlashCommand[];
  /** A request in plain words. */
  submit(text: string, turn: Turn): Promise<void>;
  /** A slash command, name without the slash. */
  command(name: string, args: string, turn: Turn): Promise<void>;
  /** Workspace paths that start with `prefix` (for @path completion). */
  completePath(prefix: string): Promise<string[]>;
  /** Earlier inputs, oldest first, and where to remember new ones. */
  history: { load(): Promise<string[]>; add(entry: string): Promise<void> };
  /** Called once when the interface closes. */
  close(): Promise<void>;
}
