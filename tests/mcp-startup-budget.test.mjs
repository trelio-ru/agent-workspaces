import assert from "node:assert/strict";
import test from "node:test";
import {
  createMcpStartupBudget,
  MCP_LOCAL_STARTUP_TIMEOUT_MS,
  MCP_UPDATE_TIMEOUT_MS,
} from "../plugins/trelio-agent-workspaces/scripts/trelio-mcp-startup-budget.mjs";

test("MCP budget counts Node bootstrap/imports before the loader handler", () => {
  let time = new Date(2026, 0, 2, 12).getTime();
  const budget = createMcpStartupBudget({ environment: {}, now: () => time, uptimeMs: 12_000 });
  assert.equal(budget.updateDeadline - time, 38_000);
  assert.equal(budget.deadline - time, 48_000);
  time = budget.deadline;
  assert.throws(() => budget.check("runtime_spawn"), (error) => {
    assert.deepEqual(error.diagnostic, {
      code: "TRELIO_MCP_STARTUP_TIMEOUT", operation: "mcp_startup",
      stage: "runtime_spawn", timeoutKind: "total", timeoutMs: 60_000,
    });
    return true;
  });
});

test("launcher timestamp consumes the existing budget and never adds time", () => {
  const time = new Date(2026, 0, 2, 12).getTime();
  const create = (stamp) => createMcpStartupBudget({
    environment: { TRELIO_MCP_LAUNCH_TIME: stamp }, now: () => time, uptimeMs: 2_000,
  });
  const spent = create(`unix:${(time - 19_000) / 1000}`);
  assert.equal(spent.updateDeadline - time, 31_000);
  assert.equal(spent.deadline - time, 41_000);
  for (const stamp of ["invalid", "unix:0", `unix:${time / 1000 + 100}`, "win-time:25:00:00.00"]) {
    const budget = create(stamp);
    assert.equal(budget.updateDeadline, time - 2_000 + MCP_UPDATE_TIMEOUT_MS);
    assert.equal(budget.deadline, time - 2_000 + MCP_LOCAL_STARTUP_TIMEOUT_MS);
  }
});

test("Windows builtin TIME supports locale decimal separator and midnight", () => {
  const time = new Date(2026, 0, 3, 0, 0, 5, 120).getTime();
  for (const stamp of ["win-time:23:59:55.12", "win-time:23:59:55,12"]) {
    const budget = createMcpStartupBudget({
      environment: { TRELIO_MCP_LAUNCH_TIME: stamp }, now: () => time, uptimeMs: 1_000,
    });
    assert.equal(budget.updateDeadline - time, 40_000);
    assert.equal(budget.deadline - time, 50_000);
  }
  const morning = new Date(2026, 0, 3, 9, 0, 5, 120).getTime();
  const padded = createMcpStartupBudget({
    environment: { TRELIO_MCP_LAUNCH_TIME: "win-time: 9:00:00.12" },
    now: () => morning, uptimeMs: 1_000,
  });
  assert.equal(padded.updateDeadline - morning, 45_000);
});

test("client clocks cover the loader, catalogue and current hook definitions", async () => {
  // The client arms its timer before the signed package can change anything.
  // Keep the pinned Codex hook companion separate from the current shell.
  const { readFile } = await import("node:fs/promises");
  const base = new URL("../plugins/trelio-agent-workspaces/", import.meta.url);
  const json = async name => JSON.parse(await readFile(new URL(name, base), "utf8"));
  const { mcpServers } = await json(".codex-plugin/plugin.json");
  const { hooks } = await json("hooks/hooks.json");
  const { REQUEST_IDLE_TIMEOUT_MS } = await import("../plugins/trelio-agent-workspaces/scripts/trelio-host-runtime-download.mjs");
  assert.ok(REQUEST_IDLE_TIMEOUT_MS >= 30_000 && MCP_UPDATE_TIMEOUT_MS > REQUEST_IDLE_TIMEOUT_MS);
  assert.ok(MCP_LOCAL_STARTUP_TIMEOUT_MS > MCP_UPDATE_TIMEOUT_MS);
  for (const server of Object.values(mcpServers)) {
    assert.ok(server.startup_timeout_sec * 1000 >= MCP_LOCAL_STARTUP_TIMEOUT_MS + 45_000);
  }
  assert.equal(hooks.SessionStart[0].hooks[0].timeout, 60);
  assert.equal(hooks.PreToolUse[0].hooks[0].timeout, 120);
  assert.equal(hooks.SessionEnd[0].hooks[0].timeout, 3);
});
