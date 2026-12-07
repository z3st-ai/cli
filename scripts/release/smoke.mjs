#!/usr/bin/env node
// Checks a release build the way a user would meet it, in a clean environment
// (no provider keys, empty home and Zest home):
//
//   node scripts/release/smoke.mjs <z3st-ai-cli-x.y.z.tgz>   install globally with npm, then check
//   node scripts/release/smoke.mjs --exe <dir>              check a standalone executable directory
//
// Checks: `zest --version`, `zest doctor --json` (a complete report; the
// keyring module loads; when a browser is found, playwright-core loads), a
// real screenshot when a browser is found, no runtime warnings, and that bare
// `zest` without a terminal prints the help. Exits 1 if any check fails.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runTool } from './run.mjs';

const args = process.argv.slice(2);
const exeIndex = args.indexOf('--exe');
const exeDir = exeIndex >= 0 ? path.resolve(args[exeIndex + 1] ?? '') : undefined;
const tarball = exeDir ? undefined : args[0] && path.resolve(args[0]);
if (!tarball && !exeDir) {
  console.error('Usage: node scripts/release/smoke.mjs <tarball.tgz> | --exe <dir>');
  process.exit(2);
}
const win = process.platform === 'win32';
const dir = await mkdtemp(path.join(tmpdir(), 'zest-release-smoke-'));
const prefix = path.join(dir, 'prefix');
const project = path.join(dir, 'project');

// A clean environment: what a fresh machine has, minus anything that could reach a provider.
const env = {};
for (const key of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'PROGRAMFILES', 'npm_config_registry', 'DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']) {
  if (process.env[key] !== undefined) env[key] = process.env[key];
}
Object.assign(env, { HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), ZEST_HOME: path.join(dir, 'zest-home'), NO_COLOR: '1', npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' });

let failed = false;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
  if (!ok) failed = true;
};
const tail = (text, lines = 3) => `${text}`.trim().split('\n').slice(-lines).join(' | ');

try {
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Smoke</title></head><body><h1>Smoke test</h1></body></html>\n');

  let zest;
  let cmd;
  let expected;
  if (tarball) {
    // npm and the installed shim are .cmd files on Windows (runTool handles them).
    const install = runTool('npm', ['install', '--global', '--prefix', prefix, tarball], { env, cmd: true });
    check(install.status === 0, 'npm install --global', install.status === 0 ? '' : tail(install.stderr, 5));
    if (install.status !== 0) throw new Error('install failed');
    zest = win ? path.join(prefix, 'zest') : path.join(prefix, 'bin', 'zest');
    cmd = true;
    expected = JSON.parse(await readFile(path.join(prefix, win ? '' : 'lib', 'node_modules', '@z3st-ai', 'cli', 'package.json'), 'utf8')).version;
  } else {
    zest = path.join(exeDir, win ? 'zest.exe' : 'zest');
    cmd = false;
    check(existsSync(zest), 'executable present', zest);
    expected = /^zest-(\d+\.\d+\.\d+[^-]*)-/.exec(path.basename(exeDir))?.[1];
  }
  const run = (cliArgs) => runTool(zest, cliArgs, { env, cwd: project, cmd });

  const version = run(['--version']);
  check(version.status === 0 && (!expected || version.stdout.trim() === expected), 'zest --version', version.stdout.trim() || version.stderr.trim());

  const doctor = run(['doctor', '--json']);
  let report;
  try {
    report = JSON.parse(doctor.stdout);
  } catch {
    report = undefined;
  }
  // Exit 1 is expected here: a clean machine has no model. The report itself must be complete.
  check([0, 1].includes(doctor.status) && Array.isArray(report?.checks), 'zest doctor --json', report ? `exit ${doctor.status}, ${report.checks.length} checks` : tail(doctor.stderr));
  const byId = new Map((report?.checks ?? []).map((c) => [c.id, c]));
  const keyring = byId.get('credential-store');
  // Without an OS credential service (headless Linux) the store is unavailable; the module itself must load.
  check(keyring !== undefined && !String(keyring.detail).includes('did not load'), 'keyring module loads', keyring ? `${keyring.status}: ${keyring.detail}` : 'no check');
  const browser = byId.get('browser');
  if (browser?.status === 'ok') {
    const renderer = byId.get('playwright');
    check(renderer?.status === 'ok', 'playwright-core loads', renderer ? `${renderer.status}: ${renderer.detail}` : 'no check');
    const shot = run(['screenshot', 'index.html', '--viewport', 'mobile', '--json']);
    let shots = [];
    try {
      shots = JSON.parse(shot.stdout).screenshots ?? [];
    } catch {
      shots = [];
    }
    const file = shots[0]?.absolutePath;
    const bytes = file && existsSync(file) ? (await stat(file)).size : 0;
    check(shot.status === 0 && bytes > 1000, 'zest screenshot renders a page', bytes ? `${shots[0].width}×${shots[0].height}, ${bytes} bytes` : tail(shot.stderr || shot.stdout));
  } else {
    console.log(`skip rendering: no browser (${browser?.detail ?? 'no check'})`);
  }
  check(!`${doctor.stderr}${version.stderr}`.includes('Warning'), 'no runtime warnings on stderr', tail(doctor.stderr, 1));

  const help = run([]);
  check(help.status === 0 && help.stdout.includes('Usage: zest'), 'bare zest without a terminal prints help');
} catch (error) {
  if (error.message !== 'install failed') check(false, 'smoke test', error.message);
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}
process.exit(failed ? 1 : 0);
