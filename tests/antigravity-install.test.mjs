import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { installAntigravity } from '../scripts/install-antigravity.mjs';

const execute = promisify(execFile);
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));

// The App computes plugin discovery from HOME, not the workspace. Isolate
// each installation in its own subprocess, including the default destination.
async function desktopFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "fippo A&B '$(pwd) "));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = await fs.realpath(root);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const installer = new URL('../scripts/install-antigravity.mjs', import.meta.url).href;
  const run = async options => {
    const code = [
      'import { homedir } from "node:os";',
      'if (homedir() !== process.env.HOME) throw new Error("Expected fixture home");',
      'const {installAntigravity} = await import(' + JSON.stringify(installer) + ');',
      'console.log(JSON.stringify(await installAntigravity(JSON.parse(process.argv[2]))));',
    ].join('\n');
    return JSON.parse((await execute(process.execPath, ['--input-type=module', '-e', code, process.execPath, JSON.stringify(options)], { env })).stdout);
  };
  const cli = (...args) => execute(process.execPath, [fileURLToPath(installer), ...args], { env });
  return { home, env, run, cli };
}

for (const brand of ['fippo', 'trelio']) {
  test('global App registers native watch for ' + brand + ' using its existing signed loader only', async t => {
    const { home, run, cli, env } = await desktopFixture(t);
    const plugin = path.join(home, '.gemini', 'config', 'plugins', brand + '-agent-workspaces');
    const globalHooks = path.join(home, '.gemini', 'config', 'hooks.json');
    await fs.mkdir(path.dirname(plugin), { recursive: true });
    await fs.writeFile(globalHooks, '{"personal":{}}');
    const result = await run(brand === 'fippo' ? {} : { destination: plugin, fippo: false });
    assert.equal(result.directory, plugin);
    // An ordinary installation remains compatible with the released
    // runtime, including clients with a shared legacy device binding.
    const legacy = await json(path.join(plugin, 'mcp_config.json'));
    assert.equal(legacy.mcpServers[brand + '-remote-skills'].env, undefined);
    await assert.rejects(fs.stat(path.join(plugin, 'hooks.json')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(plugin, 'sidecars')), { code: 'ENOENT' });
    const enabled = await cli('--subscriptions');
    assert.match(enabled.stdout, /новую привязку устройства/u);
    const updated = await cli(); // default reinstall preserves the namespace and profile
    assert.doesNotMatch(updated.stdout, /новую привязку устройства/u);
    const { mcpServers } = await json(path.join(plugin, 'mcp_config.json'));
    const local = mcpServers[brand + '-remote-skills'];
    const node = await fs.realpath(process.execPath);
    const loader = path.join(plugin, 'scripts', brand + '-host-runtime-loader.mjs');
    assert.deepEqual(local, { command: node, args: [loader, 'mcp'], cwd: plugin,
      env: { TRELIO_WORKSPACE_CLIENT_PROFILE: 'antigravity' } });
    assert.deepEqual(Object.keys(mcpServers[brand]).sort(), ['oauth', 'serverUrl']);
    const sidecarFile = path.join(plugin, 'sidecars', 'fippo-watch', 'sidecar.json');
    const sidecar = await json(sidecarFile);
    assert.deepEqual(sidecar, { command: node, args: [loader, 'bridge', 'antigravity-subscription-host'],
      display_name: 'Fippo', description: sidecar.description, env: local.env });
    const hooks = await json(path.join(plugin, 'hooks.json'));
    const group = hooks['fippo-watch'].PreToolUse[0];
    const command = group.hooks[0].command;
    assert.deepEqual(hooks, { 'fippo-watch': { PreToolUse: [{
      matcher: group.matcher, hooks: [{ type: 'command', command, timeout: 120 }],
    }] } });
    const matches = new RegExp(group.matcher);
    for (const name of ['call_mcp_tool', 'mcp_fippo-remote-skills_watch_task_events',
      'mcp_trelio_remote_skills_continue_trelio_workspace_action']) assert.match(name, matches);
    for (const name of ['run_command', 'other_call_mcp_tool', 'mcp_trelio_get_task',
      'mcp_other_remote_skills_watch_task_events']) assert.doesNotMatch(name, matches);
    assert.deepEqual(await json(globalHooks), { personal: {} });
    await assert.rejects(fs.stat(path.join(plugin, 'hooks')), { code: 'ENOENT' });
    await fs.appendFile(sidecarFile, '\n');
    await assert.rejects(run({}), /Установка изменена/u);

    // Execute the actual command under the platform shell against a fixture
    // loader in this temporary install. No signed package or account is used.
    await fs.writeFile(loader, 'console.log(JSON.stringify(process.argv.slice(1)))');
    const windows = process.platform === 'win32';
    const reply = await execute(windows ? 'cmd.exe' : '/bin/sh',
      windows ? ['/d', '/s', '/c', '"' + command + '"'] : ['-c', command],
      { cwd: home, env, windowsVerbatimArguments: windows });
    assert.deepEqual(JSON.parse(reply.stdout), [loader, 'bridge', 'antigravity-subscription-hook']);
    const host = await execute(sidecar.command, sidecar.args, { cwd: path.dirname(sidecarFile), env: { ...env, ...sidecar.env } });
    assert.deepEqual(JSON.parse(host.stdout), sidecar.args);
  });
}

test('project plugins, CLI and a redirected global directory cannot install a watch host', async t => {
  const { home, run } = await desktopFixture(t);
  const project = path.join(home, 'workspace', '.agents', 'plugins');
  const global = path.join(home, '.gemini', 'config', 'plugins');
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(path.dirname(global), { recursive: true });
  await fs.symlink(project, global, process.platform === 'win32' ? 'junction' : 'dir');
  for (const destination of [path.join(project, 'fippo-agent-workspaces'),
    path.join(home, '.gemini', 'antigravity-cli', 'plugins', 'fippo-agent-workspaces'),
    path.join(global, 'redirected-plugin')]) {
    const { directory } = await run({ destination });
    await assert.rejects(run({ destination, subscriptions: true }), /глобальном каталоге/u);
    const { mcpServers } = await json(path.join(directory, 'mcp_config.json'));
    assert.equal(mcpServers['fippo-remote-skills'].env, undefined);
    for (const name of ['hooks.json', 'sidecars']) {
      await assert.rejects(fs.stat(path.join(directory, name)), { code: 'ENOENT' });
    }
  }
});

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
