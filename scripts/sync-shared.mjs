import { copyFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const adapterFiles = ['contracts.mjs', 'read-policy.mjs'];
const coreFiles = ['lifecycle.mjs', ...adapterFiles, 'rules.mjs'];

export const runtimeMirrors = [
  ['shared', coreFiles],
  ['deepseek/lib', coreFiles],
  ['codex/lib', adapterFiles],
  ['antigravity/lib', adapterFiles],
  ['hub/lib', coreFiles],
  ['codex/lib/hub/lib', coreFiles],
  ['antigravity/lib/hub/lib', coreFiles],
];

export const hubMirrors = [
  ['deepseek/lib', ['hub/lib', 'codex/lib/hub/lib', 'antigravity/lib/hub/lib'],
    ['antigravity-client.mjs', 'bridge-server.mjs', 'codex-client.mjs', 'loopback.mjs', 'store.mjs', 'util.mjs']],
  ['hub', ['codex/lib/hub', 'antigravity/lib/hub'], ['server.mjs', 'ensure-hub.mjs']],
];

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mirrors = [...runtimeMirrors.map(([dir, files]) => ['core', [dir], files]), ...hubMirrors];
  for (const [source, directories, files] of mirrors) {
    for (const directory of directories) {
      const target = new URL(`../${directory}/`, import.meta.url);
      await mkdir(target, { recursive: true });
      for (const file of files) {
        await copyFile(new URL(`../${source}/${file}`, import.meta.url), new URL(file, target));
      }
    }
  }
  console.log('Canonical core and standalone hub runtime mirrors synced');
}
