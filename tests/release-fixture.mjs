import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));

export async function copyReleaseFixture(destination) {
  await mkdir(destination, { recursive: true });
  for (const entry of [
    '.agents', '.gitignore', 'AGENTS.md', 'GEMINI.md', 'README.md', 'CHANGELOG.md', 'LICENSE',
    'package.json', 'scripts', 'tests', 'core', 'shared', 'hub', 'docs', 'codex', 'deepseek', 'antigravity',
  ]) {
    await cp(path.join(repository, entry), path.join(destination, entry), { recursive: true });
  }
}
