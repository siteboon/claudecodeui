# Delegate tasks from Hermes Agent to CloudCLI

Install this Python plugin in [Hermes Agent](https://hermesagent.com/docs/user-guide/features/plugins).
It sends turns to a self-hosted CloudCLI server. Hermes gets a link to the conversation,
so you can watch the run, answer supported approvals and take over in the browser.
Each new task gets a separate CloudCLI session. To pass findings between agents,
include the relevant findings in the next task.

## Setup

1. Use a CloudCLI build with `GET /api/agent/capabilities` and
   `GET /api/agent/sessions/:sessionId`. Configure at least one coding agent on the
   server. Create an API key in **Settings → API & Tokens** and set
   `CLOUDCLI_API_KEY` in the environment of the Hermes process. Treat it as a
   credential that can launch code on the server.
2. From the root of this checkout, copy the plugin to the active Hermes profile.
   This example uses the Hermes v1.0.4 Python plugin API and the Python standard library.

   ```sh
   profile="${HERMES_HOME:-$HOME/.hermes}"
   mkdir -p "$profile/plugins"
   cp -R examples/hermes/cloudcli "$profile/plugins/"
   ```

3. Merge the following settings into the profile's `config.yaml`. Use the server's
   HTTPS base URL, including any deployment prefix. HTTP works on loopback only.
   Project paths are existing directories **on the CloudCLI server**.

   ```yaml
   plugins:
     entries:
       cloudcli:
         settings:
           url: http://127.0.0.1:3001
           projects:
             shop: /srv/shop
           permission_modes:
             claude: plan
             codex: acceptEdits
             opencode: default
   ```

4. Run `hermes plugins enable cloudcli`, restart Hermes and ask it to call
   `cloudcli_capabilities`. Check that the project aliases and modes match your
   settings. The server advertises supported modes, so check CLI installation
   and login separately in CloudCLI.

Choose the providers and modes explicitly. CloudCLI defaults to bypassing approvals
when a mode is omitted. The plugin always sends a configured mode and skips
unsupported combinations. Cursor currently requires an explicit
`cursor: bypassPermissions` entry. Codex `acceptEdits` permits workspace writes
without prompts. Use only trusted Hermes profiles and channels. Project aliases
limit the request's working directory selection. The agent's own permissions
govern what it can access. Each profile shares the configured key and result cache.

## Try a handoff

> Ask Claude to investigate the failing checkout tests in shop. Give me the
> CloudCLI link so I can review the plan. Wait for my feedback before making changes.

| Hermes tool | Example arguments | What it returns |
| --- | --- | --- |
| `cloudcli_capabilities` | `{}` | Project aliases and enabled provider modes |
| `cloudcli_run` | `{"project":"shop","provider":"claude","message":"Investigate checkout failures"}` | A new `runId`, then a `sessionId` and link when available. Optional `model` selects a provider model |
| `cloudcli_status` | `{"sessionId":"…"}` | Whether CloudCLI is processing any turn in that session |
| `cloudcli_result` | `{"runId":"…"}` | One turn's state and saved assistant reply |
| `cloudcli_continue` | `{"sessionId":"…","message":"Recheck the failing test"}` | A fresh `runId` in the same session, reusing its provider, project and explicit model |

Open the returned URL in a signed-in browser. Once the turn ends, send a message
there and then ask Hermes to continue with the same `sessionId`. CloudCLI handles
the conversation history. The plugin only captures turns it submits. A turn sent
in the browser stays in CloudCLI. Use the browser to stop a run.

## Result handling

- Each submission opens one SSE stream in a background thread. The tool waits up
  to ten seconds for the session ID. If it returns `starting`, use the `runId` to
  look up the session link later. Up to eight streams can run per plugin process.
- A successful terminal event means `completed`. Check the reply for the actual
  task outcome. Errors and cancellations yield `failed` and `aborted`.
  A busy session returns HTTP 409. Wait for it to become idle before sending a
  new instruction.
- Keep Hermes running while it collects the reply. A lost stream, five minutes
  without data or a stopped Hermes process can leave the result `unknown`.
  Check the session before submitting more work. The plugin never automatically
  resends a POST. An idle session alone cannot establish success.
- The profile's `plugin-data/agent-plugin-cloudcli-*/runs.sqlite3` holds the latest 100 records
  per server, including up to the last 16,000 characters of each assistant reply.
  Keep the file private. Only sessions with cached records can be continued or
  queried by the plugin. Removing the cache while Hermes is stopped clears local
  results and links. CloudCLI sessions remain on the server.

## Test

From the repository root, run `python3 -B -m unittest discover -s examples/hermes -v`.
The tests use a loopback HTTP fixture and a temporary cache. They need no live
credentials, Hermes installation or model calls.
