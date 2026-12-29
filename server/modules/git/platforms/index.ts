export {
  CREDENTIAL_TYPES,
  DEFAULT_GITLAB_API_VERSION,
  PLATFORMS,
} from './constants.js';
export { createGitPlatform, detectGitPlatform } from './factory.js';
export { githubPlatform } from './github-platform.js';
export { gitlabPlatform } from './gitlab-platform.js';
export type {
  CreatePullRequestInput,
  GitPlatform,
  GitPlatformId,
  OctokitLike,
  ParsedGitUrl,
  PullRequestResult,
} from './types.js';
