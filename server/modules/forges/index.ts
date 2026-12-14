// createForgesRouter: used by the server entrypoint to mount `/api/forges` (the project wizard's forge detection).
export { createForgesRouter } from './forges.routes.js';
// resolveRepositoryForge: used by the projects clone service and the agent module to tell GitHub from Forgejo.
export { resolveRepositoryForge } from './forge-detection.service.js';
export type { ResolvedRepositoryForge } from './forge-detection.service.js';
// getTokenCredentialOrigin / buildTokenCredentialEnvironment: used by the projects clone service and the agent module to hand git a token for one origin only.
export { buildTokenCredentialEnvironment, getTokenCredentialOrigin } from './git-credentials.service.js';
// buildRemoteCredentialEnvironment: used by the git module so Source Control fetch/pull/push use the stored Forgejo token,
// by the plugins module so a plugin hosted on a Forgejo instance installs and updates with it,
// and by the system module so an installation cloned from a Forgejo instance can pull its own update.
export { buildRemoteCredentialEnvironment } from './git-credentials.service.js';
// createForgejoPullRequest / getBranchWebUrl: used by the agent module to open Forgejo pull requests and link pushed branches.
// getForgejoDefaultBranch: used by the agent module to open a pull request against the repository's default branch.
export { createForgejoPullRequest, getBranchWebUrl, getForgejoDefaultBranch } from './forgejo-api.service.js';
// parseRepositoryUrl / getRepositoryWebUrl: used by the agent module to compare checkouts and name the repository a PR goes to,
// and by both the agent module and the projects clone service to refuse a link to a repository page and suggest the repository URL.
// normalizeForgejoInstanceUrl: used by the settings module to validate the instance URL of a Forgejo token.
export { getRepositoryWebUrl, normalizeForgejoInstanceUrl, parseRepositoryUrl } from './repository-url.service.js';
