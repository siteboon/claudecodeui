---
name: backend-module-standards
description: Enforce this repository's TypeScript backend module architecture standards. Use whenever creating, modifying, refactoring, or reviewing backend code under `server/`, including routes, services, modules, repositories, shared backend code, and backend tests. Do not apply these rules to frontend code or non-backend scaffolding.
---

# Backend Module Standards

Apply these rules after the repository's basic scaffolding is in place. Limit them to backend code under `server/`. Preserve the requested task scope: make touched and newly generated backend code compliant without performing an unrelated repository-wide migration.

## Inspect before editing

1. Identify the owning feature module and its existing barrel, services, routes, and tests.
2. Search for existing shared types, interfaces, and utilities before adding any definition.
3. Search for every consumer before changing a module's public exports.

## Organize backend modules

- Place each feature in `server/modules/<feature>/`.
- Use TypeScript for every file inside `server/modules/`. Do not add JavaScript backend module files.
- When touched JavaScript utilities belong to the work, migrate them to TypeScript. Place a one-use utility in its sole component; place a utility used in at least two locations in `server/shared/utils.ts`.
- Give every feature module an `index.ts` barrel that exposes only its required public API.
- Import another feature module only through that module's `index.ts`. Never deep-import another module's routes, services, repositories, adapters, or internal files.
- Treat `server/shared/` as the shared module. Keep shared definitions in `server/shared/types.ts`, `server/shared/interfaces.ts`, and `server/shared/utils.ts`, and expose only required cross-module members through its barrel.
- Do not create module-local `types.ts`, `interfaces.ts`, or `utils.ts` files.
- Keep module-private implementation details unexported.

## Place types, interfaces, and utilities

- Use `type` by default. Use `interface` only for a contract that a class is intended to implement.
- Use `export type` for type exports and `import type` for type-only imports.
- Define a type, interface, or utility directly in its component file when it is used in only that location.
- Move a type or interface used in two or more locations to `server/shared/types.ts` or `server/shared/interfaces.ts` as appropriate.
- Move a utility used in two or more locations to `server/shared/utils.ts`.
- Do not duplicate an existing shared definition to avoid importing it.
- Give every shared type, interface, and utility a detailed doc comment explaining its behavior, valid usage, and important constraints.
- Keep related shared definitions adjacent. Introduce each group with `//----------------- DESCRIPTION OF GROUP ------------` and separate unrelated groups with `// ---------------------------`.

## Design exports deliberately

- Export a function or variable at its declaration, such as `export function loadSession()`. Do not collect ordinary exports at the end of an implementation file.
- The preceding rule does not apply to `index.ts` barrel exports.
- For every exported component, add a brief comment at its definition naming the consuming module or modules and explaining why they use it. Update the comment when consumers change.
- Do not export speculative helpers, implementation details, or symbols that have no cross-file consumer.
- Use clear, specific names for functions and variables. Add a concise comment anywhere intent, ordering, invariants, or edge cases could be confusing.

## Keep routes thin

- Parse and validate transport input in the route, convert it to the service's expected typed input, call one or more services, and translate the result to the response.
- Keep business logic, persistence, filesystem work, subprocess execution, and orchestration out of routes.
- Allow a service to call other services. Access another module's services through that module's public barrel contract.

## Add or change a provider

Follow "How To Add A Provider" in `server/modules/providers/README.md`; it lists the files. These rules decide whether the result is complete:

- **List models from the CLI.** When the provider's CLI or API can report its models, the catalog is that report, as for Claude, Codex, OpenCode and Antigravity. Read it through `CliModelListing` with `createCliModelListingStore('<provider>')`, and implement `refreshSupportedModels()`. Give the listing command itself a time limit, as the other adapters do, because a command that hangs keeps every later refresh waiting. Do not write another cache or fallback for the listing.
  - Throw when the command fails or lists nothing, so the last good listing stays.
  - Mark listed rows `fromCli: true`, so a user's own model with the same id wins.
  - Take effort levels from the listing. Set a default level only when the CLI reports it.
- **Never offer a model the account may not have.** The built-in catalog is only a stand-in until the first listing. Which models exist depends on the account, and a CLI can refuse to start on an unknown one. Prefer one `default` entry that starts the CLI without a model. The browser's `FALLBACK_DEFAULT_MODEL` must be that catalog's `DEFAULT`.
- **Try it on the real CLI.** Start it with every model and level the catalog offers, and once signed out. Canned answers do not show what the CLI refuses.
- **Reuse what the facets share.** MCP and skills extend their base classes (`McpProvider`, `SkillsProvider`). The other facets implement their interfaces in `server/shared/interfaces.ts`. Search the other adapters before writing a helper. A capability the CLI lacks is declared in `provider-capabilities.service.ts`, not left to fail.
- **Cover every surface in the same change.** Chat, the Agent API and its `/capabilities`, MCP servers, skills, sign-in, CLI version and update, the Shell tab, session search and deletion, notifications (run ended, run failed, approval needed), `public/api-docs.html`, translations, and the READMEs. To find what is missing, list the files that name an existing provider but not the new one, and give a reason for each one you leave.
- **Give it a fake CLI and the agent journeys.** Add a fake of the CLI to `e2e/fake-agents`, with its own tests, and add the provider to `e2e/journeys/agents.test.ts`. A chat with it is then checked in a browser like every other provider's: a reply, a stop, a reload, a session carried on. `e2e/README.md` says what a fake covers.
- **Report what is outside this repository.** CloudCLI Cloud installs and offers providers separately. Say in the pull request that it needs the new provider too.

## Test within the module

- Put feature tests in `server/modules/<feature>/tests/`.
- Add or update unit tests for changed service behavior and route parsing.

## Verify the result

Before finishing:

1. Confirm all cross-module imports use `index.ts` barrels and all public exports are necessary and documented.
2. Confirm shared definitions follow the one-use versus multiple-use placement rule and grouping-comment format.
3. Confirm routes only parse, call services, and format responses.
4. For a provider, confirm every rule in "Add or change a provider".
5. Run the narrow relevant tests, then `npm run build`, `npm run typecheck`, and `npm run lint` when the task scope and environment permit.
