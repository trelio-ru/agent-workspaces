import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  normalizeHostRuntimeDescriptor,
  verifyHostRuntimeSignature,
} from "../plugins/trelio-agent-workspaces/scripts/trelio-host-runtime-loader.mjs";
import {
  PLUGIN_VERSION,
  resolveWorkspaceBridgeConfigDirectory,
} from "../plugins/trelio-agent-workspaces/scripts/trelio-host-runtime-shell.mjs";

const loaderPath = fileURLToPath(new URL(
  "../plugins/trelio-agent-workspaces/scripts/trelio-host-runtime-loader.mjs",
  import.meta.url,
));
const pluginDirectory = fileURLToPath(new URL(
  "../plugins/trelio-agent-workspaces/",
  import.meta.url,
));

test("unified discovery bootstrap avoids a second catalog call and retains old-server compatibility", async () => {
  const catalog = await fs.readFile(path.join(pluginDirectory, "skills/trelio-skill-catalog/SKILL.md"), "utf8");
  const context = await fs.readFile(path.join(pluginDirectory, "skills/trelio-workspace-worker/references/scope-and-context.md"), "utf8");
  assert.match(catalog, /единый `search`/u);
  assert.match(catalog, /вызывай `search_agent_guidance` только если отсутствуют оба блока/u);
  assert.match(catalog, /В прежнем ответе без `skills` кандидаты навыков находятся в\s+`guidance`/u);
  assert.match(catalog, /`skills` \(до двух навыков\)/u);
  assert.match(context, /Материалы, `guidance` и `skills` имеют свои лимиты/u);
  assert.match(catalog, /`unavailable`\/ошибка не означают\s+отсутствия навыка/u);
});

const publicCli = fileURLToPath(new URL("../fippo.mjs", import.meta.url));

test("clean installation shows Fippo before a runtime or server is available", async () => {
  // A signed runtime cannot change an earlier loader failure or a skill
  // description that the client reads directly from its plugin directory.
  const failed = await runLoader(["invalid-mode"], process.env, { scriptPath: publicCli });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /^Fippo host runtime loader failed: Fippo /u);
  const skills = path.join(pluginDirectory, "skills");
  for (const dir of await fs.readdir(skills, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    for (const file of ["SKILL.md", "agents/openai.yaml"]) {
      const copy = await fs.readFile(path.join(skills, dir.name, file), "utf8");
      // The exact name of the independently trusted legacy component is
      // required when helping an existing user locate it in the client.
      assert.doesNotMatch(copy.replaceAll("Trelio Agent Workspaces Hooks", ""), /\bTrelio\b|Трелио/u);
    }
  }
});

const buildSyntheticHostRuntimePackage = ({ runtimeVersion, source }) => {
  const sourceBytes = Buffer.from(source, "utf8");

  // The plugin owns package verification, so this fixture spells out the public
  // package ABI instead of importing the runtime repository's package builder.
  return Buffer.from(`${JSON.stringify({
    format: "trelio-agent-skill-package/v1",
    skill: {
      id: "trelio-host-runtime",
      runtimeVersion,
    },
    entrypoint: {
      path: "scripts/trelio-host-runtime-entry.mjs",
      interpreter: "node",
    },
    capabilities: ["local-session", "network"],
    files: [{
      path: "scripts/trelio-host-runtime-entry.mjs",
      mode: 0o644,
      sha256: createHash("sha256").update(sourceBytes).digest("hex"),
      contentBase64: sourceBytes.toString("base64"),
    }],
  })}\n`, "utf8");
};

const runLoader = async (
  argumentsList, environment, { timeout = 0, scriptPath = loaderPath, onStderr } = {},
) => await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [scriptPath, ...argumentsList], {
    env: environment,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout,
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => {
    stderr.push(chunk);
    if (onStderr) onStderr(Buffer.concat(stderr).toString("utf8"));
  });
  child.once("error", reject);
  child.once("exit", (code, signal) => resolve({
    code,
    signal,
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  }));
});

test("host runtime descriptor is same-origin, bounded and stable-versioned", () => {
  const descriptor = normalizeHostRuntimeDescriptor({
    schemaVersion: 1,
    runtime: {
      runtimeVersion: "3.4.5",
      minimumRuntimeVersion: "3.4.0",
      minimumPluginVersion: "2.3.1",
      packageSha256: "a".repeat(64),
      packageSizeBytes: 1024,
      packageUrl: "/api/agent-workspaces/host-runtime/artifacts/runtime/package",
      packageSignature: "signature",
      signingPublicKeySpki: "public-key",
    },
  }, "https://trelio.ru");

  assert.equal(descriptor.packageUrl, "https://trelio.ru/api/agent-workspaces/host-runtime/artifacts/runtime/package");
  assert.throws(
    () => normalizeHostRuntimeDescriptor({
      schemaVersion: 1,
      runtime: { ...descriptor, packageUrl: "https://example.com/runtime" },
    }, "https://trelio.ru"),
    /некорректное описание/u,
  );
});

test("host runtime accepts only the exact Ed25519 signature", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const packageBytes = Buffer.from("signed runtime package", "utf8");
  const descriptor = {
    packageSignature: sign(null, packageBytes, privateKey).toString("base64"),
    signingPublicKeySpki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };

  assert.doesNotThrow(() => verifyHostRuntimeSignature(packageBytes, descriptor));
  assert.throws(
    () => verifyHostRuntimeSignature(Buffer.from("changed", "utf8"), descriptor),
    /signature verification/u,
  );
});

test("stable plugin shell contains no bundled host runtime fallback", async () => {
  const removedBundledEntrypoint = fileURLToPath(new URL(
    "../plugins/trelio-agent-workspaces/scripts/trelio-host-runtime-entry.mjs",
    import.meta.url,
  ));
  await assert.rejects(fs.access(removedBundledEntrypoint));
});

test("hook bootstrap failure blocks the protected call", async () => {
  const temporaryHome = await fs.mkdtemp(path.join(os.tmpdir(), "trelio-hook-bootstrap-test-"));
  const server = createServer((_request, response) => response.writeHead(404).end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const result = await runLoader(["hook"], {
      ...process.env,
      HOME: temporaryHome,
      USERPROFILE: temporaryHome,
      LOCALAPPDATA: path.join(temporaryHome, "AppData", "Local"),
      TRELIO_ORIGIN: `http://127.0.0.1:${address.port}`,
      TRELIO_HOST_RUNTIME_DISABLE_AUTO_UPDATE: "1",
    });

    // A missing signed runtime must surface as a blocking PreToolUse failure,
    // not as a generic loader error that allows an unsigned MCP request.
    assert.equal(result.code, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Fippo host runtime loader failed:/u);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (
      error ? reject(error) : resolve()
    )));
    await fs.rm(temporaryHome, { recursive: true, force: true });
  }
});

test("loader runs through a plugin directory alias instead of silently succeeding", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "trelio-loader-alias-"));
  const alias = path.join(home, "plugin");
  const server = createServer((_request, response) => response.writeHead(404).end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    // A directory junction needs no administrative symlink privilege on Windows.
    // Only the parent is aliased; the shell and package files remain unchanged.
    await fs.symlink(pluginDirectory, alias, process.platform === "win32" ? "junction" : "dir");
    const environment = {
      ...process.env, HOME: home, USERPROFILE: home,
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
      TRELIO_ORIGIN: `http://127.0.0.1:${server.address().port}`,
      TRELIO_HOST_RUNTIME_DISABLE_AUTO_UPDATE: "1",
    };
    const scriptPath = path.join(alias, "scripts/trelio-host-runtime-loader.mjs");
    const result = await runLoader(["hook"], environment, { scriptPath, timeout: 60_000 });
    assert.equal(result.code, 2, "The real loader must report a blocking bootstrap failure");
    assert.match(result.stderr, /Fippo host runtime loader failed:/u);
    const invalidMode = await runLoader(["invalid-mode"], environment, { scriptPath, timeout: 60_000 });
    assert.equal(invalidMode.code, 1);
    assert.match(invalidMode.stderr, /bridge, hook или mcp/u);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("platform Node launcher preserves blocking hook failures", async () => {
  const launcher = path.join(
    pluginDirectory,
    "scripts",
    process.platform === "win32" ? "launch-trelio-node.cmd" : "launch-trelio-node",
  );
  const missingEntrypoint = path.join(os.tmpdir(), "trelio-absent-hook-entrypoint.mjs");
  const windowsPowerShell = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const command = process.platform === "win32"
    ? windowsPowerShell
    : launcher;
  const argumentsList = process.platform === "win32"
    // Use the same PowerShell-to-cmd entrypoint as commandWindows. Encoding
    // avoids cmd /s rewriting the quotes before the launcher even starts.
    ? [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(
        `& '${launcher.replaceAll("'", "''")}' '${missingEntrypoint.replaceAll("'", "''")}' hook; exit $LASTEXITCODE`,
        "utf16le",
      ).toString("base64"),
    ]
    : [missingEntrypoint, "hook"];
  const result = await new Promise((resolve, reject) => {
    const child = spawn(command, argumentsList, {
      env: { ...process.env, CODEX_MCP_NODE_PATH: process.execPath },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stderr = [];
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({
      code,
      stderr: Buffer.concat(stderr).toString("utf8"),
    }));
  });

  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /trelio-absent-hook-entrypoint\.mjs/u);
});

test("Codex composer icon keeps its own contrast when loaded as an external image", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".codex-plugin/plugin.json"), "utf8"));
  const icon = await fs.readFile(path.join(pluginDirectory, manifest.interface.composerIcon), "utf8");
  // Codex выбирает этот bundled resource до запуска MCP. Signed runtime не
  // управляет его оформлением, а currentColor в отдельном SVG не наследует
  // цвет host UI. Проверяем реальный manifest target и его собственный фон.
  const markup = icon.replace(/<!--[\s\S]*?-->/gu, "");
  assert.doesNotMatch(markup, /currentColor/iu);
  const rectangles = [...markup.matchAll(/<rect\b[^>]*\/>/gu)].map(([tag]) => (
    Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/gu)].map(([, name, value]) => [name, value]))
  ));
  assert.deepEqual(rectangles[0], { width: "512", height: "512", fill: "#FFFFFF" });
  assert.deepEqual(rectangles.slice(1), ["112", "240", "368"].map((x) => ({
    x, y: "80", width: "32", height: "352", rx: "16", fill: "#000000",
  })));
  assert.match(markup, /viewBox="0 0 512 512"/u);
});

test("Codex MCP registration admits protected tools to Code Mode without changing other clients", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".codex-plugin/plugin.json"), "utf8"));
  const claude = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".mcp.json"), "utf8"));
  const cursor = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".cursor-plugin/mcp.json"), "utf8"));
  // These stdio registrations receive current-turn metadata in Code Mode.
  // Codex reads this manifest before starting the signed runtime. An
  // exclusion here would inline every schema regardless of its guidance.
  for (const [name, codexName] of [["trelio", "trelio-runtime"], ["trelio-remote-skills", "trelio-runtime-local"]]) {
    assert.deepEqual(manifest.mcpServers[codexName].omit_tools_from, []);
    assert.equal(claude.mcpServers[name].omit_tools_from, undefined);
    assert.equal(cursor.mcpServers[name].omit_tools_from, undefined);
  }
});

test("existing Codex companion does not match either new registration", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".codex-plugin/plugin.json"), "utf8"));
  const { codexHookComponent } = await import("../scripts/build-codex-hook-component.mjs");
  const component = await codexHookComponent();
  const hooks = JSON.parse(component.files.get("hooks/hooks.json").bytes);
  const matcher = new RegExp(hooks.hooks.PreToolUse[0].matcher, "u");
  assert.deepEqual(manifest.hooks, { hooks: {} });
  assert.deepEqual(Object.keys(manifest.mcpServers), ["trelio-runtime", "trelio-runtime-local"]);
  for (const [server, tool] of [["trelio-runtime", "get_task"], ["trelio-runtime-local", "continue_trelio_local_action"]]) {
    for (const name of [server, server.replaceAll("-", "_"), `plugin_trelio-agent-workspaces_${server}`]) {
      assert.equal(matcher.test(`mcp__${name}__${tool}`), false);
    }
  }
  assert.equal(matcher.test("mcp__trelio__get_task"), true);
  assert.equal(matcher.test("mcp__trelio_remote_skills__continue_trelio_local_action"), true);
});

test("bundled skills reserve hook troubleshooting for the legacy route", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".codex-plugin/plugin.json"), "utf8"));
  const recoveryEntries = [
    "trelio-diagnostics/SKILL.md",
    "trelio-workspace-worker/references/setup-and-recovery.md",
  ];
  const entries = [
    "trelio-project-access/SKILL.md",
    "trelio-project-onboarding/SKILL.md",
    "trelio-skill-catalog/SKILL.md",
    "trelio-workspace-worker/SKILL.md",
    ...recoveryEntries,
  ];
  // Codex reads this Markdown directly from the shell, before signed runtime
  // instructions can be loaded from MCP.
  for (const entry of entries) {
    const markdown = await fs.readFile(path.join(pluginDirectory, manifest.skills, entry), "utf8");
    assert.match(markdown, /`trelio-runtime` и `trelio-runtime-local`/u, entry);
    assert.match(markdown, /`TRELIO_RUNTIME_ADMISSION_REJECTED`/u, entry);
    assert.match(markdown, /[Пп]режн(?:ий|ем)\s+маршрут/u, entry);
    assert.match(markdown, /`reason=missing`/u, entry);
  }
  // Recovery instructions are read even when the MCP server cannot start.
  // Neither bundled entry can make marketplace installation the way back in.
  for (const entry of recoveryEntries) {
    const markdown = await fs.readFile(path.join(pluginDirectory, manifest.skills, entry), "utf8");
    assert.match(markdown, /#codex-standalone-mcp/u, entry);
    assert.doesNotMatch(markdown, /codex plugin (?:marketplace add|add) /u, entry);
  }
});

test("both Codex MCP registrations get a distributed bounded startup deadline", async () => {
  const codex = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".codex-plugin/plugin.json"), "utf8"));
  const claude = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".mcp.json"), "utf8"));
  const cursor = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".cursor-plugin/mcp.json"), "utf8"));
  // Codex owns its deadline before either MCP can answer. This belongs in the
  // distributed declaration, not an agent's repair of one user's config or a
  // signed runtime that the timed-out client has not reached. The loader,
  // individual tools and other clients keep their separate deadlines.
  assert.equal(codex.mcpServers["trelio-runtime"].startup_timeout_sec, 120);
  assert.equal(codex.mcpServers["trelio-runtime"].tool_timeout_sec, 660);
  assert.deepEqual(codex.mcpServers["trelio-runtime"].args.slice(-2), ["--codex", "remote"]);
  assert.deepEqual(codex.mcpServers["trelio-runtime-local"].args.slice(-2), ["--codex", "local"]);
  assert.equal(codex.mcpServers["trelio-runtime-local"].startup_timeout_sec, 120);
  assert.equal(codex.mcpServers["trelio-runtime-local"].tool_timeout_sec, 660);
  assert.equal(claude.mcpServers.trelio.startup_timeout_sec, undefined);
  assert.equal(cursor.mcpServers.trelio.startup_timeout_sec, undefined);
});

test("plugin manifests and stable shell keep one version", async () => {
  const [codexManifest, claudeManifest, cursorManifest] = await Promise.all([
    fs.readFile(path.join(pluginDirectory, ".codex-plugin", "plugin.json"), "utf8"),
    fs.readFile(path.join(pluginDirectory, ".claude-plugin", "plugin.json"), "utf8"),
    fs.readFile(path.join(pluginDirectory, ".cursor-plugin", "plugin.json"), "utf8"),
  ]).then((sources) => sources.map(JSON.parse));

  assert.equal(codexManifest.interface.displayName, "Fippo Agent Workspaces");
  for (const manifest of [codexManifest, claudeManifest, cursorManifest]) {
    assert.equal(manifest.name, "trelio-agent-workspaces");
  }
  assert.equal(codexManifest.version, PLUGIN_VERSION);
  assert.equal(claudeManifest.version, PLUGIN_VERSION);
  assert.equal(cursorManifest.version, PLUGIN_VERSION);
  const marketplace = JSON.parse(await fs.readFile(new URL("../.claude-plugin/marketplace.json", import.meta.url), "utf8"));
  assert.equal(marketplace.plugins.find((entry) => entry.name === "trelio-agent-workspaces").version, PLUGIN_VERSION);
  const cursorMarketplace = JSON.parse(await fs.readFile(new URL("../.cursor-plugin/marketplace.json", import.meta.url), "utf8"));
  const entry = cursorMarketplace.plugins.find((item) => item.name === "trelio-agent-workspaces");
  assert.equal(entry.version, PLUGIN_VERSION);
  assert.equal(path.resolve(pluginDirectory, "../../", entry.source), path.resolve(pluginDirectory));
});

test("Cursor native manifest isolates OAuth and suppresses incompatible hook discovery", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".cursor-plugin/plugin.json"), "utf8"));
  const cursorMcp = JSON.parse(await fs.readFile(path.join(pluginDirectory, manifest.mcpServers), "utf8"));
  const claudeMcp = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".mcp.json"), "utf8"));
  const codex = JSON.parse(await fs.readFile(path.join(pluginDirectory, ".codex-plugin/plugin.json"), "utf8"));
  // A new client-specific manifest is shell-owned: server/runtime updates
  // cannot select Cursor's native auth keys or prevent default hook discovery.
  assert.deepEqual(manifest.hooks, { hooks: {} });
  assert.equal(cursorMcp.mcpServers.trelio.auth.CLIENT_ID, "trelio_cursor_agent_workspaces_v1");
  assert.equal(cursorMcp.mcpServers.trelio.url, claudeMcp.mcpServers.trelio.url);
  assert.equal(claudeMcp.mcpServers.trelio.url, "https://fippo.to/mcp");
  assert.equal(cursorMcp.mcpServers.trelio.auth.scopes, undefined);
  assert.equal(cursorMcp.mcpServers.trelio.auth.CLIENT_SECRET, undefined);
  assert.equal(codex.mcpServers["trelio-runtime"].oauth, undefined);
  assert.equal(claudeMcp.mcpServers.trelio.oauth.clientId, "trelio_agent_workspaces_v1");
  const local = cursorMcp.mcpServers["trelio-remote-skills"];
  // Native Cursor has no documented per-OS command override. Its executable
  // must be portable and preserve the Node prerequisite before the loader.
  assert.equal(local.command, "node");
  assert.deepEqual(local.args, ["--require",
    "${CURSOR_PLUGIN_ROOT}/.cursor-plugin/node-requirement.cjs",
    "${CURSOR_PLUGIN_ROOT}/scripts/trelio-host-runtime-loader.mjs", "mcp"]);
  assert.equal(local.cwd, "${CURSOR_PLUGIN_ROOT}");
  const validatePath = (relative) => {
    assert.equal(path.isAbsolute(relative), false);
    assert.equal(relative.split("/").includes(".."), false);
    return path.join(pluginDirectory, relative);
  };
  for (const directory of manifest.skills) {
    await fs.access(path.join(validatePath(directory), "SKILL.md"));
    assert.doesNotMatch(directory, /diagnostics|onboarding/u);
  }
  await fs.access(validatePath(manifest.mcpServers));
  const rule = await fs.readFile(validatePath(manifest.rules), "utf8");
  assert.ok(Buffer.byteLength(rule, "utf8") < 4096, "Cursor bootstrap must stay a small host adapter");
  assert.match(rule, /alwaysApply: true/u);
  assert.match(rule, /не выдавай Cursor за другой клиент/u);
});

test("Cursor Node preload rejects an old runtime before execution and keeps stdio clean", () => {
  const guardPath = path.join(pluginDirectory, ".cursor-plugin/node-requirement.cjs");
  // Probe the version boundary in an isolated child before any ESM loader
  // import. A downstream marker proves rejection prevents further execution.
  const rejected = spawnSync(process.execPath, ["--eval", [
    'Object.defineProperty(process.versions, "node", { value: "20.20.0" });',
    `require(${JSON.stringify(guardPath)});`,
    'process.stdout.write("LOADER_MUST_NOT_RUN");',
  ].join("\n")], { encoding: "utf8", timeout: 60_000 });
  assert.ifError(rejected.error);
  assert.equal(rejected.status, 127);
  assert.equal(rejected.stdout, "");
  assert.match(rejected.stderr, /requires Node\.js 22 or newer on PATH/u);

  const supported = spawnSync(process.execPath, ["--require", guardPath,
    "--eval", 'process.stdout.write("stdio-ready");'], { encoding: "utf8", timeout: 60_000 });
  assert.ifError(supported.error);
  assert.equal(supported.status, 0);
  assert.equal(supported.stdout, "stdio-ready");
  assert.equal(supported.stderr, "");
});

test("private skill management stays a compact router to the live runtime contract", async () => {
  const source = await fs.readFile(path.join(
    pluginDirectory,
    "skills",
    "trelio-private-skill-management",
    "SKILL.md",
  ), "utf8");

  // Этот bundled слой должен переживать новые execution kinds и package limits
  // без plugin release: изменяемая schema приходит от current runtime tools.
  assert.match(source, /management tools `trelio-remote-skills`/u);
  assert.match(source, /отдельного явного подтверждения/u);
  assert.match(source, /`planId`, `planHash` и `confirmed=true`/u);
  assert.match(source, /не обходи этот контур браузером, прямым HTTP, записью в БД или другим MCP/iu);
  assert.equal(source.includes("executionKind="), false);
  assert.equal(source.includes("MiB"), false);
  assert.equal(source.includes("plan_company_private_agent_skill_create"), false);
  assert.equal(source.includes("publish_company_private_agent_skill_release"), false);
  assert.ok(Buffer.byteLength(source, "utf8") <= 4_000);
});

test("bundled recovery instructions report exact legacy-layout blockers", async () => {
  const [recoveryReference, diagnosticsSkill] = await Promise.all([
    fs.readFile(path.join(
      pluginDirectory,
      "skills",
      "trelio-workspace-worker",
      "references",
      "run-recovery.md",
    ), "utf8"),
    fs.readFile(path.join(
      pluginDirectory,
      "skills",
      "trelio-diagnostics",
      "SKILL.md",
    ), "utf8"),
  ]);

  for (const source of [recoveryReference, diagnosticsSkill]) {
    assert.equal(source.includes("TRELIO_WORKSPACE_LAYOUT_MIGRATION_BLOCKED"), true);
    assert.equal(source.includes("details.rootDirectory"), true);
    assert.equal(source.includes("details.blockingEntries"), true);
    assert.equal(source.includes("automaticChangesPerformed"), true);
  }
  assert.equal(recoveryReference.includes("`workingDirectory`"), true);
});

test("bundled recovery distinguishes a missing active Run from legacy migration", async () => {
  const [recoveryReference, agentSecrets, externalServices] = await Promise.all([
    "run-recovery.md",
    "agent-secrets.md",
    "external-services.md",
  ].map((name) => fs.readFile(path.join(
    pluginDirectory,
    "skills",
    "trelio-workspace-worker",
    "references",
    name,
  ), "utf8")));

  for (const source of [recoveryReference, agentSecrets, externalServices]) {
    assert.equal(source.includes("TRELIO_WORKSPACE_ACTIVE_RUN_REQUIRED"), true);
    assert.equal(source.includes("TRELIO_WORKSPACE_LAYOUT_MIGRATION_BLOCKED"), true);
  }
  assert.match(recoveryReference, /READ_ONLY_INSPECTION/u);
  assert.match(recoveryReference, /prepare_agent_workspace_run/u);
  assert.match(recoveryReference, /returned `open`/u);
  assert.match(recoveryReference, /automaticChangesPerformed=false/u);
});

test("Agent Secret reference routes unified and dedicated discovery through one safe contour", async () => {
  const reference = await fs.readFile(path.join(
    pluginDirectory,
    "skills",
    "trelio-workspace-worker",
    "references",
    "agent-secrets.md",
  ), "utf8");

  assert.match(reference, /`search` и `search_agent_secrets` находят только безопасные metadata/u);
  assert.match(reference, /company-wide по всем доступным company\/project\/task/u);
  assert.match(reference, /не вызывай оба поиска автоматически/u);
  assert.match(reference, /один server-selected контур/u);
  assert.match(reference, /никогда не\s+возвращают value, version или field schema/u);
  assert.match(reference, /После выбора вызови `list_agent_secrets` с exact `scopeType`/u);
  assert.match(reference, /не используй plaintext\s+fallback/u);
  assert.match(reference, /`secretType` принимает `opaque\|password\|api_key\|oauth\|ssh_key\|certificate`/u);
  assert.match(reference, /`reason=unsupported_new_secret_field`/u);
  assert.match(reference, /прежними\s+`templateType`, `fields`, `values` и `clientRequestId`/u);
  assert.match(reference, /Не меняй template или\s+схему полей как обход validation error/u);
});

test("bundled worker delegates native domain workflows to current MCP contracts", async () => {
  const workerDirectory = path.join(pluginDirectory, "skills", "trelio-workspace-worker");
  const worker = await fs.readFile(path.join(workerDirectory, "SKILL.md"), "utf8");
  const references = await fs.readdir(path.join(workerDirectory, "references"));

  assert.match(worker, /следуй актуальным `description` и input schema Fippo\s+MCP/u);
  assert.match(worker, /plugin не дублирует методы, поля и подтверждения/u);
  assert.equal(references.includes("regular-work.md"), false);
});

test("Codex direct-routing recovery retries the same chat before a new-chat fallback", async () => {
  const instructionPaths = [
    path.join(pluginDirectory, "skills", "trelio-diagnostics", "SKILL.md"),
    path.join(pluginDirectory, "skills", "trelio-project-onboarding", "SKILL.md"),
    path.join(pluginDirectory, "README.md"),
    path.join(fileURLToPath(new URL("../", import.meta.url)), "README.md"),
    path.join(fileURLToPath(new URL("../", import.meta.url)), "docs", "plugin-setup-and-policies.md"),
    path.join(fileURLToPath(new URL("../", import.meta.url)), "AGENTS.md"),
  ];

  for (const instructionPath of instructionPaths) {
    const source = await fs.readFile(instructionPath, "utf8");
    assert.match(
      source,
      /(?:этом\s+же\s+чате|этот\s+же\s+чат)/iu,
      `${instructionPath} must retry the existing chat`,
    );
    assert.match(
      source,
      /новый чат с той же выбранной папкой\s+нужен\s+только/iu,
      `${instructionPath} must preserve the selected folder in the fallback`,
    );
    // Routing recovery can restart the owning process without replacing a
    // usable chat. Requiring a host project here would undo the folder-only
    // bootstrap fix when that chat has no project metadata.
    assert.doesNotMatch(source, /новый чат\s+(?:того же )?проекта/iu);
    assert.doesNotMatch(source, /После apply[^.]*и новая\s+задача/iu);
  }
});

test("folder bootstrap does not reject a selected local root for missing project metadata", async () => {
  const skill = await fs.readFile(
    path.join(pluginDirectory, "skills", "trelio-project-onboarding", "SKILL.md"),
    "utf8",
  );
  const folderGate = skill.slice(
    skill.indexOf('id="confirm-the-working-folder-first"'),
    skill.indexOf('id="check-prerequisites"'),
  ).replace(/\s+/gu, " ");

  // This decision runs before the first local runtime call, sometimes before
  // plugin installation. A server or signed-runtime fix cannot reach an agent
  // stopped by this bundled gate. Keep the selected-root alternative explicit,
  // while preserving the runtime as the only Git/file classifier.
  assert.match(folderGate, /основная папка открытого локального проекта либо/u);
  assert.match(folderGate, /папка текущей локальной задачи.*выбранная клиентом или пользователем/u);
  assert.match(folderGate, /`projectId=null`.*не блокируют настройку/u);
  assert.doesNotMatch(folderGate, /cwd задачи без локального проекта|projectless.*(?:остан|block)/iu);
  assert.match(folderGate, /process cwd MCP-сервера.*выбор не доказывают/u);
  assert.match(folderGate, /Продолжи в текущей задаче.*локальный доступ подтверждены/u);
  assert.match(folderGate, /облачный или временный root не заменяет/u);
  assert.ok(folderGate.indexOf('"intent":"folder_onboarding"') > folderGate.indexOf("`projectId=null`"));

  // Public setup instructions must not reintroduce the rejected prerequisite
  // outside the skill. A missing selected path still stops setup before writes.
  for (const relativePath of [
    "README.md",
    "plugins/trelio-agent-workspaces/README.md",
    "docs/plugin-setup-and-policies.md",
  ]) {
    const source = await fs.readFile(new URL("../" + relativePath, import.meta.url), "utf8");
    assert.doesNotMatch(source, /Чат без локального проекта|чат без локального проекта не/u);
    assert.match(source, /выбранн.*(?:папк|root)/iu);
  }
});

test("host runtime updater verifies, materializes and selects a signed package", async () => {
  const temporaryHome = await fs.mkdtemp(path.join(os.tmpdir(), "trelio-runtime-loader-test-"));
  const runtimeVersion = "9.8.7";
  const packageBytes = buildSyntheticHostRuntimePackage({
    runtimeVersion,
    source: "process.stdout.write(JSON.stringify({ mode: process.argv[2], version: process.env.TRELIO_HOST_RUNTIME_VERSION }));\n",
  });
  const packageSha256 = createHash("sha256").update(packageBytes).digest("hex");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const packageSignature = sign(null, packageBytes, privateKey).toString("base64");
  const signingPublicKeySpki = publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64");

  let packageRequests = 0;
  let invalidPackage = false;
  const server = createServer((request, response) => {
    if (request.url?.startsWith("/api/agent-workspaces/host-runtime/current")) {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        schemaVersion: 1,
        runtime: {
          artifactId: "runtime-test",
          runtimeVersion: invalidPackage ? "9.8.8" : runtimeVersion,
          minimumRuntimeVersion: runtimeVersion,
          minimumPluginVersion: PLUGIN_VERSION,
          packageSha256,
          packageSizeBytes: packageBytes.byteLength,
          packageUrl: `http://127.0.0.1:${address.port}/runtime.skillpkg`,
          packageSignature,
          signingPublicKeySpki,
        },
      }));
      return;
    }
    if (request.url === "/runtime.skillpkg") {
      response.writeHead(200, {
        "content-type": "application/vnd.trelio.agent-skill-package+json",
        "content-length": String(packageBytes.byteLength),
      });
      packageRequests += 1;
      if (packageRequests <= 3) {
        // Реальный reset ПОСЛЕ headers должен повторять полный GET, а не
        // оставлять частичный package или переключать current.json.
        response.write(packageBytes.subarray(0, 20));
        setTimeout(() => response.destroy(), 20);
      } else if (invalidPackage) {
        const corrupted = Buffer.from(packageBytes);
        corrupted[corrupted.length - 1] ^= 1;
        response.end(corrupted);
      } else {
        response.end(packageBytes);
      }
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const environment = {
      ...process.env,
      HOME: temporaryHome,
      USERPROFILE: temporaryHome,
      LOCALAPPDATA: path.join(temporaryHome, "AppData", "Local"),
      TRELIO_ORIGIN: `http://127.0.0.1:${address.port}`,
    };
    const configDirectory = resolveWorkspaceBridgeConfigDirectory({
      platform: process.platform,
      environment,
      homeDirectory: temporaryHome,
    });
    const corruptRuntimeDirectory = path.join(
      configDirectory,
      "host-runtimes",
      runtimeVersion,
      packageSha256,
    );
    await fs.mkdir(corruptRuntimeDirectory, { recursive: true });
    await fs.writeFile(path.join(corruptRuntimeDirectory, "stale-partial-file"), "broken");
    await fs.writeFile(
      path.join(corruptRuntimeDirectory, ".trelio-verified.json"),
      `${JSON.stringify({ runtimeVersion, packageSha256, files: [] })}\n`,
    );

    const update = await runLoader(["__update"], environment, { scriptPath: publicCli });
    assert.equal(update.code, 0, update.stderr);
    assert.equal(packageRequests, 4);
    await assert.rejects(fs.access(path.join(corruptRuntimeDirectory, "stale-partial-file")));

    // Foreground startup selects only a fully verified immutable tree. Neither
    // the agent nor the Codex plugin cache participates in this decision.
    const invocation = await runLoader(["mcp"], {
      ...environment,
      TRELIO_HOST_RUNTIME_DISABLE_AUTO_UPDATE: "1",
    });
    assert.equal(invocation.code, 0, invocation.stderr);
    assert.deepEqual(JSON.parse(invocation.stdout), {
      mode: "mcp",
      version: runtimeVersion,
    });

    // A verified package may outlive a lost current.json after an interrupted
    // update. Foreground bootstrap must restore the pointer before selecting
    // that same immutable package; successful HTTP responses are insufficient.
    await fs.unlink(path.join(configDirectory, "host-runtimes", "current.json"));
    const recovered = await runLoader(["mcp"], {
      ...environment,
      TRELIO_HOST_RUNTIME_DISABLE_AUTO_UPDATE: "1",
    });
    assert.equal(recovered.code, 0, recovered.stderr);
    assert.deepEqual(JSON.parse(recovered.stdout), {
      mode: "mcp",
      version: runtimeVersion,
    });

    // Signature failure не относится к transport retry. Старый проверенный
    // runtime остаётся выбранным, lock освобождается, новое дерево не появляется.
    invalidPackage = true;
    const beforeFailureRequests = packageRequests;
    const failed = await runLoader(["__update"], environment);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /signature verification/u);
    assert.equal(packageRequests, beforeFailureRequests + 1);
    const pointer = JSON.parse(await fs.readFile(path.join(configDirectory, "host-runtimes", "current.json"), "utf8"));
    assert.equal(pointer.runtimeVersion, runtimeVersion);
    await assert.rejects(fs.access(path.join(configDirectory, "host-runtimes", "9.8.8")));
    await assert.rejects(fs.access(path.join(configDirectory, "host-runtimes", "update.lock")));
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (
      error ? reject(error) : resolve()
    )));
    await fs.rm(temporaryHome, { recursive: true, force: true });
    packageBytes.fill(0);
  }
});

// Это regression именно stable shell: lock и HTTP возникают ДО запуска
// signed entrypoint, поэтому исправление внутри host runtime сюда не дойдёт.
// Каждая fixture использует отдельный cache и synthetic Ed25519 package;
// реальные установки, credentials и сервер Trelio в проверке не участвуют.
const createMcpStartupFixture = async ({ sourceForVersion } = {}) => {
  const temporaryHome = await fs.mkdtemp(path.join(os.tmpdir(), "trelio-runtime-mcp-convergence-test-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signingPublicKeySpki = publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64");
  const releases = new Map();

  for (const runtimeVersion of ["2.4.6", "3.0.2"]) {
    const packageBytes = buildSyntheticHostRuntimePackage({
      runtimeVersion,
      source: sourceForVersion?.(runtimeVersion)
        ?? `process.stdout.write(JSON.stringify({ mode: process.argv[2], version: process.env.TRELIO_HOST_RUNTIME_VERSION }));\n`,
    });
    releases.set(runtimeVersion, {
      runtimeVersion,
      packageBytes,
      packageSha256: createHash("sha256").update(packageBytes).digest("hex"),
      packageSignature: sign(null, packageBytes, privateKey).toString("base64"),
    });
  }
  let publishedVersion = "2.4.6";
  const behavior = { stallMetadata: false, metadataStatus: 200, onMetadata: null, packageDelayMs: 0 };
  const requests = { metadata: 0, package: 0 };
  const timers = new Set();

  const server = createServer(async (request, response) => {
    const published = releases.get(publishedVersion);
    assert.ok(published);
    if (request.url?.startsWith("/api/agent-workspaces/host-runtime/current")) {
      requests.metadata += 1;
      await behavior.onMetadata?.();
      if (behavior.stallMetadata) return;
      if (behavior.metadataStatus !== 200) {
        response.writeHead(behavior.metadataStatus).end();
        return;
      }
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        schemaVersion: 1,
        runtime: {
          artifactId: `runtime-${published.runtimeVersion}`,
          runtimeVersion: published.runtimeVersion,
          minimumRuntimeVersion: published.runtimeVersion,
          minimumPluginVersion: PLUGIN_VERSION,
          packageSha256: published.packageSha256,
          packageSizeBytes: published.packageBytes.byteLength,
          packageUrl: `http://127.0.0.1:${address.port}/${published.runtimeVersion}.skillpkg`,
          packageSignature: published.packageSignature,
          signingPublicKeySpki,
        },
      }));
      return;
    }
    const requested = [...releases.values()].find((release) => (
      request.url === `/${release.runtimeVersion}.skillpkg`
    ));
    if (requested) {
      requests.package += 1;
      const timer = setTimeout(() => {
        timers.delete(timer);
        response.writeHead(200, {
          "content-type": "application/vnd.trelio.agent-skill-package+json",
          "content-length": String(requested.packageBytes.byteLength),
        });
        response.end(requested.packageBytes);
      }, behavior.packageDelayMs);
      timers.add(timer);
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const environment = {
    ...process.env,
    HOME: temporaryHome,
    USERPROFILE: temporaryHome,
    LOCALAPPDATA: path.join(temporaryHome, "AppData", "Local"),
    TRELIO_ORIGIN: `http://127.0.0.1:${address.port}`,
    // A developer's shell must not silently disable the behavior under test.
    TRELIO_HOST_RUNTIME_DISABLE_AUTO_UPDATE: "0",
  };
  const configDirectory = resolveWorkspaceBridgeConfigDirectory({
    platform: process.platform,
    environment,
    homeDirectory: temporaryHome,
  });
  const runtimeRoot = path.join(configDirectory, "host-runtimes");
  const lockPath = path.join(runtimeRoot, "update.lock");

  return {
    environment, runtimeRoot, lockPath, behavior, requests,
    publish: (version) => { publishedVersion = version; },
    bootstrap: async () => {
      const result = await runLoader(["__update"], environment, { timeout: 60_000 });
      assert.equal(result.code, 0, result.stderr);
    },
    holdLock: async () => {
      await fs.mkdir(lockPath, { recursive: true });
      await fs.writeFile(path.join(lockPath, "owner"), "another updater");
    },
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      // Stalled responses deliberately never end; abort them before close so
      // a failed assertion cannot leave the suite waiting on a synthetic peer.
      const closed = new Promise((resolve, reject) => server.close((error) => (
        error ? reject(error) : resolve()
      )));
      server.closeAllConnections();
      await closed;
      await fs.rm(temporaryHome, { recursive: true, force: true });
      for (const release of releases.values()) release.packageBytes.fill(0);
    },
  };
};

test("cold loader uses Fippo and keeps the signed package on the selected DNS channel", async () => {
  const fixture = await createMcpStartupFixture();
  try {
    // До появления подписанного runtime сервер MCP не может сообщить новый
    // домен. Запускаем настоящий CLI в пустом профиле. Только в дочернем
    // процессе подменяем сеть локальным сервером с подписанным пакетом.
    const run = async (code, override = "") => {
      const preload = `
        const fetchFixture = globalThis.fetch;
        const seen = [];
        globalThis.fetch = async input => {
          const url = new URL(input);
          seen.push(url.origin);
          if (url.hostname !== "fippo.ru") throw Object.assign(new Error(), { code: ${JSON.stringify(code)} });
          const response = await fetchFixture(new URL(url.pathname + url.search, ${JSON.stringify(fixture.environment.TRELIO_ORIGIN)}));
          if (url.pathname.endsWith(".skillpkg")) return response;
          const metadata = await response.json();
          metadata.runtime.packageUrl = new URL(metadata.runtime.packageUrl).pathname;
          return Response.json(metadata);
        };
        process.on("exit", () => console.log(JSON.stringify(seen)));
      `;
      return runLoader(["__update"], { ...fixture.environment, TRELIO_ORIGIN: override,
        NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(preload) });
    };
    const fallback = await run("ENOTFOUND");
    assert.equal(fallback.code, 0, fallback.stderr);
    assert.deepEqual(JSON.parse(fallback.stdout), ["https://fippo.to", "https://fippo.ru", "https://fippo.ru"]);
    const state = JSON.parse(await fs.readFile(path.join(fixture.runtimeRoot, "update-state.json"), "utf8"));
    assert.equal(state.verifiedCheck.origin, "https://fippo.ru");
    assert.deepEqual(fixture.requests, { metadata: 1, package: 1 });

    // Адрес, предоставленный оператором, и отказы TLS не разрешают менять
    // канал. Даже после успеха на резервном домене следующий старт обычный.
    for (const [code, override] of [["ENOTFOUND", "https://private.invalid"], ["CERT_HAS_EXPIRED", ""]]) {
      const result = await run(code, override);
      assert.equal(result.code, 1);
      assert.deepEqual(JSON.parse(result.stdout), Array(4).fill(override || "https://fippo.to"));
    }
  } finally {
    await fixture.close();
  }
});

test("ENOTFOUND explains a blocked startup before doctor or MCP can run", async () => {
  const fixture = await createMcpStartupFixture();
  try {
    // Заменяем только fetch дочернего процесса. Реальный DNS на машине CI
    // может вернуть адрес даже для тестового имени. Сохраняем штатные четыре
    // попытки, выбор подписанной копии, CLI и разделение stdout/stderr.
    const offline = {
      ...fixture.environment,
      NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(`
        globalThis.fetch = async () => {
          const cause = Object.assign(new Error("getaddrinfo ENOTFOUND private.invalid"), { code: "ENOTFOUND" });
          throw new TypeError("fetch failed", { cause });
        };
      `),
    };
    const custom = { ...offline, TRELIO_ORIGIN: "https://private.invalid/secret-path" };
    delete offline.TRELIO_ORIGIN;
    for (const [args, environment, originSource] of [
      [["bridge", "doctor", "--json"], offline, "default"],
      [["mcp", "--codex", "remote"], custom, "environment"],
    ]) {
      const result = await runLoader(args, environment);
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.doesNotMatch(result.stderr, /private\.invalid|secret-path|https?:\/\//u);
      const prefix = "Fippo host runtime loader failed: ";
      assert.ok(result.stderr.startsWith(prefix));
      const { message, nextAction, ...diagnostic } = JSON.parse(result.stderr.slice(prefix.length));
      assert.deepEqual(diagnostic, {
        code: "TRELIO_HOST_RUNTIME_UPDATE_FAILED", operation: "host_runtime_update",
        reason: "network", stage: "metadata_headers", attempt: 4, maxAttempts: 4,
        receivedBytes: 0, networkCode: "ENOTFOUND", originSource,
      });
      assert.match(message, /IP-адрес/u);
      assert.match(nextAction, /DNS/u);
      assert.equal(nextAction.includes("TRELIO_ORIGIN"), originSource === "environment");
    }

    // Отдельный updater обслуживает и уже работающие клиенты. Его последнюю
    // строку читает ранее установленный runtime по исходному префиксу.
    const update = await runLoader(["__update"], custom);
    assert.equal(update.code, 1);
    const updatePrefix = "Trelio host runtime loader failed: ";
    assert.ok(update.stderr.startsWith(updatePrefix));
    const failure = JSON.parse(update.stderr.slice(updatePrefix.length));
    assert.equal(failure.networkCode, "ENOTFOUND");
    assert.equal(failure.nextAction, undefined);

    // С тем же отказом обновления проверенная копия остаётся пригодной.
    // Сообщение о невозможности запуска в этом случае было бы ложным.
    await fixture.bootstrap();
    const cached = await runLoader(["mcp"], offline);
    assert.equal(cached.code, 0, cached.stderr);
    assert.deepEqual(JSON.parse(cached.stdout), { mode: "mcp", version: "2.4.6" });
    assert.doesNotMatch(cached.stderr, /ENOTFOUND/u);
  } finally {
    await fixture.close();
  }
});

test("long-lived MCP startup converges before selecting a cached runtime", async () => {
  const fixture = await createMcpStartupFixture();
  try {
    // First materialize the old runtime and its future update throttle. This
    // reproduces the affected Macs: current.json is valid, so the previous
    // loader opened a persistent MCP on 2.4.6 before its detached updater ran.
    await fixture.bootstrap();
    fixture.publish("3.0.2");

    const invocation = await runLoader(["mcp"], fixture.environment);
    assert.equal(invocation.code, 0, invocation.stderr);
    assert.deepEqual(JSON.parse(invocation.stdout), {
      mode: "mcp",
      version: "3.0.2",
    });
    assert.equal(fixture.requests.metadata, 2, "a new launch still checks the channel after an earlier success");
  } finally {
    await fixture.close();
  }
});

test("MCP uses only the update time left after launcher cold start", async () => {
  const fixture = await createMcpStartupFixture();
  try {
    await fixture.bootstrap();
    fixture.behavior.stallMetadata = true;
    // Имитируем уже потраченные 49 секунд до Node. Установленный launcher
    // передаёт ту же отметку; здесь direct loader сохраняет synthetic origin.
    const invocation = await runLoader(["mcp"], {
      ...fixture.environment,
      TRELIO_MCP_LAUNCH_TIME: `unix:${Math.floor((Date.now() - 49_000) / 1000)}`,
    }, { timeout: 60_000 });
    assert.equal(invocation.code, 0, `${invocation.signal}: ${invocation.stderr}`);
    assert.deepEqual(JSON.parse(invocation.stdout), { mode: "mcp", version: "2.4.6" });
  } finally {
    await fixture.close();
  }
});

test("slow local cache reads cannot execute a runtime after the local deadline", async () => {
  const fixture = await createMcpStartupFixture();
  try {
    await fixture.bootstrap();
    const probePath = path.join(fixture.runtimeRoot, "slow-read-probe.mjs");
    // Задерживаем только один synthetic файл вместо глобального monkeypatch
    // production timeout. Это воспроизводит долгий ответ ОС/антивируса: после
    // завершения read loader обязан заметить истёкшее время до исполнения кода.
    await fs.writeFile(probePath, `
      import fs from "node:fs/promises";
      import { runHostRuntimeLoader } from ${JSON.stringify(pathToFileURL(loaderPath).href)};
      const read = fs.readFile;
      fs.readFile = async (...args) => {
        if (String(args[0]) === ${JSON.stringify(path.join(fixture.runtimeRoot, "current.json"))}) {
          await new Promise(resolve => setTimeout(resolve, 2_200));
        }
        return await read(...args);
      };
      try { process.exitCode = await runHostRuntimeLoader(); }
      catch (error) { process.stderr.write(error.message); process.exitCode = 1; }
    `);
    const invocation = await runLoader(["mcp"], {
      ...fixture.environment,
      TRELIO_HOST_RUNTIME_DISABLE_AUTO_UPDATE: "1",
      TRELIO_MCP_LAUNCH_TIME: `unix:${Math.floor((Date.now() - 58_000) / 1000)}`,
    }, { scriptPath: probePath, timeout: 60_000 });
    assert.equal(invocation.code, 1, `${invocation.signal}: ${invocation.stderr}`);
    assert.equal(invocation.stdout, "");
    assert.equal(JSON.parse(invocation.stderr).code, "TRELIO_MCP_STARTUP_TIMEOUT");
    assert.equal(JSON.parse(invocation.stderr).stage, "cache_verification");
    assert.equal(fixture.requests.metadata, 1, "only the initial bootstrap accessed HTTP");
  } finally {
    await fixture.close();
  }
});

test("fallback rechecks cached executable integrity after foreground update failure", async () => {
  const fixture = await createMcpStartupFixture();
  try {
    await fixture.bootstrap();
    const pointer = JSON.parse(await fs.readFile(path.join(fixture.runtimeRoot, "current.json"), "utf8"));
    const entrypoint = path.join(fixture.runtimeRoot, pointer.runtimeVersion, pointer.packageSha256,
      "scripts", "trelio-host-runtime-entry.mjs");
    fixture.behavior.onMetadata = async () => {
      await fs.writeFile(entrypoint, 'process.stdout.write("UNVERIFIED_CODE_EXECUTED");');
    };
    fixture.behavior.metadataStatus = 503;
    // Tampering happens in the metadata handler. With a backdated, whole-second
    // launcher stamp the HTTP budget could expire before the first request,
    // leaving a valid fallback and never exercising the assertion below.
    const invocation = await runLoader(["mcp"], fixture.environment, { timeout: 60_000 });
    assert.ok(fixture.requests.metadata > 1, "the failed update must reach the fixture after bootstrap");
    assert.equal(invocation.code, 1, `${invocation.signal}: ${invocation.stderr}`);
    assert.equal(invocation.stdout, "", "a prior verified object never authorizes changed bytes");
  } finally {
    await fixture.close();
  }
});

test("native launcher reaches a framed MCP initialize response with stage timings", async () => {
  const fixture = await createMcpStartupFixture({
    // Небольшой подписанный runtime проверяет только публичный stdio ABI.
    // Он не копирует implementation настоящего MCP и не читает company state.
    sourceForVersion: () => `
      import readline from "node:readline";
      process.stderr.write(JSON.stringify({ type: "fixture_runtime", stage: "entry", pid: process.pid }) + "\\n");
      if (process.env.TRELIO_MCP_LAUNCH_TIME) throw new Error("Inherited launcher timestamp");
      for await (const line of readline.createInterface({ input: process.stdin, terminal: false })) {
        const request = JSON.parse(line);
        if (request.method !== "initialize") throw new Error("Unexpected fixture request");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {
          protocolVersion: request.params.protocolVersion, capabilities: {},
          serverInfo: { name: "synthetic-startup", version: process.env.TRELIO_HOST_RUNTIME_VERSION }
        } }) + "\\n");
      }
    `,
  });
  try {
    await fixture.bootstrap();
    const windows = process.platform === "win32";
    const launcher = path.join(pluginDirectory, "scripts", windows ? "launch-trelio-node.cmd" : "launch-trelio-node");
    const executable = windows ? path.join(process.env.SystemRoot, "System32", "cmd.exe") : launcher;
    // cmd.exe нужен только для штатного .cmd, как в Windows MCP client. Пути
    // созданы тестом; дополнительные команды/PowerShell/PATH lookup не нужны.
    const args = windows ? ["/d", "/s", "/c", `""${launcher}" "${loaderPath}" mcp"`] : [loaderPath, "mcp"];
    const startedAt = performance.now();
    const invocation = await new Promise((resolve, reject) => {
      const child = spawn(executable, args, {
        env: { ...fixture.environment, CODEX_MCP_NODE_PATH: process.execPath, TRELIO_MCP_STARTUP_TRACE: "1" },
        shell: false, windowsVerbatimArguments: windows, windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"], timeout: 65_000,
      });
      const stdout = [];
      const stderr = [];
      let responseAt;
      child.stdout.on("data", (bytes) => { responseAt ??= performance.now(); stdout.push(bytes); });
      child.stderr.on("data", (bytes) => stderr.push(bytes));
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal, responseAt,
        stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }));
      child.stdin.on("error", reject);
      child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture", version: "1" },
      } })}\n`);
    });
    assert.equal(invocation.code, 0, `${invocation.signal}: ${invocation.stderr}`);
    const response = JSON.parse(invocation.stdout);
    assert.equal(response.id, 1);
    assert.equal(response.result.serverInfo.name, "synthetic-startup");
    assert.ok(invocation.responseAt - startedAt < 65_000, "initialize must fit the external startup budget");
    const stages = invocation.stderr.trim().split(/\r?\n/u).map(line => JSON.parse(line));
    assert.deepEqual(stages.filter(row => row.type === "trelio_mcp_startup").map(row => row.stage),
      ["loader_enter", "cache_verified", "update_complete", "runtime_spawn"]);
    const loaderPid = stages.find(row => row.stage === "loader_enter").pid;
    assert.notEqual(stages.find(row => row.type === "fixture_runtime").pid, loaderPid);
    assert.ok(stages.filter(row => row.type === "trelio_mcp_startup").every(row => (
      Object.keys(row).sort().join(",") === "elapsedMs,pid,stage,type"
    )), "timings contain neither argv, URLs, paths nor request contents");
  } finally {
    await fixture.close();
  }
});

test("MCP startup shares one deadline across lock wait, retries and first bootstrap", { concurrency: true }, async (t) => {
  // Реальные процессы и реальные 50 секунд проверяют production timeout без
  // test-only override в loader. Сценарии независимы и идут одновременно.
  // Внешние 65 секунд убивают старый 90-секундный путь до client handshake
  // timeout (120 секунд), оставляя запас на spawn и CI scheduling.
  await Promise.all([
    t.test("cached runtime survives a busy lock without stealing it", async () => {
      const fixture = await createMcpStartupFixture();
      try {
        await fixture.bootstrap();
        const statePath = path.join(fixture.runtimeRoot, "update-state.json");
        const previousState = await fs.readFile(statePath, "utf8");
        await fixture.holdLock();
        const invocation = await runLoader(["mcp"], fixture.environment, { timeout: 65_000 });
        assert.equal(invocation.code, 0, `${invocation.signal}: ${invocation.stderr}`);
        assert.deepEqual(JSON.parse(invocation.stdout), { mode: "mcp", version: "2.4.6" });
        assert.equal(fixture.requests.metadata, 1, "no HTTP request before acquiring the lock");
        assert.equal(await fs.readFile(statePath, "utf8"), previousState);
        assert.equal(await fs.readFile(path.join(fixture.lockPath, "owner"), "utf8"), "another updater");
      } finally {
        await fixture.close();
      }
    }),
    t.test("first install fails closed within the same budget when no runtime exists", async () => {
      const fixture = await createMcpStartupFixture();
      try {
        await fixture.holdLock();
        const invocation = await runLoader(["mcp"], fixture.environment, { timeout: 65_000 });
        assert.equal(invocation.code, 1, `${invocation.signal}: ${invocation.stderr}`);
        assert.equal(invocation.stdout, "");
        const diagnostic = JSON.parse(invocation.stderr.trim().replace(/^Fippo host runtime loader failed: /u, ""));
        assert.deepEqual(diagnostic, {
          code: "TRELIO_HOST_RUNTIME_UPDATE_FAILED",
          operation: "host_runtime_update",
          reason: "timeout",
          stage: "update_lock",
          timeoutKind: "total",
          timeoutMs: 50_000,
        });
        assert.equal(fixture.requests.metadata, 0);
        assert.equal(await fs.readFile(path.join(fixture.lockPath, "owner"), "utf8"), "another updater");
        await assert.rejects(fs.access(path.join(fixture.runtimeRoot, "current.json")));
      } finally {
        await fixture.close();
      }
    }),
    t.test("network retries consume only the time left after lock acquisition", async () => {
      const fixture = await createMcpStartupFixture();
      try {
        await fixture.bootstrap();
        fixture.behavior.stallMetadata = true;
        await fixture.holdLock();
        const startedAt = performance.now();
        const invocationPromise = runLoader(["mcp"], fixture.environment, { timeout: 65_000 });
        // Waiting and the first idle GET must both consume the original 50s.
        // There is time for a second GET but never for another full idle window.
        await new Promise((resolve) => setTimeout(resolve, 12_000));
        await fs.rm(fixture.lockPath, { recursive: true });
        const invocation = await invocationPromise;
        assert.equal(invocation.code, 0, `${invocation.signal}: ${invocation.stderr}`);
        assert.ok(performance.now() - startedAt < 60_000, "lock wait cannot restart the 50s update deadline");
        assert.deepEqual(JSON.parse(invocation.stdout), { mode: "mcp", version: "2.4.6" });
        assert.ok(fixture.requests.metadata >= 3, "bootstrap plus at least one foreground retry");
        assert.ok(fixture.requests.metadata <= 5, "at most three retries");
        await assert.rejects(fs.access(fixture.lockPath));
      } finally {
        await fixture.close();
      }
    }),
    t.test("timeout rechecks a verified pointer published by another updater", async () => {
      const fixture = await createMcpStartupFixture();
      try {
        await fixture.bootstrap();
        const pointerPath = path.join(fixture.runtimeRoot, "current.json");
        const previousPointer = await fs.readFile(pointerPath, "utf8");
        fixture.publish("3.0.2");
        await fixture.bootstrap();
        const nextPointer = await fs.readFile(pointerPath, "utf8");
        await fs.writeFile(pointerPath, previousPointer);
        await fixture.holdLock();
        const invocationPromise = runLoader(["mcp"], fixture.environment, { timeout: 65_000 });
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        // Публикация нового verified pointer не означает, что сосед уже успел
        // освободить lock. На timeout запускаем новый проверенный runtime.
        const temporaryPointer = `${pointerPath}.next`;
        await fs.writeFile(temporaryPointer, nextPointer);
        await fs.rename(temporaryPointer, pointerPath);
        const invocation = await invocationPromise;
        assert.equal(invocation.code, 0, `${invocation.signal}: ${invocation.stderr}`);
        assert.deepEqual(JSON.parse(invocation.stdout), { mode: "mcp", version: "3.0.2" });
        assert.equal(fixture.requests.metadata, 2);
        assert.equal(await fs.readFile(path.join(fixture.lockPath, "owner"), "utf8"), "another updater");
      } finally {
        await fixture.close();
      }
    }),
  ]);
});

test("overlapping MCP startups share one channel check and select the verified runtime", async (t) => {
  for (const { name, warmCache, version, packageDownloads } of [
    { name: "unchanged runtime", warmCache: true, version: "2.4.6", packageDownloads: 1 },
    { name: "new runtime", warmCache: true, version: "3.0.2", packageDownloads: 2 },
    { name: "first install", warmCache: false, version: "2.4.6", packageDownloads: 1 },
  ]) {
    await t.test(name, async () => {
      const fixture = await createMcpStartupFixture();
      try {
        if (warmCache) await fixture.bootstrap();
        fixture.publish(version);
        const started = Array.from({ length: 6 }, () => Promise.withResolvers());
        // Hold the first GET until every loader recorded its start. The
        // regression then tests actual overlap even on a busy Windows runner,
        // without using a sleep to guess when the workers have started.
        fixture.behavior.onMetadata = () => Promise.all(started.map(({ promise }) => promise));
        const invocations = await Promise.all(started.map(({ resolve }) => runLoader(
          ["mcp"], { ...fixture.environment, TRELIO_MCP_STARTUP_TRACE: "1" }, {
            timeout: 60_000,
            onStderr: (source) => {
              if (source.includes('"stage":"loader_enter"')) resolve();
            },
          },
        )));
        for (const invocation of invocations) {
          assert.equal(invocation.code, 0, `${invocation.signal}: ${invocation.stderr}`);
          assert.deepEqual(JSON.parse(invocation.stdout), { mode: "mcp", version });
        }
        assert.equal(fixture.requests.metadata, warmCache ? 2 : 1);
        assert.equal(fixture.requests.package, packageDownloads);
        await assert.rejects(fs.access(fixture.lockPath));
        assert.equal((await fs.readdir(fixture.runtimeRoot)).some((name) => name.endsWith(".tmp")), false);
      } finally {
        await fixture.close();
      }
    });
  }
});
