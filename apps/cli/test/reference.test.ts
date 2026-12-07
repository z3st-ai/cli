import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nodeIO } from '../src/io.js';
import { createProgram } from '../src/main.js';
import { commandReference } from '../src/reference.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('command reference', () => {
  it('docs/reference/commands.md matches the CLI (regenerate with pnpm build && pnpm docs:commands)', async () => {
    const generated = commandReference(createProgram(nodeIO(), {}));
    const file = await readFile(path.join(root, 'docs', 'reference', 'commands.md'), 'utf8');
    expect(file.replace(/\r\n/g, '\n')).toBe(generated);
  });

  it('lists every command, subcommand and option', () => {
    const program = createProgram(nodeIO(), {});
    const text = commandReference(program);
    const walk = (command: typeof program, prefix: string): void => {
      for (const sub of command.commands) {
        if (sub.name() === 'help') continue;
        const name = `${prefix} ${sub.name()}`.trim();
        expect(text).toContain(`zest ${name}\n`);
        for (const option of sub.options) expect(text).toContain(option.flags.replace(/\|/g, '\\|'));
        walk(sub, name);
      }
    };
    walk(program, '');
    expect(text).toContain('--max-generations <n>');
    expect(text).toContain('130  cancelled');
  });
});
