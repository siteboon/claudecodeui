// createGitModule: used by the server entrypoint to assemble Git routes with provider runtimes.
export { createGitModule } from './git.module.js';

// Git platform abstraction: GitHub/GitLab URL parsing, clone environments and PR creation.
export * from './platforms/index.js';
