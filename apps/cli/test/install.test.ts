import { describe, expect, it } from 'vitest';
import { detectInstall } from '../src/install.js';

describe('install detection (zest update)', () => {
  it('names the upgrade command of the package manager that installed Zest', () => {
    const cases: Array<[boolean, string, string, string]> = [
      [false, '/usr/local/lib/node_modules/@z3st-ai/cli/dist/bin.js', 'npm', 'npm install -g @z3st-ai/cli@latest'],
      [false, 'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@z3st-ai\\cli\\dist\\bin.js', 'npm', 'npm install -g @z3st-ai/cli@latest'],
      [false, '/opt/homebrew/Cellar/zest/0.1.0/libexec/lib/node_modules/@z3st-ai/cli/dist/bin.js', 'homebrew', 'brew upgrade z3st-ai/tap/zest'],
      [false, '/usr/local/Cellar/zest/0.1.0/libexec/lib/node_modules/@z3st-ai/cli/dist/bin.js', 'homebrew', 'brew upgrade z3st-ai/tap/zest'],
      [false, '/home/linuxbrew/.linuxbrew/Cellar/zest/0.1.0/libexec/lib/node_modules/@z3st-ai/cli/dist/bin.js', 'homebrew', 'brew upgrade z3st-ai/tap/zest'],
      [true, 'C:\\Users\\dev\\scoop\\apps\\zest\\0.1.0\\zest.exe', 'scoop', 'scoop update zest'],
      [true, 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\z3st-ai.zest_Microsoft.Winget.Source_8wekyb3d8bbwe\\zest-0.1.0-windows-x64\\zest.exe', 'winget', 'winget upgrade --id z3st-ai.zest'],
      [false, '/home/dev/src/cli/apps/cli/dist/bin.js', 'source', 'git pull, then pnpm install && pnpm build'],
    ];
    for (const [standalone, path, kind, upgrade] of cases) expect(detectInstall({ standalone, path }), path).toEqual({ kind, upgrade });
    // An executable anywhere else was unpacked by hand from a release archive.
    expect(detectInstall({ standalone: true, path: '/opt/zest-0.1.0-linux-x64/zest' })).toMatchObject({ kind: 'standalone', upgrade: expect.stringContaining('github.com/z3st-ai/cli/releases/latest') });
  });
});
