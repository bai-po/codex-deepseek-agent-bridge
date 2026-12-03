import { lstat, readFile, readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { dshConsoleBundle, hubMirrors, runtimeMirrors } from './sync-shared.mjs';

const repository = fileURLToPath(new URL('../', import.meta.url));
const manifests = {
  'codex/.codex-plugin/plugin.json': 'deepseek-bridge',
  'codex/plugin.json': 'deepseek-bridge',
  'deepseek/package.json': 'dsh-agent-bridge',
  'antigravity/plugin.json': 'agent-bridge',
  '.agents/plugins/marketplace.json': 'agent-bridge',
};

export async function verify(root = repository) {
  const checked = [];
  const files = new Set();
  async function fileBytes(file) {
    const absolute = path.join(root, file);
    const data = await readFile(absolute);
    if (!(await lstat(absolute)).isFile()) throw new Error(`${file}: expected a regular file`);
    files.add(file);
    return data;
  }
  const json = async file => JSON.parse(await fileBytes(file));
  function check(condition, label) {
    if (!condition) throw new Error(label);
    checked.push(label);
  }

  const pkg = await json('package.json');
  check(pkg.version === '2.0.2', 'package.json: release version 2.0.2');
  check(pkg.scripts?.hub === 'node hub/server.mjs', 'package.json: standalone hub entry');
  const metadata = {};
  for (const [file, name] of Object.entries(manifests)) {
    const manifest = await json(file);
    check(manifest.name === name && manifest.version === pkg.version, `${file}: plugin name and version`);
    metadata[file] = manifest;
  }
  const entries = metadata['.agents/plugins/marketplace.json'].plugins;
  const routes = entries?.filter(entry => entry.name === 'deepseek-bridge') ?? [];
  check(routes.length === 1 && routes[0].source?.source === 'local' && routes[0].source.path === './codex',
    '.agents/plugins/marketplace.json: local Codex route');

  for (const [file, config] of [['codex/.codex-plugin/plugin.json', './.mcp.json'], ['codex/plugin.json', './mcp.json']]) {
    const manifest = metadata[file];
    check(manifest.mcpServers === config && manifest.skills === './skills/', `${file}: MCP and skills paths`);
    check(manifest.interface?.logo === './assets/icon-256.png' && manifest.interface?.composerIcon === './assets/icon-128.png', `${file}: icon paths`);
  }
  for (const [file, name] of [['codex/.mcp.json', 'agent_bridge'], ['codex/mcp.json', 'agent_bridge'], ['antigravity/mcp_config.json', 'agent-bridge']]) {
    const config = (await json(file)).mcpServers?.[name];
    check(config?.command === 'node' && Array.isArray(config.args) && config.args.length === 1 && config.args[0] === './server.mjs',
      `${file}: expected node ./server.mjs`);
    check(config.env?.AGENT_BRIDGE_AUTOSTART === '1', `${file}: standalone hub auto-start`);
    if (name === 'agent_bridge') check(config.cwd === '.' && config.enabled !== false, `${file}: enabled in plugin directory`);
  }
  const inboxGuard = (await json('antigravity/hooks.json'))?.['agent-bridge-inbox-guard'];
  for (const event of ['PreInvocation', 'Stop']) {
    const handlers = inboxGuard?.[event];
    check(inboxGuard?.enabled !== false && Array.isArray(handlers) && handlers.length === 1 &&
      handlers[0]?.type === 'command' && handlers[0]?.command === 'node ./hooks/inbox-guard.mjs' && handlers[0]?.timeout === 5,
    `antigravity/hooks.json: ${event} flat command with five-second timeout`);
  }

  const dsh = metadata['deepseek/package.json'];
  check(dsh.main === 'index.js' && dsh.exports?.['.'] === './index.js' && dsh.dsh?.bundle?.patch === './cordis.patch.yml',
    'deepseek/package.json: entry and Cordis patch');
  check(dsh.dsh?.client?.platform === 'web' && dsh.exports?.['./client'] === './ui/dsh-console-client.js',
    'deepseek/package.json: native sidebar client export');
  check(dsh.exports?.['./icon'] === './assets/icon-256.png' && (await fileBytes('deepseek/assets/icon-256.png')).length <= 256 * 1024,
    'DSH icon path and size <= 256 KiB');
  check(dsh.exports?.['./locale/*.json'] === './locale/*.json' && dsh.exports?.['./package.json'] === './package.json',
    'deepseek/package.json: locale and package exports');
  for (const entry of ['index.js', 'console-launcher.mjs', 'lib', 'ui', 'skills', 'locale', 'assets', 'MANUAL.md', 'README.md', 'cordis.patch.yml']) {
    check(dsh.files?.includes(entry), `deepseek/package.json: package includes ${entry}`);
  }
  const patch = (await fileBytes('deepseek/cordis.patch.yml')).toString();
  check(/^\s*name:\s*dsh-agent-bridge\s*$/m.test(patch), 'deepseek/cordis.patch.yml: plugin binding');
  const rules = (await fileBytes('core/rules.mjs')).toString();
  check(rules.match(/export const BRIDGE_RULES_VERSION = ['"]([^'"]+)['"]/)?.[1] === pkg.version, 'core/rules.mjs: Hub version');

  const required = [
    '.gitignore', 'AGENTS.md', 'GEMINI.md', 'README.md', 'CHANGELOG.md', 'LICENSE',
    ...['agent-bridge-project', 'agent-bridge-protocol', 'agent-bridge-routing', 'test-artifact-storage'].map(name => `.agents/skills/${name}/SKILL.md`),
    ...['ARTWORK', 'INSTALL', 'PUSH-RECOVERY', 'TESTING', 'USAGE'].map(name => `docs/${name}.md`),
    'scripts/install.ps1', 'scripts/package.ps1', 'scripts/sync-shared.mjs', 'scripts/verify-install.mjs', 'scripts/dsh-console-client.js',
    ...['build.mjs', 'console-runtime.mjs', 'package.json', 'package-lock.json'].map(name => `scripts/mcp-app/${name}`),
    'codex/server.mjs', 'codex/MANUAL.md', 'codex/skills/deepseek-bridge/SKILL.md', 'codex/scripts/launch_deepseek_bridge_mcp.cmd',
    'codex/assets/icon-128.png', 'codex/assets/icon-256.png', 'deepseek/index.js', 'deepseek/MANUAL.md', 'deepseek/README.md',
    'deepseek/lib/tools.mjs', 'deepseek/lib/lifecycle-tools.mjs', 'deepseek/console-launcher.mjs', 'deepseek/ui/dsh-console-client.js', 'deepseek/icon.svg', 'deepseek/assets/icon-128.png',
    'deepseek/skills/agent-bridge/SKILL.md',
    'deepseek/locale/en.json', 'deepseek/locale/zh.json', 'antigravity/server.mjs', 'antigravity/MANUAL.md',
    'antigravity/rules/AGENTS.md', 'antigravity/skills/agent-bridge/SKILL.md', 'antigravity/watch-inbox.mjs', 'antigravity/ui/console-runtime.js',
    'antigravity/hooks.json', 'antigravity/hooks/inbox-guard.mjs',
  ];
  const tests = await readdir(path.join(root, 'tests'), { withFileTypes: true });
  const testFiles = tests.filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'));
  check(testFiles.length > 0, 'tests: release regression suite');
  required.push('tests/release-fixture.mjs', ...testFiles.map(entry => `tests/${entry.name}`));
  for (const file of required) {
    await fileBytes(file);
    checked.push(file);
  }
  check((await fileBytes('deepseek/ui/dsh-console-client.js')).toString() === await dshConsoleBundle(pathToFileURL(path.resolve(root) + path.sep)),
    'deepseek/ui/dsh-console-client.js: generated from canonical console');

  const mirrors = [
    ...runtimeMirrors.map(([directory, names]) => ['core', [directory], names]),
    ...hubMirrors,
  ];
  for (const [source, directories, names] of mirrors) {
    for (const name of names) {
      const canonical = `${source}/${name}`;
      const expected = await fileBytes(canonical);
      for (const directory of directories) {
        const bundled = `${directory}/${name}`;
        if (!expected.equals(await fileBytes(bundled))) {
          throw new Error(`${canonical} and ${bundled}: ${source === 'core' ? 'runtime' : 'hub runtime'} byte mismatch`);
        }
        checked.push(`${canonical} == ${bundled}`);
      }
    }
  }
  return { version: pkg.version, checked, files: [...files].sort(), scope: '静态文件、清单和同步副本校验' };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verify(process.argv[2]).then(({ version, checked, files, scope }) => {
    const result = process.argv[3] === '--files' ? files : { version, checked, scope };
    console.log(JSON.stringify(result, null, 2));
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
