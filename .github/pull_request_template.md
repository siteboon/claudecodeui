<!--
Write the title in our commit format, for example "fix(chat): keep scroll position after refresh".
All types: https://github.com/siteboon/claudecodeui/blob/main/CONTRIBUTING.md#commit-convention
-->

## Linked issue

<!--
"Fixes #123", or "None". A new feature needs an issue where we agreed on it first.
If another open pull request does the same thing, link it and say how yours differs.
-->

## What changes

<!--
What did the user see before, and what do they see now?
For a bug, add the steps to reproduce it on the latest `main`.
-->

## How you tested it

<!--
The steps you took, so we can repeat them. Include what applies:
- how you ran CloudCLI (npm, Docker sandbox, desktop app or CloudCLI Cloud)
- your system, and the browser or phone
- the agents you tried (Claude Code, Cursor CLI, Codex, OpenCode, Antigravity)
- what you did not test
-->

## Screenshots

<!-- Before and after for any change to the interface, at desktop and phone width. A recording is fine. Otherwise write "None". -->

## Risk

<!-- What could this break, and for whom? -->

Tick what this PR touches:

- [ ] Sign-in, tokens or API keys
- [ ] Running commands, the terminal, file access or Git actions
- [ ] Agent permissions or tool approval
- [ ] Plugins, MCP servers, skills or Browser Use
- [ ] The REST API (`/api/agent`)
- [ ] The database, saved settings or the agents' own files (such as `~/.claude`)
- [ ] Dependencies, or how CloudCLI is built, installed or released (`package.json`, `scripts/`, `docker/`, `.github/workflows/`)
- [ ] The desktop app (`electron/`)
- [ ] CloudCLI Cloud (code that checks `IS_PLATFORM`)

## AI use

<!-- AI-written code is welcome. Name the tool and model, and say what a person checked. Otherwise write "None". -->

## Checklist

<!-- Delete a line that does not apply. -->

- [ ] This PR does one thing
- [ ] I read the whole change and can explain it
- [ ] `npm run typecheck`, `npm run lint` and `npm run build` pass
- [ ] `npm test` and `npm run test:client` pass (and `npm run test:desktop` for a change in `electron/`), or I listed the failures above
- [ ] A bug fix has a test that fails without the fix, or I explained why not
- [ ] New interface text is in `src/modules/i18n/locales/en/`, not hardcoded (other languages fall back to English)

<!-- After you open the pull request, CodeRabbit reviews it. Fix or answer each of its comments, and resolve any conflict with `main`. -->
