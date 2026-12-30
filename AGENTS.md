# Repository guidance

## Backend code

For every task that creates, modifies, refactors, or reviews backend code under `server/`, load and follow `$backend-module-standards` from `.agents/skills/backend-module-standards/SKILL.md`. Apply it only to backend code; do not impose those architecture rules on the frontend.

## Frontend code

For every task that creates, modifies, refactors, or reviews frontend code under `src/`, load and follow `$frontend-module-standards` from `.agents/skills/frontend-module-standards/SKILL.md`. Apply it only to frontend code; do not impose those architecture rules on the backend.

## Tests

- A failing test is information about the code. Find out why it fails before you change anything.
- If your change broke an existing test, fix the code. Change the test only when the behaviour it describes was meant to change, and say so in the pull request. If you cannot tell which, stop and ask.
- Never make a check pass by weakening it: no deleting, skipping or `.only`, no looser assertion or longer timeout, no special case in the code for the test's input.
- A bug fix comes with a test that fails without the fix. Run it on the code before your fix and see it fail.
- Wait for a condition, never for a fixed time.
- If a test fails for a reason unrelated to your change, rerun it once, then report it with its output. Do not fix or silence it in the same pull request.
- If the same check fails twice after your fixes, stop and report what you found.
- "Passes" means you ran it. Report the command and what it printed.
- A change to something a user does in the app (sign-in, chat, Shell, Files, Source Control) is covered by the end-to-end journeys: run `npm run test:e2e`. [`e2e/README.md`](e2e/README.md) explains how they work and how to add one.

## Pull requests

When you open a pull request, use `.github/pull_request_template.md` as the description and fill in every section. Only tick a check you ran yourself.
