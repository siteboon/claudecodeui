# End-to-end tests

These tests open CloudCLI in a real browser and use it the way a person does:
create an account, add a project, send a prompt, read the reply. The server and
the client are the real ones from this checkout. Only the agents are replaced:
Claude, Codex, Cursor, OpenCode and Antigravity each by a small fake. So the
tests need no account with any of them, no API key and no network, and give the
same result on every run.

```bash
npx playwright install chromium   # once
npm run test:e2e
```

A run takes about two minutes, half a minute of it building the client. Nothing
of your own CloudCLI is touched: the tests use their own ports, home directory and
database (see [What a run starts](#what-a-run-starts)).

## What is here

| Path | What it is |
|------|------------|
| `journeys/` | The tests. Each one is something a user does from start to finish. |
| `fake-agents/claude.mjs`, `codex.mjs`, `cursor-agent.mjs`, `opencode.mjs`, `agy.mjs` | The fake agent CLIs the server runs instead of the real ones. |
| `fake-agents/conversations.mjs` | The prompts the fakes know and what each answers. |
| `fake-agents/*.test.mjs` | Tests of each fake itself, run the way CloudCLI runs that agent. |
| `support/start-app.ts` | Starts the copy of CloudCLI the tests run against. |
| `support/run-claim.ts`, `fake-commands.ts` | Two parts of that start: keeping a second run out of the checkout, and making each fake a command. |
| `support/*.test.ts` | Tests of those two parts. |
| `support/environment.ts` | Its ports, folders and test account. |
| `support/journey.ts` | The `test` and `expect` every journey imports. |
| `support/app.ts` | Steps several journeys share: create a project folder, add it as a project, choose the agent and how its actions are approved, send a prompt, switch between Chat, Shell, Files and Source Control. |
| `.run/` | Everything a run writes. Ignored by git. |

## What a run starts

`npm run test:e2e` first runs the tests of the fakes and of the launcher's
parts, then lets Playwright start `support/start-app.ts`, which:

1. empties `e2e/.run/app` and creates a home directory in which every agent is
   signed in, and a small git repository, `demo-project`, to add as a project;
2. puts the commands `claude`, `codex`, `cursor-agent`, `opencode` and `agy` in
   `e2e/.run/app/bin`, each of which starts the fake of that name. CloudCLI
   finds Codex, Cursor, OpenCode and Antigravity by name on the `PATH`, and so
   does the Shell tab for Claude. An agent CLI installed on your machine is
   never run;
3. starts the server from source on port 38411 with that home directory, its
   own database, that folder first on its `PATH`, and `CLAUDE_CLI_PATH`
   pointing at the fake Claude for the chat;
4. builds the client into `e2e/.run/client` and serves it on
   <http://localhost:38412>, which is the address the browser opens.

Because every run begins with an empty database, the first journey
(`journeys/first-run.setup.ts`) is the first-run experience itself: it creates
the account and completes onboarding. The other journeys start signed in to
that account.

Set `E2E_SERVER_PORT` or `E2E_CLIENT_PORT` if those ports are taken.

The server does not see your shell's environment, apart from `PATH` and a few
basics, and it does not read the repository's `.env`. Only one copy can run at
a time, because a second one would empty the folders the first is using. The
second one stops with a message that names the process still running. After a
run that was killed, that can be its server: stop it, and the next run starts.

To click around the same app yourself, with the fakes answering:

```bash
node --import tsx e2e/support/start-app.ts
```

## The fake agents

A fake is a program that takes the place of an agent's CLI. It answers a prompt
from `conversations.mjs`, keeps the conversation in the files the real CLI
keeps it in, which is where CloudCLI reads the sidebar and the chat history
from, and can be stopped mid-reply. Each one is checked by its own tests in
`fake-agents/`, which run it the way CloudCLI's provider for that agent does.
When a journey fails and those tests pass, the problem is in the app.

The fakes of Codex, Cursor, OpenCode and Antigravity sign their replies
("written by the fake Codex"), so a journey can tell that its prompt reached
the agent it chose.

**Claude** (`claude.mjs`). CloudCLI hands the Claude Agent SDK the program named
by `CLAUDE_CLI_PATH`, and the SDK exchanges JSON lines with it. The fake answers
the model picker, streams a reply word by word, reports token usage and keeps
the transcript under `~/.claude/projects`. It can also ask for permission to
use a tool and then run it (only `Write` so far). Started in a terminal, as the
Shell tab does, the same program is a small prompt instead: it says which
conversation it resumed, answers each typed line, and saves both to the same
transcript the chat reads.

**Codex** (`codex.mjs`). CloudCLI runs it through `@openai/codex-sdk`, which
starts `codex app-server --listen stdio://` and uses JSON-RPC for turns and steering. The fake lists a model
for the picker (`codex debug models`) and keeps the session file under
`~/.codex/sessions`. It reports version 999.0.0, because CloudCLI uses the
`codex` on the `PATH` only when it is at least as new as the one it bundles.

**Cursor** (`cursor-agent.mjs`). CloudCLI starts `cursor-agent -p <prompt>
--output-format stream-json` in the project folder for every turn. The fake
keeps the chat's store, a SQLite file under `~/.cursor/chats`, and
`cursor-agent status` says who is signed in.

**OpenCode** (`opencode.mjs`). CloudCLI starts a server, `opencode serve`, for
every turn and talks to it over HTTP through `@opencode-ai/sdk`. The fake is
that server, lists a model (`opencode models`) and keeps the database under
`~/.local/share/opencode`.

**Antigravity** (`agy.mjs`). CloudCLI has two ways of running a turn. A chat
starts `agy acp` and exchanges JSON-RPC lines with it (the Agent Client
Protocol): the session, its model and mode, the prompt, and the reply word by
word. A run that cannot ask for an approval, which is the Bypass mode and the
Agent API, starts `agy --output-format stream-json` and gets JSON lines back.
The fake answers both, lists two models (`agy models`, which is also how
CloudCLI knows that an account is signed in) and keeps the transcript under
`~/.gemini/antigravity-cli`. The journeys take the first way, except for the
one with Bypass Permissions, which takes the second.

Codex, Cursor and OpenCode send a reply to CloudCLI in whole messages, not word
by word, so their slow reply arrives sentence by sentence.

None of the fakes imitates other tools, slash commands or subagents yet, and
only Claude's can be used in a terminal. A fake that is asked for something it
does not imitate fails with a message that says so. Add what a journey needs to
the fake, together with a test in its `*.test.mjs`.

## Adding a journey

1. If the journey sends a prompt, add the prompt and its reply to
   `fake-agents/conversations.mjs`. The test and the fakes both read that file,
   so they cannot disagree about what should come back.
2. Add `journeys/<name>.test.ts`. Import `test` and `expect` from
   `../support/journey.js`.
3. Give the journey a project of its own: `createProjectFolder('<name>')`, then
   `addProject(page, folder)`. Put the files and commits it needs into the
   folder before adding it. The chat it opens is with Claude; for another agent
   pass its name, as in `addProject(page, folder, 'codex')`. The app remembers
   the agent that was chosen last, so a journey never relies on that.
4. Find elements the way a user does, by label, role or visible text, and name
   the test after what the user gets, as a full sentence.
5. Check what the user would check, in the page and on disk: the reply after a
   reload, the file's content, `git log`. Where the page cannot tell, ask the
   agent: `turnsStopped(agent)` counts the turns the fake was told to stop,
   because a page that only stopped showing a reply looks the same, and
   `agentLaunches(agent)` lists what its CLI was started with.
6. See the journey fail once. Break the thing it checks, in the app or in the
   fake, and run it. A journey that still passes is not testing that thing.

The journeys share one app and one account and run one after another. Apart
from the account, a journey must not depend on what another one left behind,
or on being the first or a later one: `npx playwright test --config
e2e/playwright.config.ts <name>` runs one journey alone.

The terminal of the Shell tab is drawn on a canvas, where a test cannot read
it. `journeys/shell.test.ts` starts its browser without WebGL, and the terminal
then writes its text into the page.

## When a journey fails

Locally, `npx playwright show-report e2e/.run/report` opens the report, with a
screenshot and a step-by-step trace of the failure. On a pull request the same
report is attached to the failed check as the `e2e-failure` artifact.

The logs sit next to it in `e2e/.run/app/`: `server.log` is the server's
output, and `fake-claude.log`, `fake-codex.log`, `fake-cursor.log`,
`fake-opencode.log` and `fake-antigravity.log` list every time the server
started that fake, what it sent to it and when it stopped it.

The tests are run on Linux. macOS and Windows have not been tried.


### Optional real Codex steering smoke

With the bundled Codex CLI authenticated, run `npm run test:codex-live`
on a host that supports the CLI's read-only sandbox. This is intentionally
not part of the offline CI suite: it makes a real model request using the
signed-in account, creates a saved Codex thread, and consumes model usage.
The temporary project is removed afterwards. It checks the acknowledgement,
the correction as a user message in the same turn, the corrected model reply,
and rejection after completion. No credentials or response text are printed
on success. Do not disable sandboxing to make this test pass.
