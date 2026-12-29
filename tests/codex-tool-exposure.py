"""Exercise the real Codex plugin/reload/model-request boundary in isolation.

Both HTTP peers are loopback fixtures. No user config, model catalogue, OAuth,
hooks or Trelio content is loaded. The fixture executes Code Mode on a real
client and observes MCP calls, current-turn metadata, and model/App outputs.
Run with --codex-bin pointing to an explicitly selected Codex executable.
"""

import argparse
import http.server
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import tempfile
import threading
import time
import unittest


REPOSITORY = Path(__file__).resolve().parents[1]
MANIFEST = REPOSITORY / "plugins/trelio-agent-workspaces/.codex-plugin/plugin.json"
REMOTE_SERVER = "trelio-runtime"
LOCAL_SERVER = "trelio-runtime-local"
NAMESPACES = {REMOTE_SERVER: "mcp__trelio_runtime", LOCAL_SERVER: "mcp__trelio_runtime_local"}


# Use distinct markers in the short hint, long instructions and each
# definition. Counting top-level namespaces alone misses eager schemas
# embedded inside functions.exec, even on Responses Lite.
HINT = "Fippo personal and work context. Search and save. Load get_fippo_guide."
BODY = "fixture_full_rules_end"
SCHEMA = "fixture_eager_schema_"
CATALOG_SIZE = {REMOTE_SERVER: 212, LOCAL_SERVER: 19}


def synthetic_model(lite):
    # These are public ModelInfo protocol fields, not a copied user's model
    # record. CodeModeOnly is essential: direct-mode models hide this defect.
    return {
        "slug": "fixture", "display_name": "Fixture", "description": None,
        "supported_reasoning_levels": [{"effort": "high", "description": "Fixture"}],
        "default_reasoning_level": "high", "shell_type": "unified_exec",
        "visibility": "list", "supported_in_api": True, "priority": 0,
        "support_verbosity": False, "experimental_supported_tools": [],
        "truncation_policy": {"mode": "tokens", "limit": 10000},
        "context_window": 100000, "tool_mode": "code_mode_only",
        "supports_search_tool": True, "use_responses_lite": lite,
        "model_messages": {"instructions_template": "Synthetic protocol test."},
    }


class Peer(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, status, obj):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.reply(405, {})

    def do_DELETE(self):
        self.reply(200, {})

    def do_POST(self):
        obj = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or "{}")
        fixture = self.server.fixture
        if self.path.startswith("/mcp/"):
            server_name = self.path.removeprefix("/mcp/")
            method = obj.get("method")
            result = {}
            if method == "initialize":
                if server_name == LOCAL_SERVER and fixture.slow_catalog_seconds is not None:
                    time.sleep(fixture.slow_catalog_seconds)
                result = {"protocolVersion": "2025-03-26", "capabilities": {"tools": {}, "resources": {}},
                          "serverInfo": {"name": server_name, "version": "1"}}
                if fixture.large_catalog:
                    result["instructions"] = HINT + " details" * 600 + BODY
            elif method == "tools/list":
                fixture.list_counts[server_name] += 1
                if fixture.list_counts[server_name] == 1 and not fixture.large_catalog:
                    # The first client exceeds its startup budget. A later
                    # successful client must repopulate the same thread.
                    if fixture.slow_catalog_seconds is None:
                        time.sleep(3)
                        return
                    if server_name == REMOTE_SERVER:
                        time.sleep(fixture.slow_catalog_seconds)
                result = {"tools": [{"name": "read_probe", "description": "Synthetic read only.",
                                     "inputSchema": {"type": "object", "properties": {}},
                                     "annotations": {"readOnlyHint": True, "openWorldHint": False},
                                     "_meta": {"ui": {"resourceUri": "ui://fixture/card",
                                                      "visibility": ["model", "app"]}}}]}
                if fixture.large_catalog:
                    for index in range(1, CATALOG_SIZE[server_name]):
                        name = "get_fippo_guide" if server_name == REMOTE_SERVER and index == 1 else f"lookup_{index}"
                        result["tools"].append({"name": name, "description": SCHEMA + server_name + str(index)
                            + " documentation" * 100, "inputSchema": {"type": "object", "properties": {}}})
            elif method == "tools/call":
                fixture.calls.append((server_name, obj["params"].get("_meta", {})))
                result = {"content": [{"type": "text", "text": "READ_ACCEPTED_" + server_name}],
                          "_meta": {"fixturePrivateAppData": "PRIVATE_APP_SENTINEL"}}
            elif method == "resources/list":
                result = {"resources": [{"uri": "ui://fixture/card", "name": "Fixture card",
                                         "mimeType": "text/html;profile=mcp-app"}]}
            elif method == "resources/read":
                result = {"contents": [{"uri": "ui://fixture/card", "mimeType": "text/html;profile=mcp-app",
                                        "text": "<p>Fixture card</p>"}]}
            if "id" not in obj:
                self.reply(202, {})
            else:
                self.reply(200, {"jsonrpc": "2.0", "id": obj["id"], "result": result})
            return
        if self.path.endswith("/responses"):
            # Responses Lite delivers schemas in an additional_tools item,
            # whereas the ordinary protocol uses top-level tools. Discard
            # all message bodies; retain only the structural evidence needed.
            # Newer clients may send built-ins in top-level tools and MCP
            # namespaces in additional_tools in the same request. Inspect both
            # structural surfaces: an `or` silently discarded the second one
            # and falsely reported missing MCP schemas in Responses Lite.
            specs = [*(obj.get("tools") or []), *(tool for item in obj.get("input", [])
                      if item.get("type") == "additional_tools" for tool in item.get("tools", []))]
            fixture.captured.append({
                spec.get("name"): {tool.get("name") for tool in spec.get("tools", [])}
                for spec in specs if spec.get("type") == "namespace"
            })
            if fixture.large_catalog:
                # The fixture uses isolated homes and synthetic traffic. Retain
                # only counts, never prompt text or user settings.
                wire = json.dumps(obj)
                fixture.exposure.append((wire.count(HINT), wire.count(BODY), wire.count(SCHEMA)))
            index = len(fixture.captured)
            response_id = f"resp_fixture_{index}"
            item = {"id": f"msg_fixture_{index}", "type": "message", "role": "assistant",
                    "content": [{"type": "output_text", "text": "Fixture complete."}], "phase": "final"}
            # Schedule one synthetic model action per turn. MCP results must
            # come back through exec, with App-only result metadata filtered.
            if fixture.dispatch:
                fixture.dispatch = False
                script = "for (const name of " + json.dumps(list(NAMESPACES.values())) + (
                    ') { const tool = name + "__read_probe"; '
                    'if (ALL_TOOLS.some(candidate => candidate.name === tool)) '
                    'text(await tools[tool]({})); }')
                item = {"id": f"ct_fixture_{index}", "type": "custom_tool_call",
                        "namespace": "functions", "name": "exec", "call_id": f"probe_{index}",
                        "input": script, "status": "completed"}
            for value in obj.get("input", []):
                if value.get("type") == "custom_tool_call_output":
                    fixture.model_outputs.append(json.dumps(value.get("output")))
            events = [
                {"type": "response.created", "response": {"id": response_id, "status": "in_progress", "output": []}},
                {"type": "response.output_item.added", "output_index": 0, "item": item},
                {"type": "response.output_item.done", "output_index": 0, "item": item},
                {"type": "response.completed", "response": {"id": response_id, "status": "completed", "output": [item],
                 "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}}},
            ]
            data = "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        self.reply(404, {})


class Fixture:
    def initialize(self, root, binary, lite, startup_timeout_override=1):
        # None tests the distributed deadlines with a local handshake and a
        # remote catalog past the old 30 s boundary. Other exposure cases
        # retain their deliberately tiny 1 s budget and failed first client.
        self.slow_catalog_seconds = 31 if startup_timeout_override is None else None
        self.root = root
        self.captured = []
        self.exposure = []
        self.large_catalog = False
        self.calls = []
        self.model_outputs = []
        self.dispatch = False
        self.list_counts = dict.fromkeys(NAMESPACES, 0)
        self.messages = queue.Queue()
        self.pending_events = []
        self.sequence = 0
        self.proc = None
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Peer)
        self.server.daemon_threads = True
        self.server.fixture = self
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        for name in ("home", "codex", "cwd"):
            (root / name).mkdir()
        # Allowlist environment so an unrelated credential or endpoint cannot
        # reach the client. HOME and CODEX_HOME are private temporary roots.
        self.env = {key: os.environ[key] for key in ("PATH", "SystemRoot", "WINDIR", "PATHEXT", "TEMP", "TMP")
                    if key in os.environ}
        self.env.update(HOME=str(root / "home"), USERPROFILE=str(root / "home"), CODEX_HOME=str(root / "codex"))
        self.binary = binary
        (root / "catalog.json").write_text(json.dumps({"models": [synthetic_model(lite)]}))
        self.config = root / "codex/config.toml"
        self.config.write_text(f'''model="fixture"
model_reasoning_effort="high"
model_provider="fixture"
model_catalog_json={json.dumps(str(root / "catalog.json"))}
[model_providers.fixture]
name="Loopback fixture"
base_url="http://127.0.0.1:{self.server.server_port}/v1"
wire_api="responses"
requires_openai_auth=false
[features]
apps=true
plugins=true
[features.code_mode]
enabled=true
direct_only_tool_namespaces=[]
''')
        market = root / "marketplace"
        plugin = market / "plugin"
        (market / ".agents/plugins").mkdir(parents=True)
        (plugin / ".codex-plugin").mkdir(parents=True)
        (market / ".agents/plugins/marketplace.json").write_text(json.dumps({"name": "fixture-market", "plugins": [
            {"name": "fixture", "source": {"source": "local", "path": "./plugin"}}]}))
        registrations = {}
        declaration = json.loads(MANIFEST.read_text())["mcpServers"]
        for name in NAMESPACES:
            registrations[name] = {"url": f"http://127.0.0.1:{self.server.server_port}/mcp/{name}"}
            if startup_timeout_override is not None:
                registrations[name]["startup_timeout_sec"] = startup_timeout_override
            elif "startup_timeout_sec" in declaration[name]:
                registrations[name]["startup_timeout_sec"] = declaration[name]["startup_timeout_sec"]
            registrations[name]["omit_tools_from"] = declaration[name]["omit_tools_from"]
        (plugin / ".codex-plugin/plugin.json").write_text(json.dumps({
            "name": "fixture", "version": "1.0.0", "description": "Isolated protocol fixture",
            "mcpServers": registrations}))
        for args in (["plugin", "marketplace", "add", str(market), "--json"],
                     ["plugin", "add", "fixture@fixture-market", "--json"]):
            result = subprocess.run([binary, *args], env=self.env, cwd=root / "cwd", capture_output=True, timeout=30)
            if result.returncode:
                raise AssertionError("Isolated plugin setup failed: " + result.stderr.decode(errors="replace"))

    def start(self, *, ephemeral=True):
        self.proc = subprocess.Popen([self.binary, "app-server", "--listen", "stdio://"],
                                     cwd=self.root / "cwd", env=self.env, text=True, bufsize=1,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        def read():
            for line in self.proc.stdout:
                self.messages.put(json.loads(line))
        threading.Thread(target=read, daemon=True).start()
        self.request("initialize", {"clientInfo": {"name": "schema_fixture", "version": "1"},
                                    "capabilities": {"experimentalApi": True}})
        self.send({"method": "initialized"})
        return self.start_thread(ephemeral=ephemeral)

    def start_thread(self, *, ephemeral):
        return self.request("thread/start", {"cwd": str(self.root / "cwd"), "ephemeral": ephemeral,
                                             "approvalPolicy": "never", "sandbox": "read-only",
                                             "model": "fixture", "modelProvider": "fixture"})["thread"]["id"]

    def send(self, message):
        self.proc.stdin.write(json.dumps(message) + "\n")
        self.proc.stdin.flush()

    def request(self, method, params=None):
        self.sequence += 1
        self.send({"id": self.sequence, "method": method, "params": params or {}})
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            message = self.messages.get(timeout=max(.1, deadline - time.monotonic()))
            if message.get("id") == self.sequence:
                if "error" in message:
                    raise AssertionError(message["error"])
                return message["result"]
            self.pending_events.append(message)
        raise AssertionError("App Server request timed out")

    def turn(self, thread):
        result = self.request("turn/start", {"threadId": thread, "input": [
            {"type": "text", "text": "Synthetic schema probe", "text_elements": []}]})
        turn_id = result["turn"]["id"]
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            message = self.pending_events.pop(0) if self.pending_events else self.messages.get(
                timeout=max(.1, deadline - time.monotonic()))
            if message.get("method") == "turn/completed" and message["params"]["turn"]["id"] == turn_id:
                assert message["params"]["turn"]["status"] == "completed", message
                return turn_id
        raise AssertionError("Synthetic turn timed out")

    def reconnect(self, thread):
        config = self.config.read_text()
        assert re.search(r"enabled\s*=\s*true", config), "CLI must have installed the fixture plugin"
        self.config.write_text(re.sub(r"enabled\s*=\s*true", "enabled = false", config))
        self.request("config/mcpServer/reload")
        for name in NAMESPACES:
            self.request("mcpServerStatus/list", {"threadId": thread, "serverName": name, "detail": "toolsAndAuthOnly"})
        self.config.write_text(config)
        self.request("config/mcpServer/reload")
        for name in NAMESPACES:
            status = self.request("mcpServerStatus/list", {"threadId": thread, "serverName": name, "detail": "toolsAndAuthOnly"})
            entry = next(item for item in status["data"] if item["name"] == name)
            expected = CATALOG_SIZE[name] if self.large_catalog else 1
            assert len(entry["tools"]) == expected and not entry.get("toolsError"), name

    def close(self):
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
            self.proc.stdin.close()
            self.proc.stdout.close()
        self.server.shutdown()
        self.server.server_close()


class ExposureTests(unittest.TestCase):
    def test_shipped_deadlines_survive_handshake_and_catalog_after_thirty_seconds(self):
        with tempfile.TemporaryDirectory(prefix="trelio-codex-startup-") as directory:
            fixture = None
            try:
                fixture = Fixture()
                fixture.initialize(Path(directory), CODEX_BINARY, False, startup_timeout_override=None)
                # Wait for optional startup in this synthetic turn. This is a
                # fixture timing choice, never a mutation of user settings.
                fixture.config.write_text("mcp_optional_startup_grace_ms=0\n" + fixture.config.read_text())
                for name in NAMESPACES:
                    current = subprocess.run([CODEX_BINARY, "mcp", "get", name, "--json"],
                                             env=fixture.env, cwd=fixture.root / "cwd", capture_output=True, timeout=15)
                    self.assertEqual(current.returncode, 0)
                    self.assertEqual(json.loads(current.stdout)["startup_timeout_sec"], 120)
                self.assertNotIn("startup_timeout_sec", fixture.config.read_text())
                thread = fixture.start()
                fixture.turn(thread)
                self.assertEqual(fixture.list_counts, dict.fromkeys(NAMESPACES, 1))
                self.assertTrue(set(NAMESPACES.values()).isdisjoint(fixture.captured[-1]))
                fixture.dispatch = True
                fixture.turn(thread)
                self.assertEqual({name for name, _ in fixture.calls}, set(NAMESPACES))
            finally:
                if fixture:
                    fixture.close()

    def test_deferred_context_keeps_the_entry_point_and_code_mode_after_reload(self):
        for lite in (False, True):
            with self.subTest(responses_lite=lite), tempfile.TemporaryDirectory(
                    prefix="fippo-codex-hybrid-") as directory:
                fixture = Fixture()
                try:
                    fixture.initialize(Path(directory), CODEX_BINARY, lite)
                    fixture.large_catalog = True
                    # No intentional timeout here. Exercise a cold start with
                    # both servers and then a reload in the very same chat.
                    thread = fixture.start()
                    fixture.turn(thread)
                    self.assertEqual(fixture.exposure[-1], (2, 0, 0))
                    fixture.reconnect(thread)
                    fixture.dispatch = True
                    fixture.turn(thread)
                    self.assertEqual({name for name, _ in fixture.calls}, set(NAMESPACES))
                    self.assertTrue(all(full == 0 and schemas == 0 for _, full, schemas in fixture.exposure))
                finally:
                    fixture.close()

    def test_same_thread_after_startup_timeout(self):
        for lite in (False, True):
            with self.subTest(responses_lite=lite), tempfile.TemporaryDirectory(
                    prefix="trelio-codex-exposure-") as directory:
                fixture = Fixture()
                try:
                    fixture.initialize(Path(directory), CODEX_BINARY, lite)
                    # Два чата одного клиента, одинаковые папка, модель и режим
                    # доступа. Только у второго чтение каталога превышает
                    # тестовый срок. Первый сохраняет свои живые подключения.
                    fixture.slow_catalog_seconds = 0
                    neighbor = fixture.start(ephemeral=False)
                    fixture.turn(neighbor)
                    fixture.list_counts = dict.fromkeys(NAMESPACES, 0)
                    fixture.slow_catalog_seconds = None
                    thread = fixture.start_thread(ephemeral=False)
                    fixture.dispatch = True
                    failed_turn_id = fixture.turn(thread)
                    self.assertTrue(set(NAMESPACES.values()).isdisjoint(fixture.captured[-1]))
                    self.assertEqual(fixture.calls, [])
                    fixture.dispatch = True
                    fixture.turn(neighbor)
                    self.assertEqual({name for name, _ in fixture.calls}, set(NAMESPACES))
                    fixture.calls.clear()
                    fixture.model_outputs.clear()
                    fixture.reconnect(thread)
                    fixture.dispatch = True
                    turn_id = fixture.turn(thread)
                    self.assertEqual({name for name, _ in fixture.calls}, set(NAMESPACES))
                    for _, metadata in fixture.calls:
                        self.assertEqual(metadata.get("threadId"), thread)
                        turn = metadata["x-codex-turn-metadata"]
                        self.assertEqual(turn["turn_id"], turn_id)
                        self.assertEqual(turn["model"], "fixture")
                        self.assertEqual(turn["reasoning_effort"], "high")
                    output = "".join(fixture.model_outputs)
                    for name in NAMESPACES:
                        self.assertIn("READ_ACCEPTED_" + name, output)
                    self.assertNotIn("PRIVATE_APP_SENTINEL", output)
                    detail = fixture.request("thread/read", {"threadId": thread, "includeTurns": True})
                    # Клиент может сохранить попытку до перезагрузки как
                    # failed, хотя HTTP-вызова не было. Проверяем доставку
                    # карточки только для реальных вызовов восстановленного хода.
                    def calls_for(target):
                        return [item for turn in detail["thread"]["turns"] if turn["id"] == target
                                for item in turn["items"] if item["type"] == "mcpToolCall"]
                    self.assertTrue(all(call["status"] == "failed" for call in calls_for(failed_turn_id)))
                    calls = calls_for(turn_id)
                    self.assertEqual({call["server"] for call in calls}, set(NAMESPACES))
                    for call in calls:
                        self.assertEqual(call["mcpAppResourceUri"], "ui://fixture/card")
                        self.assertEqual(call["result"]["_meta"]["fixturePrivateAppData"], "PRIVATE_APP_SENTINEL")
                finally:
                    fixture.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--codex-bin", required=True)
    arguments = parser.parse_args()
    CODEX_BINARY = str(Path(arguments.codex_bin).absolute())
    unittest.main(argv=[__file__], verbosity=2)
