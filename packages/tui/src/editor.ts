/**
 * The input editor as a value: multiline text and a cursor (an index into
 * the text). Every operation returns a new state; the component only maps
 * keys to operations.
 */
export interface EditorState {
  text: string;
  cursor: number;
}

export const EMPTY: EditorState = { text: '', cursor: 0 };

const clamp = (n: number, max: number): number => Math.max(0, Math.min(n, max));

export function insert(s: EditorState, value: string): EditorState {
  // Pasted text from Windows terminals carries \r\n; a lone \r is a newline too.
  const clean = value.replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
  return { text: s.text.slice(0, s.cursor) + clean + s.text.slice(s.cursor), cursor: s.cursor + clean.length };
}

export function backspace(s: EditorState): EditorState {
  if (s.cursor === 0) return s;
  const step = previousCharLength(s.text, s.cursor);
  return { text: s.text.slice(0, s.cursor - step) + s.text.slice(s.cursor), cursor: s.cursor - step };
}

export function deleteForward(s: EditorState): EditorState {
  if (s.cursor >= s.text.length) return s;
  const step = nextCharLength(s.text, s.cursor);
  return { text: s.text.slice(0, s.cursor) + s.text.slice(s.cursor + step), cursor: s.cursor };
}

export function left(s: EditorState): EditorState {
  return { ...s, cursor: clamp(s.cursor - previousCharLength(s.text, s.cursor), s.text.length) };
}

export function right(s: EditorState): EditorState {
  return { ...s, cursor: clamp(s.cursor + nextCharLength(s.text, s.cursor), s.text.length) };
}

/** Surrogate pairs move and delete as one character. */
function previousCharLength(text: string, i: number): number {
  if (i <= 0) return 0;
  const code = text.charCodeAt(i - 1);
  return code >= 0xdc00 && code <= 0xdfff && i >= 2 ? 2 : 1;
}

function nextCharLength(text: string, i: number): number {
  if (i >= text.length) return 0;
  const code = text.charCodeAt(i);
  return code >= 0xd800 && code <= 0xdbff && i + 1 < text.length ? 2 : 1;
}

export function lineStart(s: EditorState): EditorState {
  return { ...s, cursor: s.text.lastIndexOf('\n', s.cursor - 1) + 1 };
}

export function lineEnd(s: EditorState): EditorState {
  const end = s.text.indexOf('\n', s.cursor);
  return { ...s, cursor: end === -1 ? s.text.length : end };
}

/** Line and column of the cursor. */
export function position(s: EditorState): { line: number; column: number; lines: number } {
  const before = s.text.slice(0, s.cursor);
  const line = before.split('\n').length - 1;
  return { line, column: s.cursor - (before.lastIndexOf('\n') + 1), lines: s.text.split('\n').length };
}

function moveLine(s: EditorState, delta: -1 | 1): EditorState {
  const lines = s.text.split('\n');
  const { line, column } = position(s);
  const target = line + delta;
  if (target < 0 || target >= lines.length) return s;
  let index = 0;
  for (let i = 0; i < target; i++) index += lines[i]!.length + 1;
  return { ...s, cursor: index + Math.min(column, lines[target]!.length) };
}

export const up = (s: EditorState): EditorState => moveLine(s, -1);
export const down = (s: EditorState): EditorState => moveLine(s, 1);

/** Ctrl+W: the word before the cursor (and the spaces after it). */
export function deleteWordBackward(s: EditorState): EditorState {
  let i = s.cursor;
  while (i > 0 && /\s/.test(s.text[i - 1]!)) i--;
  while (i > 0 && !/\s/.test(s.text[i - 1]!)) i--;
  return { text: s.text.slice(0, i) + s.text.slice(s.cursor), cursor: i };
}

/** Ctrl+U: from the start of the line to the cursor. */
export function deleteToLineStart(s: EditorState): EditorState {
  const start = s.text.lastIndexOf('\n', s.cursor - 1) + 1;
  return { text: s.text.slice(0, start) + s.text.slice(s.cursor), cursor: start };
}

/** Ctrl+K: from the cursor to the end of the line. */
export function deleteToLineEnd(s: EditorState): EditorState {
  const end = s.text.indexOf('\n', s.cursor);
  return { text: s.text.slice(0, s.cursor) + s.text.slice(end === -1 ? s.text.length : end), cursor: s.cursor };
}

export function wordLeft(s: EditorState): EditorState {
  let i = s.cursor;
  while (i > 0 && /\s/.test(s.text[i - 1]!)) i--;
  while (i > 0 && !/\s/.test(s.text[i - 1]!)) i--;
  return { ...s, cursor: i };
}

export function wordRight(s: EditorState): EditorState {
  let i = s.cursor;
  while (i < s.text.length && /\s/.test(s.text[i]!)) i++;
  while (i < s.text.length && !/\s/.test(s.text[i]!)) i++;
  return { ...s, cursor: i };
}

export function set(text: string): EditorState {
  return { text, cursor: text.length };
}

/** Replaces text[from, to) and puts the cursor after the replacement. */
export function replaceRange(s: EditorState, from: number, to: number, value: string): EditorState {
  return { text: s.text.slice(0, from) + value + s.text.slice(to), cursor: from + value.length };
}

/**
 * Command history: Up and Down walk it from the newest entry. What was being
 * typed is kept as a draft and comes back after the newest entry.
 */
export class History {
  #entries: string[];
  #index: number;
  #draft = '';
  readonly #max: number;

  constructor(entries: readonly string[] = [], max = 500) {
    this.#max = max;
    this.#entries = entries.slice(-max);
    this.#index = this.#entries.length;
  }

  get entries(): readonly string[] {
    return this.#entries;
  }

  add(entry: string): void {
    const value = entry.trimEnd();
    if (!value) return;
    if (this.#entries[this.#entries.length - 1] !== value) this.#entries.push(value);
    if (this.#entries.length > this.#max) this.#entries.shift();
    this.#index = this.#entries.length;
    this.#draft = '';
  }

  /** The previous entry, or undefined at the oldest. */
  previous(current: string): string | undefined {
    if (this.#index === 0) return undefined;
    if (this.#index === this.#entries.length) this.#draft = current;
    this.#index--;
    return this.#entries[this.#index];
  }

  /** The next entry, the draft after the newest, or undefined when already there. */
  next(): string | undefined {
    if (this.#index >= this.#entries.length) return undefined;
    this.#index++;
    return this.#index === this.#entries.length ? this.#draft : this.#entries[this.#index];
  }

  reset(): void {
    this.#index = this.#entries.length;
    this.#draft = '';
  }
}
