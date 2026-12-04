import path from 'node:path';

type TaskmasterCliDependencies = {
  environment: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  getHomeDirectory(): string;
  /** Whether the path names a file this process may run. */
  isExecutableFile(filePath: string): boolean;
};

type TaskmasterCli = {
  /** Absolute path of the installed `task-master` program. */
  executable: string;
  /** The environment to start it in; its PATH cannot reach into the project. */
  environment: NodeJS.ProcessEnv;
};

/** The CLI program of the `task-master-ai` package; its `task-master-ai` program is the MCP server. */
const CLI_COMMAND = 'task-master';

/**
 * Creates the lookup of the TaskMaster CLI the user installed. The TaskMaster
 * routes, composed in `taskmaster.module.ts`, run it in projects whose files can
 * come from someone else, so it is resolved to an absolute path instead of
 * through `npx`, which prefers the project's own `node_modules/.bin`.
 */
export function createTaskmasterCliService(dependencies: TaskmasterCliDependencies) {
  const isWindows = dependencies.platform === 'win32';
  const pathApi = isWindows ? path.win32 : path.posix;

  function isInside(parentPath: string, childPath: string): boolean {
    const relativePath = pathApi.relative(parentPath, childPath);
    // Only a `..` segment leaves the parent; `..cache` is a folder inside it.
    return relativePath === '' || (
      relativePath !== '..'
      && !relativePath.startsWith(`..${pathApi.sep}`)
      && !pathApi.isAbsolute(relativePath)
    );
  }

  function getProgramNames(): string[] {
    if (!isWindows) return [CLI_COMMAND];
    // npm installs a .cmd shim, and also .ps1 and extensionless ones that
    // cmd.exe cannot start.
    const extensions = (dependencies.environment.PATHEXT || '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .filter((extension) => /^\.(com|exe|bat|cmd)$/i.test(extension));
    return extensions.map((extension) => `${CLI_COMMAND}${extension.toLowerCase()}`);
  }

  return {
    /**
     * Finds the installed CLI, or null. PATH entries inside the given projects
     * are skipped, and so are relative ones, which resolve against the working
     * directory: a project. A project that contains the home directory is the
     * user's own tree rather than a checkout, and their CLI is usually in it.
     */
    resolve(projectPaths: string[]): TaskmasterCli | null {
      const environment = { ...dependencies.environment };
      const pathKey = Object.keys(environment).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
      const homeDirectory = dependencies.getHomeDirectory();
      const excludedPaths = projectPaths.filter((projectPath) => !isInside(projectPath, homeDirectory));
      const directories = (environment[pathKey] ?? '')
        .split(pathApi.delimiter)
        .filter((directory) => pathApi.isAbsolute(directory)
          && !excludedPaths.some((excludedPath) => isInside(excludedPath, directory)));

      // The CLI starts `node` through PATH: from its script line on Unix, from
      // its shim on Windows, where cmd.exe would try the project directory first.
      environment[pathKey] = directories.join(pathApi.delimiter);
      if (isWindows) {
        environment.NoDefaultCurrentDirectoryInExePath = '1';
      }

      for (const directory of directories) {
        for (const programName of getProgramNames()) {
          const candidate = pathApi.join(directory, programName);
          if (dependencies.isExecutableFile(candidate)) {
            return { executable: candidate, environment };
          }
        }
      }
      return null;
    },

    /**
     * The terminal command that initializes a project with the CLI at this path,
     * quoted for the plain shell: PowerShell on Windows, bash elsewhere. The
     * terminal runs in the project, so the CLI is not looked up by name there.
     */
    buildInitCommand(executable: string): string {
      return isWindows
        ? `& '${executable.replace(/'/g, "''")}' init`
        : `'${executable.replace(/'/g, `'\\''`)}' init`;
    },
  };
}
