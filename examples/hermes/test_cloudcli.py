"""Run with python3 -B -m unittest discover -s examples/hermes."""

import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from cloudcli import register


class Agent(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.headers.get("X-API-Key") != "fixture":
            return self.send_error(401)
        if self.path == "/redirect/api/agent/capabilities":
            self.send_response(302)
            self.send_header("Location", "/base/api/agent/capabilities")
            self.end_headers()
            return
        if self.path == "/base/api/agent/capabilities":
            response = {
                "permissionModes": {
                    "claude": ["plan", "default"],
                    "codex": ["acceptEdits"],
                    "cursor": ["bypassPermissions"],
                    "opencode": ["default"],
                },
                "sessionStatus": True,
            }
        elif self.path == "/base/api/agent/sessions/app-1":
            response = {"processing": not self.server.release.is_set()}
        else:
            return self.send_error(404)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(response).encode())

    def do_POST(self):
        if self.path != "/base/api/agent" or self.headers.get("X-API-Key") != "fixture":
            return self.send_error(401)
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.posts.append(request)
        if request["message"] == "busy":
            return self.send_error(409)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def emit(**event):
            self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")

        emit(type="session-id", sessionId="app-1")
        self.server.release.wait(timeout=5)
        emit(kind="text", role="user", content="ignore")
        emit(kind="stream_delta", content="hello ")
        emit(kind="stream_delta", content="세계")
        if request["provider"] != "cursor":
            emit(kind="text", role="assistant", content="hello 세계")
        if request["message"] == "disconnect":
            return
        if request["message"] == "error":
            emit(type="error", error="not for the model")
        else:
            emit(
                kind="complete",
                aborted=request["message"] == "stop",
                exitCode=int(request["message"] == "fail"),
            )
        emit(type="done")


class PluginTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Agent)
        self.server.posts = []
        self.server.release = threading.Event()
        self.server.release.set()
        thread = threading.Thread(
            target=self.server.serve_forever, args=(0.01,), daemon=True
        )
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.release.set)
        env = patch.dict(os.environ, CLOUDCLI_API_KEY="fixture")
        env.start()
        self.addCleanup(env.stop)
        self.settings = {
            "url": f"http://127.0.0.1:{self.server.server_port}/base/",
            "projects": {"demo": "/srv/demo"},
            "permission_modes": {
                "claude": "plan",
                "codex": "acceptEdits",
                "cursor": "bypassPermissions",
                "opencode": "default",
            },
        }
        self.tools = {}
        self.ctx = SimpleNamespace(
            get_config=self.settings.get,
            state=SimpleNamespace(data_dir=Path(tmp.name)),
            register_tool=lambda **tool: self.tools.update(
                {tool["name"]: tool["handler"]}
            ),
        )
        register(self.ctx)

    def call(self, action, **params):
        return json.loads(self.tools["cloudcli_" + action](params))

    def start(self, message, provider="claude"):
        return self.call(
            "run", project="demo", provider=provider, message=message, model="example"
        )

    def test_continuation_and_conflict(self):
        self.server.release.clear()
        first = self.start("start")
        self.assertEqual(first["status"], "running")
        self.assertEqual(first["url"], self.settings["url"] + "session/app-1")
        self.assertTrue(self.call("status", sessionId="app-1")["processing"])
        conflict = self.call("continue", sessionId="app-1", message="busy")
        self.assertEqual(conflict["error"], "Session busy")
        self.server.release.set()
        self.assertEqual(
            self.call("result", runId=first["runId"])["status"], "completed"
        )
        self.assertFalse(self.call("status", sessionId="app-1")["processing"])
        second = self.call("continue", sessionId="app-1", message="stop")
        self.assertNotEqual(first["runId"], second["runId"])
        self.assertEqual(
            self.call("result", runId=second["runId"])["status"], "aborted"
        )
        register(self.ctx)
        self.assertEqual(
            self.call("result", runId=first["runId"])["result"], "hello 세계"
        )
        self.assertEqual(
            self.server.posts[-1],
            {
                "provider": "claude",
                "projectPath": "/srv/demo",
                "permissionMode": "plan",
                "sessionId": "app-1",
                "message": "stop",
                "stream": True,
                "model": "example",
            },
        )

    def test_providers_and_deltas(self):
        self.assertEqual(self.call("capabilities")["projects"], ["demo"])
        for provider, mode in self.settings["permission_modes"].items():
            run = self.start("start", provider)
            result = self.call("result", runId=run["runId"])
            self.assertEqual(result["result"], "hello 세계")
            self.assertEqual(self.server.posts[-1]["permissionMode"], mode)

    def test_incomplete_or_failed_stream_never_retries(self):
        for message, expected in [
            ("disconnect", "unknown"),
            ("fail", "failed"),
            ("error", "failed"),
        ]:
            run = self.start(message)
            result = self.call("result", runId=run["runId"])
            self.assertEqual(result["status"], expected)
            self.assertNotIn("not for the model", json.dumps(result))
        self.assertEqual(len(self.server.posts), 3)

    def test_status_and_cache_are_server_scoped(self):
        run = self.start("start")
        self.assertEqual(self.call("result", runId=run["runId"])["status"], "completed")
        self.settings["url"] += "other"
        self.assertIn("error", self.call("result", runId=run["runId"]))
        self.assertIn("error", self.call("status", sessionId=run["sessionId"]))
        self.assertIn(
            "error", self.call("continue", sessionId=run["sessionId"], message="new")
        )
        self.assertEqual(len(self.server.posts), 1)

    def test_credentials_and_redirects(self):
        self.settings["url"] = self.settings["url"].replace("/base/", "/redirect")
        self.assertIn("302", self.call("capabilities")["error"])
        self.settings["url"] = self.settings["url"].replace("/redirect", "/base")
        os.environ["CLOUDCLI_API_KEY"] = "wrong-fixture"
        self.assertIn("401", self.start("test")["error"])
        del os.environ["CLOUDCLI_API_KEY"]
        self.assertIn("error", self.start("test"))
        self.assertEqual(self.server.posts, [])

    def test_closed_configuration(self):
        self.settings["permission_modes"]["cursor"] = "default"
        self.assertNotIn("cursor", self.call("capabilities")["permissionModes"])
        self.assertIn("error", self.start("test", "cursor"))
        self.assertIn("error", self.call("continue", sessionId="other", message="test"))
        self.assertIn(
            "error", self.call("run", project="/tmp", provider="claude", message="test")
        )
        self.assertIn(
            "error",
            self.call(
                "run",
                project="demo",
                provider="claude",
                message="test",
                permissionMode="bypassPermissions",
            ),
        )
        self.settings["url"] = "http://example.com"
        self.assertIn("error", self.start("test"))
        self.assertEqual(self.server.posts, [])
