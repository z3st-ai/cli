// Third-party license notices for release builds. esbuild's
// metafile lists every input file; the packages under node_modules among them
// are the third-party code a bundle contains, and each one's license file is
// copied into the notices.
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$|^(licen[cs]e|copying)[-_.]/i;

/** The package directories (under node_modules) that a bundle's inputs come from. */
export function bundledPackageDirs(workingDir, metafile) {
  const dirs = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const file = path.resolve(workingDir, input.replace(/^[a-z-]+:/, ''));
    const parts = file.split(/[\\/]/);
    const at = parts.lastIndexOf('node_modules');
    if (at < 0 || at + 1 >= parts.length) continue;
    const scoped = parts[at + 1].startsWith('@');
    dirs.add(parts.slice(0, at + (scoped ? 3 : 2)).join(path.sep));
  }
  return [...dirs].sort();
}

async function licenseText(dir) {
  const names = (await readdir(dir)).filter((n) => LICENSE_FILE.test(n)).sort();
  const texts = [];
  for (const name of names) texts.push(`--- ${name} ---\n${(await readFile(path.join(dir, name), 'utf8')).trim()}`);
  return texts;
}

/**
 * The notices file for a bundle: one section per bundled package, then the
 * extra sections (for example the Node.js runtime of an executable).
 * @param {{ title: string; packageDirs: string[]; extra?: Array<{ name: string; text: string }> }} options
 */
export async function noticesFile({ title, packageDirs, extra = [] }) {
  const sections = [];
  const seen = new Set();
  for (const dir of packageDirs) {
    const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
    const id = `${pkg.name}@${pkg.version}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const license = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type ?? 'unspecified');
    const texts = await licenseText(dir);
    sections.push(`${id}\nLicense: ${license}${pkg.homepage ? `\nHomepage: ${pkg.homepage}` : ''}\n\n${texts.length ? texts.join('\n\n') : '(The package contains no license file; its package.json states the license above.)'}`);
  }
  for (const e of extra) sections.push(`${e.name}\n\n${e.text.trim()}`);
  const rule = '='.repeat(78);
  return `${title}\n\n${sections.map((s) => `${rule}\n${s}`).join('\n\n')}\n`;
}

/** The LICENSE file of the Node.js distribution that runs this script (official archives keep it next to the binary or one level up). */
export async function nodeLicense() {
  const bin = path.dirname(process.execPath);
  for (const candidate of [path.join(bin, 'LICENSE'), path.join(bin, '..', 'LICENSE'), path.join(bin, '..', 'share', 'doc', 'node', 'LICENSE')]) {
    if (existsSync(candidate)) return readFile(candidate, 'utf8');
  }
  return undefined;
}
