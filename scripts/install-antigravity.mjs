#!/usr/bin/env node
/** Native Antigravity shell installation.
 * Google documents absolute stdio commands, but no plugin-root substitution.
 * Materialize paths only on the target computer; never ship home paths in source
 * or copy Codex/Claude hook definitions into Antigravity's auto-discovery root.
 * Domain execution still belongs to the original signed loader/runtime.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { prepareFippoPlugin } from './prepare-fippo.mjs';
import { PLUGIN_VERSION } from '../plugins/trelio-agent-workspaces/scripts/trelio-host-runtime-shell.mjs';

const sourceRoot = fileURLToPath(new URL('../plugins/trelio-agent-workspaces/', import.meta.url));
const markerName = '.trelio-antigravity-install.json';
const skills = ['trelio-workspace-worker', 'trelio-skill-catalog', 'trelio-project-access', 'trelio-private-skill-management'];
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Reject symlinks instead of dereferencing unrelated content into an install.
// The same inventory protects human edits and extra files on future upgrades.
const inventory = async (directory, prefix = '') => {
  const files = [];
  for (const entry of (await fs.readdir(directory, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Установка содержит symlink; автоматическая замена запрещена.');
    if (entry.isDirectory()) files.push(...await inventory(absolute, relative));
    else if (entry.isFile()) files.push({ path: relative, sha256: digest(await fs.readFile(absolute)) });
    else throw new Error('Установка содержит неподдерживаемый тип файла.');
  }
  return files;
};
const copyTree = async (source, destination) => {
  const metadata = await fs.lstat(source);
  if (metadata.isSymbolicLink()) throw new Error('Исходный shell содержит symlink.');
  if (metadata.isDirectory()) {
    await fs.mkdir(destination, { recursive: true });
    for (const name of (await fs.readdir(source)).sort()) await copyTree(path.join(source, name), path.join(destination, name));
  } else if (metadata.isFile()) {
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(source, destination);
  } else throw new Error('Неподдерживаемый файл shell.');
};

export const buildAntigravityMcpConfig = (directory, nodePath, serverUrl = 'https://fippo.to/mcp') => ({ mcpServers: {
  trelio: { serverUrl, oauth: { clientId: 'trelio_antigravity_agent_workspaces_v1' } },
  'trelio-remote-skills': { command: nodePath, args: [path.join(directory, 'scripts/trelio-host-runtime-loader.mjs'), 'mcp'], cwd: directory },
} });

const freshRegistration = (directory, nodePath) => ({ mcpServers: {
  fippo: { serverUrl: 'https://fippo.to/mcp', oauth: { clientId: 'fippo_antigravity_agent_workspaces_v1' } },
  'fippo-remote-skills': { command: nodePath, args: [path.join(directory, 'scripts/fippo-host-runtime-loader.mjs'), 'mcp'], cwd: directory },
} });

const desktopPlugins = home => path.join(home, '.gemini', 'config', 'plugins');

// Sidecars receive argv directly. Native hooks are the sole exception:
// Antigravity executes a single command with sh or cmd.exe. Quote only
// the two absolute, installer-resolved paths. No workspace choices, tool
// arguments, input files or chat identifiers belong on this command line.
const watchCommand = (node, loader) => {
  const mode = 'bridge antigravity-subscription-hook';
  if (process.platform === 'win32') {
    // cmd expands %variables% (and !variables! with delayed expansion)
    // even within double quotes. A leading @ keeps /c from stripping the
    // first and last path quotes as an outer pair around the entire command.
    if (/[!%"\r\n]/u.test(node + loader)) throw new Error('Путь команды Antigravity содержит подстановку cmd.exe.');
    return '@"' + node + '" "' + loader + '" ' + mode;
  }
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  return quote(node) + ' ' + quote(loader) + ' ' + mode;
};

// The App discovers both files before any signed runtime is started. It
// cannot be told to discover them from an MCP response. Reuse the selected
// registration's loader so upgrading a legacy plugin retains its namespace.
const registerDesktopWatch = async (stage, local) => {
  const [loader] = local.args;
  local.env = { TRELIO_WORKSPACE_CLIENT_PROFILE: 'antigravity' };
  const hook = { 'fippo-watch': { PreToolUse: [{
    matcher: '^(call_mcp_tool|mcp_(fippo|trelio)[-_]remote[-_]skills_.*)$',
    hooks: [{ type: 'command', command: watchCommand(local.command, loader), timeout: 120 }],
  }] } };
  const sidecar = {
    display_name: 'Fippo', description: 'Продолжает работу в исходном чате при совпадении по подписке.',
    command: local.command, args: [loader, 'bridge', 'antigravity-subscription-host'], env: local.env,
  };
  const folder = path.join(stage, 'sidecars', 'fippo-watch');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(stage, 'hooks.json'), JSON.stringify(hook, null, 2) + '\n');
  await fs.writeFile(path.join(folder, 'sidecar.json'), JSON.stringify(sidecar, null, 2) + '\n');
};

const installLocked = async (canonicalTarget, nodePath, fippo, desktop, subscriptions) => {
  const parent = path.dirname(canonicalTarget);
  const canonicalNode = await fs.realpath(nodePath);
  let previous = null;
  let previousServerUrl;
  let previousWatch = false;
  try {
    const metadata = await fs.lstat(canonicalTarget);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('Небезопасный каталог установки.');
    const files = await inventory(canonicalTarget);
    const marker = JSON.parse(await fs.readFile(path.join(canonicalTarget, markerName), 'utf8'));
    if (marker.format !== 'trelio-antigravity-shell/v1' || !Array.isArray(marker.files)
      || JSON.stringify(files.filter((file) => file.path !== markerName)) !== JSON.stringify(marker.files)) {
      throw new Error('Установка изменена; сохраните изменения перед обновлением.');
    }
    previous = files;
    // Keep an installed profile on its existing OAuth resource. The managed
    // file passed the inventory check above. Fresh installs use Fippo.
    const config = JSON.parse(await fs.readFile(path.join(canonicalTarget, 'mcp_config.json'), 'utf8'));
    // Existing server IDs own their OAuth grants, even when they already
    // point at the new domain. A reinstall keeps the exact registration.
    fippo = Boolean(config.mcpServers?.fippo);
    const local = config.mcpServers?.[fippo ? 'fippo-remote-skills' : 'trelio-remote-skills'];
    previousWatch = local?.env?.TRELIO_WORKSPACE_CLIENT_PROFILE === 'antigravity';
    if (config.mcpServers?.trelio?.serverUrl === 'https://trelio.ru/mcp') {
      previousServerUrl = 'https://trelio.ru/mcp';
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // An existing unmarked directory is never an empty/first installation.
    try { await fs.lstat(canonicalTarget); throw new Error('Существующая установка не управляется Fippo.'); }
    catch (probe) { if (probe.code !== 'ENOENT') throw probe; }
  }
  const stage = path.join(parent, `.trelio-antigravity-stage-${randomUUID()}`);
  const backup = path.join(parent, `.trelio-antigravity-backup-${randomUUID()}`);
  let moved = false;
  await fs.mkdir(stage);
  try {
    if (fippo) await prepareFippoPlugin(stage, skills);
    else {
      await copyTree(path.join(sourceRoot, '.antigravity-plugin/plugin.json'), path.join(stage, 'plugin.json'));
      await copyTree(path.join(sourceRoot, 'scripts'), path.join(stage, 'scripts'));
      for (const skill of skills) await copyTree(path.join(sourceRoot, 'skills', skill), path.join(stage, 'skills', skill));
    }
    await fs.writeFile(path.join(stage, 'PLUGIN_VERSION'), `${PLUGIN_VERSION}\n`);
    const config = fippo ? freshRegistration(canonicalTarget, canonicalNode)
      : buildAntigravityMcpConfig(canonicalTarget, canonicalNode, previousServerUrl);
    // Earlier signed runtimes reject the new profile at startup. A normal
    // update must keep working both for a legacy installation and for an
    // App that has already paired its separate subscriptions profile.
    if (desktop && (subscriptions || previousWatch)) {
      await registerDesktopWatch(stage, config.mcpServers[fippo ? 'fippo-remote-skills' : 'trelio-remote-skills']);
    }
    await fs.writeFile(path.join(stage, 'mcp_config.json'), JSON.stringify(config, null, 2) + '\n');
    const files = await inventory(stage);
    await fs.writeFile(path.join(stage, markerName), `${JSON.stringify({ format: 'trelio-antigravity-shell/v1', pluginVersion: PLUGIN_VERSION, files }, null, 2)}\n`);
    // Recheck immediately before replacement: an edit during staging must not
    // disappear. Rename preserves the previous install for rollback on failure.
    if (previous) {
      if (JSON.stringify(await inventory(canonicalTarget)) !== JSON.stringify(previous)) throw new Error('Установка изменилась во время подготовки.');
      await fs.rename(canonicalTarget, backup); moved = true;
      // Check the renamed snapshot too: a human edit between inventory and
      // rename must roll back, rather than get deleted with the old install.
      if (JSON.stringify(await inventory(backup)) !== JSON.stringify(previous)) throw new Error('Установка изменилась во время замены.');
    } else {
      try { await fs.lstat(canonicalTarget); throw new Error('Каталог установки появился во время подготовки.'); }
      catch (probe) { if (probe.code !== 'ENOENT') throw probe; }
    }
    await fs.rename(stage, canonicalTarget);
  } catch (error) {
    if (moved) await fs.rename(backup, canonicalTarget);
    throw error;
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
  if (moved) await fs.rm(backup, { recursive: true });
  return { directory: canonicalTarget, pluginVersion: PLUGIN_VERSION, restartRequired: true,
    ...(subscriptions && !previousWatch && { newSubscriptionProfile: true }) };
};

export const installAntigravity = async ({
  destination, fippo = true, subscriptions = false,
  nodePath = process.execPath,
} = {}) => {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Для установки требуется Node.js 22+.');
  if (!destination) {
    const parent = desktopPlugins(os.homedir());
    const old = path.join(parent, 'trelio-agent-workspaces');
    try { await fs.lstat(old); destination = old; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      destination = path.join(parent, 'fippo-agent-workspaces');
    }
  }
  const target = path.resolve(destination);
  await fs.mkdir(path.dirname(target), { recursive: true });
  // Lock the canonical parent/name before inspecting or staging. Two installers
  // must not replace each other's first install or roll back another upgrade.
  // A leftover lock is a visible interruption; do not guess its age or delete
  // a potentially live owner's lock automatically.
  const canonicalTarget = path.join(await fs.realpath(path.dirname(target)), path.basename(target));
  // Only a direct child of the App's own global plugin directory is a
  // sidecar host. Check both spellings: a workspace alias must not opt in,
  // nor may an apparent global path redirect these files into a project.
  const desktop = path.relative(desktopPlugins(os.homedir()), path.dirname(target)) === ''
    && path.relative(desktopPlugins(await fs.realpath(os.homedir())), path.dirname(canonicalTarget)) === '';
  if (subscriptions && !desktop) throw new Error('Подписки доступны только в глобальном каталоге плагинов Antigravity App.');
  const lock = path.join(path.dirname(canonicalTarget), `.${path.basename(target)}.trelio-install-lock`);
  try { await fs.mkdir(lock, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('Установка уже выполняется или остался lock прерванного установщика.'); throw error; }
  try { return await installLocked(canonicalTarget, nodePath, fippo, desktop, subscriptions); }
  finally { await fs.rmdir(lock); }
};

if (process.argv[1] && await fs.realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = {};
  while (args.length) {
    const flag = args.shift();
    if (flag === '--subscriptions' && !options.subscriptions) options.subscriptions = true;
    else if (flag === '--destination' && !options.destination && args[0] && !args[0].startsWith('--')) options.destination = args.shift();
    else throw new Error('Используйте node scripts/install-antigravity.mjs [--destination <каталог>] [--subscriptions].');
  }
  const result = await installAntigravity(options);
  if (result.newSubscriptionProfile) {
    process.stdout.write('У подписок отдельный локальный профиль Antigravity. При первом подключении подтвердите новую привязку устройства в Fippo.\n');
  }
  process.stdout.write(`Fippo ${result.pluginVersion} установлен: ${result.directory}\nПерезагрузите Antigravity и завершите native OAuth в Customizations.\n`);
}
