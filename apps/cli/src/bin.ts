#!/usr/bin/env node
// The `zest` executable. Kept free of static imports so the warning filter is
// installed before anything loads node:sqlite.

const original = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  // node:sqlite is still flagged experimental on some Node 22 releases; Zest depends on it deliberately.
  if (warning.name === 'ExperimentalWarning' && /SQLite/i.test(warning.message)) return;
  for (const listener of original) listener.call(process, warning);
});

const { main } = await import('./main.js');
const { nodeIO } = await import('./io.js');
process.exitCode = await main(process.argv.slice(2), nodeIO());
