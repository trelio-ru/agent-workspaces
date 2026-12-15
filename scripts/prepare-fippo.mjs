// New native clients inspect the marketplace, hooks and MCP registration
// before the signed runtime can answer. Publish a separate local catalog
// from the pinned checkout. Never edit an installed plugin, its trust state
// or the upstream marketplace from which existing clients receive updates.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const original = path.join(root, "plugins/trelio-agent-workspaces");
const id = "fippo-agent-workspaces";
const read = async file => JSON.parse(await fs.readFile(file, "utf8"));
const save = async (file, value) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2) + "\n");
};
const publicName = text => text.replaceAll("trelio", "fippo").replaceAll("Trelio", "Fippo");

// Only shipped installation documents go through this adapter. References
// to internal layout, machine codes and the managed object spec describe
// their meaning without manufacturing paths, commands or a new spec URL.
const guide = text => publicName(text
  .replaceAll("`trelio-runtime` и `trelio-runtime-local`", "`fippo-runtime`")
  .replaceAll("trelio-runtime-local", "fippo-runtime")
  .replaceAll("mcp --codex local", "mcp --codex fippo")
  .replaceAll("`.trelio/**`", "служебные файлы папки")
  .replaceAll("`.trelio-run.json`", "служебного файла запуска")
  .replaceAll("`codex mcp login trelio`", "вход по точному сохранённому имени сервера")
  .replaceAll("`trelio-workspace login`", "повторный вход")
  .replaceAll("`trelio-workspace`", "локальный bridge")
  .replaceAll("`https://trelio.ru/spec/workspace-object/v1`", "указателя Workspace Object v1")
  .replace(/\[([^\]]+)\]\(https:\/\/github\.com\/trelio-ru\/[^)]+\)/gu, "$1")
  .replace(/\bTRELIO_([A-Z0-9_]+)\b/gu, "*_$1")
  .replaceAll("`native_trelio`", "встроенный маршрут Fippo"));

const copy = async (source, target) => {
  const stat = await fs.lstat(source);
  if (stat.isDirectory()) {
    await fs.mkdir(target, { recursive: true });
    for (const entry of await fs.readdir(source)) await copy(path.join(source, entry), path.join(target, publicName(entry)));
    return;
  }
  if (!stat.isFile()) throw new Error("Expected a regular plugin file.");
  await fs.mkdir(path.dirname(target), { recursive: true });
  if (/\.(?:md|mdc|yaml|yml|svg)$/u.test(source)) await fs.writeFile(target, guide(await fs.readFile(source, "utf8")));
  else await fs.copyFile(source, target);
};

export const prepareFippoPlugin = async (target, antigravitySkills) => {
  // Keep all imports, verification pins, startup budget and binary delivery
  // identical. These public entry points select presentation only.
  // The same file-type rules as the installer apply to the bootstrap.
  // Preserve private script names so every relative import stays intact.
  await fs.mkdir(path.join(target, "scripts"), { recursive: true });
  for (const name of await fs.readdir(path.join(original, "scripts"))) {
    const file = path.join(original, "scripts", name);
    if (!(await fs.lstat(file)).isFile()) throw new Error("Expected a regular bootstrap file.");
    await fs.copyFile(file, path.join(target, "scripts", name));
  }
  for (const suffix of ["", ".cmd"]) await copy(path.join(original, "scripts/launch-trelio-node" + suffix),
    path.join(target, "scripts/launch-fippo-node" + suffix));
  await fs.writeFile(path.join(target, "scripts/fippo-host-runtime-loader.mjs"),
    'import { runLoaderCli } from "./trelio-host-runtime-loader.mjs";\nprocess.env.FIPPO_MCP_NAMES = "1";\nawait runLoaderCli();\n');
  if (antigravitySkills) {
    // Antigravity auto-discovers other vendor hooks. Only copy its reviewed
    // skill subset, without a foreign marketplace, bootstrap or hook bundle.
    const manifest = await read(path.join(original, ".antigravity-plugin/plugin.json"));
    await save(path.join(target, "plugin.json"), { ...manifest, name: id });
    for (const skill of antigravitySkills) await copy(path.join(original, "skills", skill), path.join(target, "skills", publicName(skill)));
    return;
  }
  for (const part of ["assets", "skills", ".cursor-plugin"]) await copy(path.join(original, part), path.join(target, part));
  for (const name of [".codex-plugin/plugin.json", ".claude-plugin/plugin.json", ".cursor-plugin/plugin.json",
    ".cursor-plugin/mcp.json", ".antigravity-plugin/plugin.json", ".mcp.json", "hooks/hooks.json"]) {
    const source = await read(path.join(original, name));
    // A code repository URL is not a public plugin alias. It is optional in
    // Cursor and must never be rewritten into an unowned GitHub repository.
    delete source.repository;
    if (name === ".codex-plugin/plugin.json") {
      const server = source.mcpServers["trelio-runtime"];
      server.args = [server.args[0], "mcp", "--codex", "fippo"];
      source.mcpServers = { "fippo-runtime": server };
    }
    // Windows uses the original encoded bootstrap and the original launcher
    // files above. The hook matcher is the only selector for this profile.
    await save(path.join(target, name), JSON.parse(publicName(JSON.stringify(source))));
  }
};

export async function prepareFippoMarketplace(parent = path.join(os.homedir(), ".config", "fippo", "plugins")) {
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const directory = await fs.mkdtemp(path.join(parent, "catalog-"));
  const plugin = path.join(directory, "plugins", id);
  try {
    await prepareFippoPlugin(plugin);
    for (const subdir of [".claude-plugin", ".cursor-plugin", ".agents/plugins"]) {
      const file = subdir + "/marketplace.json";
      const market = await read(path.join(root, file));
      // Codex uses a unified MCP. The old hook-only component is pinned to
      // its old plugin and must never be offered to a new installation.
      market.plugins = market.plugins.filter(item => item.name === "trelio-agent-workspaces");
      await save(path.join(directory, file), JSON.parse(publicName(JSON.stringify(market))));
    }
    return { marketplace: directory, plugin, id: id + "@fippo-plugins" };
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && await fs.realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(JSON.stringify(await prepareFippoMarketplace()) + "\n");
}
