# End-to-end tests

These tests open CloudCLI in a real browser and use it the way a person does:
create an account, add a project, send a prompt, read the reply. The server and
the client are the real ones from this checkout. Only Claude is replaced, by a
small fake, so the tests need no Claude account, no API key and no network, and
give the same result on every run.

```bash
npx playwright install chromium   # once
npm run test:e2e
```

A run takes about 45 seconds, most of it building the client. Nothing of your
own CloudCLI is touched: the tests use their own ports, home directory and
database (see [What a run starts](#what-a-run-starts)).

## What is here

| Path | What it is |
|------|------------|
| `journeys/` | The tests. Each one is something a user does from start to finish. |
| `fake-claude/claude.mjs` | The fake Claude Code CLI the server runs instead of the real one. |
| `fake-claude/conversations.mjs` | The prompts the fake knows and what it answers. |
| `fake-claude/claude.test.mjs` | Tests of the fake itself, through the Claude Agent SDK. |
| `support/start-app.ts` | Starts the copy of CloudCLI the tests run against. |
| `support/environment.ts` | Its ports, folders and test account. |
| `support/journey.ts` | The `test` and `expect` every journey imports. |
| `support/app.ts` | Steps several journeys share: add a project, send a prompt, find the Stop button. |
| `.run/` | Everything a run writes. Ignored by git. |

## What a run starts

`npm run test:e2e` first runs the fake's own tests, then lets Playwright start
`support/start-app.ts`, which:

1. empties `e2e/.run/app` and creates a home directory with a signed-in Claude
   account and a small git repository, `demo-project`, to add as a project;
2. starts the server from source on port 38411 with that home directory, its
   own database and `CLAUDE_CLI_PATH` pointing at the fake;
3. builds the client into `e2e/.run/client` and serves it on
   <http://localhost:38412>, which is the address the browser opens.

Because every run begins with an empty database, the first journey
(`journeys/first-run.setup.ts`) is the first-run experience itself: it creates
the account and completes onboarding. The other journeys start signed in to
that account.

Set `E2E_SERVER_PORT` or `E2E_CLIENT_PORT` if those ports are taken.

The server does not see your shell's environment, apart from `PATH` and a few
basics, and it does not read the repository's `.env`. Only one copy can run at
a time, because a second one would empty the folders the first is using.

To click around the same app yourself, with the fake Claude answering:

```bash
node --import tsx e2e/support/start-app.ts
```

## The fake Claude

CloudCLI never calls Anthropic itself. Its Claude provider hands the Claude
Agent SDK the program named by `CLAUDE_CLI_PATH`, and the SDK exchanges JSON
lines with that program. `fake-claude/claude.mjs` is such a program. It answers
the model picker, streams a reply word by word, reports token usage, keeps the
session transcript under `~/.claude/projects` that the sidebar and the chat
history are read from, and can be stopped mid-reply.

It can also ask for permission to use a tool and then run it (only `Write` so
far). It does not imitate other tools, slash commands or subagents yet. Add
those to the fake when a journey needs them, together with a test in
`fake-claude/claude.test.mjs`.

## Adding a journey

1. If the journey sends a prompt, add the prompt and its reply to
   `fake-claude/conversations.mjs`. The test and the fake both read that file,
   so they cannot disagree about what should come back.
2. Add `journeys/<name>.test.ts`. Import `test` and `expect` from
   `../support/journey.js`.
3. Find elements the way a user does, by label, role or visible text, and name
   the test after what the user gets, as a full sentence.

The journeys share one app and one account and run one after another. Apart
from the account, a journey must not depend on what another one left behind.

## When a journey fails

Locally, `npx playwright show-report e2e/.run/report` opens the report, with a
screenshot and a step-by-step trace of the failure. On a pull request the same
report is attached to the failed check as the `e2e-failure` artifact.

Two logs sit next to it in `e2e/.run/app/`: `server.log` is the server's
output, and `fake-claude.log` lists every time the server started the fake and
every line it sent to it.

The tests are run on Linux. macOS and Windows have not been tried.
