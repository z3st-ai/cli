import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script without type declarations.
import { bundledPackageDirs, noticesFile } from '../../scripts/release/licenses.mjs';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const version = (JSON.parse(await readFile(path.join(root, 'apps/cli/package.json'), 'utf8')) as { version: string }).version;
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('release manifests', () => {
  it('writes SHA256SUMS, the Homebrew formula, the Scoop manifest and the WinGet manifests from the artifacts', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'zest-manifests-'));
    const dist = path.join(dir, 'dist');
    await mkdir(dist);
    const artifacts: Record<string, string> = {
      [`z3st-ai-cli-${version}.tgz`]: 'npm tarball',
      [`zest-${version}-windows-x64.zip`]: 'windows x64',
      [`zest-${version}-windows-arm64.zip`]: 'windows arm64',
      [`zest-${version}-linux-x64.tar.gz`]: 'linux x64',
    };
    for (const [f, body] of Object.entries(artifacts)) await writeFile(path.join(dist, f), body);
    await promisify(execFile)(process.execPath, [path.join(root, 'scripts/release/manifests.mjs'), '--dist', dist, '--out', path.join(dir, 'out')], { cwd: root });

    const sums = await readFile(path.join(dist, 'SHA256SUMS'), 'utf8');
    for (const [f, body] of Object.entries(artifacts)) expect(sums).toContain(`${sha(body)}  ${f}\n`);

    const formula = await readFile(path.join(dir, 'out/homebrew/zest.rb'), 'utf8');
    expect(formula).toContain(`url "https://registry.npmjs.org/@z3st-ai/cli/-/cli-${version}.tgz"`);
    expect(formula).toContain(`sha256 "${sha('npm tarball')}"`);
    expect(formula).toContain('license "Apache-2.0"');
    expect(formula).toContain('system "npm", "install", *std_npm_args');

    const scoop = JSON.parse(await readFile(path.join(dir, 'out/scoop/zest.json'), 'utf8')) as Record<string, any>;
    expect(scoop).toMatchObject({ version, license: 'Apache-2.0', bin: 'zest.exe', checkver: 'github' });
    expect(scoop.architecture['64bit']).toEqual({
      url: `https://github.com/z3st-ai/cli/releases/download/v${version}/zest-${version}-windows-x64.zip`,
      hash: sha('windows x64'),
      extract_dir: `zest-${version}-windows-x64`,
    });
    expect(scoop.architecture.arm64.hash).toBe(sha('windows arm64'));
    expect(scoop.autoupdate.architecture['64bit'].url).toBe('https://github.com/z3st-ai/cli/releases/download/v$version/zest-$version-windows-x64.zip');

    const wingetDir = path.join(dir, 'out/winget/manifests/z/z3st-ai/zest', version);
    const installer = await readFile(path.join(wingetDir, 'z3st-ai.zest.installer.yaml'), 'utf8');
    expect(installer).toContain('InstallerType: zip\nNestedInstallerType: portable\n');
    expect(installer).toContain(`InstallerSha256: ${sha('windows x64').toUpperCase()}`);
    expect(installer).toContain(`RelativeFilePath: zest-${version}-windows-arm64\\zest.exe`);
    expect(installer).toContain('ManifestType: installer\nManifestVersion: 1.12.0');
    expect(await readFile(path.join(wingetDir, 'z3st-ai.zest.yaml'), 'utf8')).toContain('ManifestType: version');
    expect(await readFile(path.join(wingetDir, 'z3st-ai.zest.locale.en-US.yaml'), 'utf8')).toContain('License: Apache-2.0');
  });
});

describe('third-party notices', () => {
  it('finds the packages a bundle contains, scoped and nested, and writes each license', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'zest-notices-'));
    const pkg = async (rel: string, manifest: object, files: Record<string, string>): Promise<void> => {
      await mkdir(path.join(dir!, rel), { recursive: true });
      await writeFile(path.join(dir!, rel, 'package.json'), JSON.stringify(manifest));
      for (const [f, t] of Object.entries(files)) await writeFile(path.join(dir!, rel, f), t);
    };
    await pkg('node_modules/.pnpm/a@1.0.0/node_modules/a', { name: 'a', version: '1.0.0', license: 'MIT' }, { LICENSE: 'MIT text for a' });
    await pkg('node_modules/.pnpm/@s+b@2.0.0/node_modules/@s/b', { name: '@s/b', version: '2.0.0', license: 'Apache-2.0' }, { 'LICENSE.md': 'Apache text', NOTICE: 'b notice' });
    await pkg('node_modules/c', { name: 'c', version: '3.0.0', license: 'ISC' }, {});
    const metafile = {
      inputs: {
        'packages/core/dist/index.js': {},
        'node_modules/.pnpm/a@1.0.0/node_modules/a/lib/x.js': {},
        'node_modules/.pnpm/a@1.0.0/node_modules/a/lib/y.js': {},
        'node_modules/.pnpm/@s+b@2.0.0/node_modules/@s/b/dist/index.js': {},
        'node_modules/c/index.js': {},
        'zest-sidecar:playwright-core': {},
      },
    };
    const dirs = bundledPackageDirs(dir, metafile) as string[];
    expect(dirs.map((d) => path.relative(dir!, d).split(path.sep).join('/'))).toEqual([
      'node_modules/.pnpm/@s+b@2.0.0/node_modules/@s/b',
      'node_modules/.pnpm/a@1.0.0/node_modules/a',
      'node_modules/c',
    ]);
    const text = (await noticesFile({ title: 'T', packageDirs: dirs, extra: [{ name: 'Node.js', text: 'node license' }] })) as string;
    expect(text).toContain('a@1.0.0\nLicense: MIT');
    expect(text).toContain('MIT text for a');
    expect(text).toContain('--- LICENSE.md ---\nApache text');
    expect(text).toContain('--- NOTICE ---\nb notice');
    expect(text).toContain('c@3.0.0\nLicense: ISC');
    expect(text).toContain('contains no license file');
    expect(text).toContain('Node.js\n\nnode license');
  });
});
