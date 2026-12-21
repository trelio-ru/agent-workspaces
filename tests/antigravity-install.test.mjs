import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { installAntigravity } from '../scripts/install-antigravity.mjs';

test('native Antigravity install materializes both servers without discovering foreign hooks', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trelio-antigravity-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const destination = path.join(root, 'plugin with spaces');
  const result = await installAntigravity({ destination });
  const config = JSON.parse(await fs.readFile(path.join(result.directory, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(config.mcpServers.fippo, { serverUrl: 'https://fippo.to/mcp', oauth: { clientId: 'fippo_antigravity_agent_workspaces_v1' } });
  const local = config.mcpServers['fippo-remote-skills'];
  assert.equal(local.command, await fs.realpath(process.execPath));
  assert.deepEqual(local.args, [path.join(result.directory, 'scripts/fippo-host-runtime-loader.mjs'), 'mcp']);
  assert.equal(local.cwd, result.directory);
  for (const excluded of ['hooks', 'hooks.json', '.codex-plugin', '.claude-plugin', '.cursor-plugin', 'skills/trelio-project-onboarding', 'skills/fippo-project-onboarding']) {
    await assert.rejects(fs.stat(path.join(result.directory, excluded)), { code: 'ENOENT' });
  }
  assert.equal(await fs.readFile(path.join(result.directory, 'scripts/trelio-host-runtime-loader.mjs'), 'utf8'),
    await fs.readFile(new URL('../plugins/trelio-agent-workspaces/scripts/trelio-host-runtime-loader.mjs', import.meta.url), 'utf8'));
  await installAntigravity({ destination });
  await fs.appendFile(path.join(destination, 'mcp_config.json'), 'human edit');
  await assert.rejects(installAntigravity({ destination }), /изменена/);
  assert.match(await fs.readFile(path.join(destination, 'mcp_config.json'), 'utf8'), /human edit$/);
});

test('upgrading a managed Antigravity setup keeps its legacy OAuth resource', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trelio-antigravity-upgrade-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const destination = path.join(root, 'plugin');
  await installAntigravity({ destination, fippo: false });

  // Recreate the previous managed install, including the inventory hash.
  // An ordinary human edit without that hash remains protected by the test above.
  const configPath = path.join(destination, 'mcp_config.json');
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  config.mcpServers.trelio.serverUrl = 'https://trelio.ru/mcp';
  const previousBytes = Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
  await fs.writeFile(configPath, previousBytes);
  const markerPath = path.join(destination, '.trelio-antigravity-install.json');
  const marker = JSON.parse(await fs.readFile(markerPath, 'utf8'));
  marker.files.find(entry => entry.path === 'mcp_config.json').sha256 = createHash('sha256').update(previousBytes).digest('hex');
  await fs.writeFile(markerPath, JSON.stringify(marker));

  await installAntigravity({ destination });
  const upgraded = JSON.parse(await fs.readFile(configPath, 'utf8'));
  assert.equal(upgraded.mcpServers.trelio.serverUrl, 'https://trelio.ru/mcp');
});

test('unmanaged directories and symlink destinations are preserved', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trelio-antigravity-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const destination = path.join(root, 'existing');
  await fs.mkdir(destination);
  await fs.writeFile(path.join(destination, 'personal.txt'), 'keep');
  await assert.rejects(installAntigravity({ destination }), /не управляется/);
  assert.equal(await fs.readFile(path.join(destination, 'personal.txt'), 'utf8'), 'keep');
  // Directory symlinks on Windows require Developer Mode/admin; do not change
  // OS policy to create the fixture. Native junctions exercise the same guard.
  await fs.symlink(destination, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(installAntigravity({ destination: path.join(root, 'link') }), /Небезопасный/);
});

test('concurrent installers cannot replace or roll back another install', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trelio-antigravity-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const destination = path.join(root, 'plugin');
  const results = await Promise.allSettled([installAntigravity({ destination }), installAntigravity({ destination })]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.match(results.find((result) => result.status === 'rejected').reason.message, /lock/);
  // The winning install stays complete and can be upgraded after lock cleanup.
  await installAntigravity({ destination });
  assert.deepEqual(await fs.readdir(root), ['plugin']);
});

test('Fippo marketplace registers the right servers before the first MCP response', async t => {
  const { prepareFippoMarketplace } = await import('../scripts/prepare-fippo.mjs');
  const { marketplace, plugin } = await prepareFippoMarketplace(os.tmpdir());
  t.after(() => fs.rm(marketplace, { recursive: true, force: true }));
  const read = async name => JSON.parse(await fs.readFile(path.join(plugin, name), 'utf8'));
  for (const relative of ['.agents/plugins', '.claude-plugin', '.cursor-plugin']) {
    const catalog = await read('../../' + relative + '/marketplace.json');
    assert.equal(catalog.name, 'fippo-plugins');
    assert.deepEqual(catalog.plugins.map(item => item.name), ['fippo-agent-workspaces']);
  }
  const codex = await read('.codex-plugin/plugin.json');
  assert.deepEqual(Object.keys(codex.mcpServers), ['fippo-runtime']);
  assert.deepEqual(codex.mcpServers['fippo-runtime'].omit_tools_from, []);
  assert.deepEqual(codex.mcpServers['fippo-runtime'].args.slice(-2), ['--codex', 'fippo']);
  const hooks = await read('hooks/hooks.json');
  const matcher = new RegExp(hooks.hooks.PreToolUse[0].matcher);
  assert.ok(matcher.test('mcp__plugin_fippo-agent-workspaces_fippo__get_task'));
  assert.ok(matcher.test('mcp__fippo_remote_skills__continue_fippo_local_action'));
  assert.ok(!matcher.test('mcp__plugin_trelio-agent-workspaces_fippo__get_task'));
  for (const name of ['.mcp.json', '.cursor-plugin/mcp.json']) {
    const { mcpServers } = await read(name);
    assert.deepEqual(Object.keys(mcpServers), ['fippo', 'fippo-remote-skills']);
    assert.equal(mcpServers.fippo.url, 'https://fippo.to/mcp');
    assert.match(mcpServers.fippo.oauth?.clientId ?? mcpServers.fippo.auth.CLIENT_ID, /^fippo_/u);
  }
  for (const file of await fs.readdir(plugin, { recursive: true })) {
    if (/\.(?:md|mdc|yaml|json)$/u.test(file)) {
      assert.doesNotMatch(await fs.readFile(path.join(plugin, file), 'utf8'), /trelio|трелио|github\.com\/fippo-ru/iu, file);
    }
  }
  await fs.access(path.join(plugin, 'scripts/fippo-host-runtime-loader.mjs'));
  await fs.access(path.join(plugin, 'scripts/launch-fippo-node'));
});
