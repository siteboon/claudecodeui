"""Small, standard-library client for CloudCLI's streaming Agent API."""

import json
import os
import sqlite3
import threading
import uuid
from contextlib import closing
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


REPLY_LIMIT = 16000


class PluginError(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        # Never forward X-API-Key to a redirect target.
        return None


# Only the process consuming the stream can attest to a live connection.
# Persist unknown until the terminal event, so a crash never implies success.
_active = {}
_lock = threading.Lock()


class Runs:
    """A separate record per turn, scoped to the Hermes profile and CloudCLI server."""

    def __init__(self, directory, server):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = directory / "runs.sqlite3"
        if not self.path.exists():
            self.path.touch(mode=0o600, exist_ok=True)
        self.server = server
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS runs (
                id TEXT PRIMARY KEY, server TEXT, session TEXT, data TEXT
            )""")

    def save(self, run):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                "INSERT OR REPLACE INTO runs VALUES (?, ?, ?, ?)",
                (run["runId"], self.server, run.get("sessionId"), json.dumps(run)),
            )
            db.execute(
                """DELETE FROM runs WHERE rowid IN (
                SELECT rowid FROM runs WHERE server = ? ORDER BY rowid DESC LIMIT -1 OFFSET 100
            )""",
                (self.server,),
            )

    def find(self, *, session=None, run_id=None):
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute(
                """SELECT data FROM runs WHERE server = ? AND
                (id = ? OR session = ?) ORDER BY rowid DESC LIMIT 1""",
                (self.server, run_id, session),
            ).fetchone()
        if not row:
            raise PluginError("No matching run in this profile's CloudCLI cache.")
        run = json.loads(row[0])
        with _lock:
            if run["status"] == "unknown" and run["runId"] in _active:
                run["status"] = "running" if "sessionId" in run else "starting"
        return run


class CloudCLI:
    def __init__(self, ctx):
        self.url = ctx.get_config("url", "").rstrip("/")
        parts = urlsplit(self.url)
        local = parts.hostname in {"localhost", "127.0.0.1", "::1"}
        if (
            not parts.hostname
            or parts.username is not None
            or parts.query
            or parts.fragment
            or not (parts.scheme == "https" or (local and parts.scheme == "http"))
        ):
            raise PluginError("Set a CloudCLI HTTPS URL or a loopback HTTP URL.")
        self.key = os.getenv("CLOUDCLI_API_KEY")
        self.projects = ctx.get_config("projects", {})
        self.modes = ctx.get_config("permission_modes", {})
        self.runs = Runs(ctx.state.data_dir, self.url)

    def request(self, path, body=None):
        if not self.key:
            raise PluginError("Set CLOUDCLI_API_KEY for the Hermes process.")
        data = None if body is None else json.dumps(body).encode()
        request = Request(
            self.url + "/api/agent" + path,
            data=data,
            headers={"X-API-Key": self.key, "Content-Type": "application/json"},
        )
        return build_opener(NoRedirect).open(request, timeout=300 if data else 10)

    def get(self, path):
        try:
            with self.request(path) as response:
                return json.load(response)
        except HTTPError as exc:
            exc.close()
            raise PluginError(f"CloudCLI returned HTTP {exc.code}.") from None
        except (OSError, ValueError):
            raise PluginError("CloudCLI did not return a valid response.") from None

    def call(self, action, params):
        if action == "result":
            with _lock:
                worker = _active.get(params["runId"])
            if worker and worker.is_alive():
                worker.join(timeout=2)
            return self.runs.find(run_id=params["runId"])
        if action in {"continue", "status"}:
            previous = self.runs.find(session=params["sessionId"])
            if action == "status":
                status = self.get("/sessions/" + quote(params["sessionId"], safe=""))
                return {
                    "sessionId": previous["sessionId"],
                    "processing": status["processing"],
                    "url": previous["url"],
                }
            project, provider = previous["project"], previous["provider"]
        else:
            project, provider = params.get("project"), params.get("provider")

        capabilities = self.get("/capabilities")
        supported = capabilities["permissionModes"]
        enabled = {
            p: m
            for p, m in self.modes.items()
            if isinstance(m, str) and m in supported.get(p, [])
        }
        if action == "capabilities":
            return {
                "projects": list(self.projects),
                "permissionModes": enabled,
                "sessionStatus": capabilities.get("sessionStatus", False),
            }
        if provider not in enabled or not self.projects.get(project):
            raise PluginError(
                "Project or provider mode unavailable. Check cloudcli_capabilities."
            )
        body = {
            "provider": provider,
            "permissionMode": enabled[provider],
            "projectPath": self.projects[project],
            "message": params["message"],
            "stream": True,
        }
        if action == "continue":
            body["sessionId"] = params["sessionId"]
            if "model" in previous:
                body["model"] = previous["model"]
        elif "model" in params:
            body["model"] = params["model"]
        return self.start(project, body)

    def start(self, project, body):
        run = {
            "runId": uuid.uuid4().hex,
            "project": project,
            "provider": body["provider"],
        }
        if "model" in body:
            run["model"] = body["model"]
        run["status"] = "unknown"
        ready = threading.Event()
        worker = threading.Thread(
            target=self.stream, args=(body, run, ready), daemon=True
        )
        with _lock:
            if len(_active) >= 8:
                raise PluginError(
                    "Too many live CloudCLI runs. Wait for an existing run to finish."
                )
            _active[run["runId"]] = worker
        try:
            self.runs.save(run)
            worker.start()
        except Exception:
            with _lock:
                del _active[run["runId"]]
            raise
        ready.wait(timeout=10)
        return self.runs.find(run_id=run["runId"])

    def stream(self, body, run, ready):
        try:
            with self.request("", body) as response:
                if response.headers.get_content_type() != "text/event-stream":
                    raise PluginError("Unexpected content type")
                self.consume(response, run, ready)
        except HTTPError as exc:
            exc.close()
            run["status"] = "failed" if 400 <= exc.code < 500 else "unknown"
            run["error"] = "Session busy" if exc.code == 409 else f"HTTP {exc.code}"
        except Exception:
            run.update(
                status="unknown",
                error="Lost the CloudCLI stream. Inspect the session before retrying.",
            )
        finally:
            try:
                self.runs.save(run)
            finally:
                with _lock:
                    del _active[run["runId"]]
                ready.set()

    def consume(self, response, run, ready):
        text = ""
        deltas = ""
        outcome = "unknown"
        # The Agent API emits one JSON data line per SSE event.
        for line in response:
            if not line.startswith(b"data:"):
                continue
            event = json.loads(line[5:])
            kind = event.get("kind") or event.get("type")
            if kind == "session-id":
                session = event["sessionId"]
                run.update(
                    sessionId=session,
                    url=self.url + "/session/" + quote(session, safe=""),
                )
                self.runs.save(run)
                ready.set()
            elif kind == "stream_delta":
                deltas = (deltas + event["content"])[-REPLY_LIMIT:]
            elif (
                kind == "text"
                and event.get("role") == "assistant"
                and not event.get("compact")
            ):
                # Claude can echo its deltas as a complete message. Cursor sends only deltas.
                text = (text + event["content"] + "\n")[-REPLY_LIMIT:]
                deltas = ""
            elif event.get("aborted"):
                outcome = "aborted"
            elif kind == "error" and outcome != "aborted":
                outcome = "failed"
            elif kind == "complete" and outcome == "unknown":
                outcome = (
                    "completed"
                    if (
                        event.get("exitCode") == 0
                        and event.get("success") is not False
                        and "sessionId" in run
                    )
                    else "failed"
                )
            elif kind == "done":
                break
        run.update(status=outcome, result=(text + deltas)[-REPLY_LIMIT:].strip())
        if outcome == "unknown":
            run["error"] = (
                "Stream ended without a terminal event. Inspect CloudCLI before retrying."
            )
