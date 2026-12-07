import type { SlashCommand } from './controller.js';

export interface Suggestion {
  /** What replaces the range. */
  value: string;
  /** Shown in the list. */
  label: string;
  description?: string;
  /** The range of the input it replaces. */
  from: number;
  to: number;
  /** A command that takes no argument: accepting it may run it at once. */
  runnable?: boolean;
}

export interface CompletionSources {
  commands: readonly SlashCommand[];
  paths(prefix: string): Promise<string[]>;
}

const MAX = 8;

/**
 * Suggestions for the input at the cursor:
 * - `/na…` at the start: slash commands, with their descriptions;
 * - `/name arg…`: the command's own argument suggestions;
 * - `@pa…` anywhere: workspace paths.
 * Prefix matches come first, then substring matches.
 */
export async function suggest(text: string, cursor: number, sources: CompletionSources): Promise<Suggestion[]> {
  const before = text.slice(0, cursor);

  const command = /^\/([\w-]*)$/.exec(before);
  if (command && !text.slice(cursor).includes('\n')) {
    const typed = command[1]!.toLowerCase();
    const ranked = rank(sources.commands, (c) => c.name, typed);
    return ranked.slice(0, MAX).map((c) => ({
      value: `/${c.name}${c.args ? ' ' : ''}`,
      label: `/${c.name}${c.args ? ` ${c.args}` : ''}`,
      description: c.description,
      from: 0,
      to: cursor,
      runnable: !c.args,
    }));
  }

  const argument = /^\/([\w-]+) (?:.* )?([^\s]*)$/.exec(before);
  if (argument && !before.includes('\n')) {
    const spec = sources.commands.find((c) => c.name === argument[1]);
    if (spec?.complete) {
      const typed = argument[2]!;
      const values = await spec.complete(typed);
      const from = cursor - typed.length;
      return rank(values, (v) => v, typed.toLowerCase())
        .filter((v) => v !== typed)
        .slice(0, MAX)
        .map((v) => ({ value: v, label: v, from, to: cursor }));
    }
  }

  const mention = /(^|\s)@([^\s@]*)$/.exec(before);
  if (mention) {
    const typed = mention[2]!;
    const paths = await sources.paths(typed);
    const from = cursor - typed.length - 1;
    return paths.slice(0, MAX).map((p) => ({ value: `@${p}${p.endsWith('/') ? '' : ' '}`, label: `@${p}`, from, to: cursor }));
  }
  return [];
}

function rank<T>(items: readonly T[], key: (item: T) => string, typed: string): T[] {
  const prefix: T[] = [];
  const inner: T[] = [];
  for (const item of items) {
    const k = key(item).toLowerCase();
    if (k.startsWith(typed)) prefix.push(item);
    // One letter matches too much inside words; from two on, "act" finds "compact".
    else if (typed.length >= 2 && k.includes(typed)) inner.push(item);
  }
  return [...prefix, ...inner];
}

/** "/name rest of the line" → name and arguments; undefined when it is not a slash command. */
export function parseCommand(text: string): { name: string; args: string } | undefined {
  const m = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1]!.toLowerCase(), args: (m[2] ?? '').trim() } : undefined;
}
