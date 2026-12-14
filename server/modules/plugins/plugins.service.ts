import { AppError } from '@/shared/utils.js';

type PluginManifest = Record<string, unknown> & {
  name: string;
  dirName?: string;
  enabled?: boolean;
  server?: unknown;
};

type PluginConfig = Record<string, { enabled?: boolean; secrets?: Record<string, unknown> }>;

type PluginDependencies = {
  scanPlugins(): PluginManifest[];
  readConfig(): PluginConfig;
  saveConfig(config: PluginConfig): void;
  getPluginDirectory(pluginName: string): string | null;
  getPluginsDirectory(): string;
  resolveAsset(pluginName: string, assetPath: string): string | null;
  assetIsFile(assetPath: string): boolean;
  contentType(assetPath: string): string;
  /**
   * The environment git runs in to clone or pull `remoteUrl` for one user:
   * their stored forge token when the repository is on that Forgejo instance,
   * the server user's own credentials otherwise.
   */
  resolveGitEnvironment(remoteUrl: string, userId: number): NodeJS.ProcessEnv;
  /** The URL an installed plugin's checkout pulls from, or null when it has no remote. */
  getRemoteUrl(pluginName: string): Promise<string | null>;
  install(url: string, gitEnvironment: NodeJS.ProcessEnv): Promise<unknown>;
  /** `gitEnvironment` is undefined for a checkout without a remote: git then explains what is missing. */
  update(pluginName: string, gitEnvironment: NodeJS.ProcessEnv | undefined): Promise<unknown>;
  uninstall(pluginName: string): Promise<unknown>;
  startServer(pluginName: string, pluginDirectory: string, serverConfig: unknown): Promise<number>;
  stopServer(pluginName: string): Promise<void>;
  getServerPort(pluginName: string): number | undefined;
  isServerRunning(pluginName: string): boolean;
  joinPath(...parts: string[]): string;
  logError(message: string, error: unknown): void;
};

function validatePluginName(pluginName: string): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(pluginName)) {
    throw new AppError('Invalid plugin name', { code: 'INVALID_PLUGIN_NAME', statusCode: 400 });
  }
}

function normalizePluginManifest(value: unknown): PluginManifest {
  if (typeof value !== 'object' || value === null) {
    throw new AppError('Plugin manifest is invalid', {
      code: 'INVALID_PLUGIN_MANIFEST',
      statusCode: 400,
    });
  }
  const manifest = value as Record<string, unknown>;
  if (typeof manifest.name !== 'string') {
    throw new AppError('Plugin manifest is missing its name', {
      code: 'INVALID_PLUGIN_MANIFEST',
      statusCode: 400,
    });
  }
  return manifest as PluginManifest;
}

/** Creates plugin-management workflows around loader and process adapters. */
export function createPluginsService(dependencies: PluginDependencies) {
  async function startServerIfAvailable(plugin: PluginManifest): Promise<void> {
    if (!plugin.server || dependencies.isServerRunning(plugin.name)) return;
    const pluginDirectory = dependencies.getPluginDirectory(plugin.name);
    if (!pluginDirectory) return;
    try {
      await dependencies.startServer(plugin.name, pluginDirectory, plugin.server);
    } catch (error) {
      dependencies.logError(`Failed to start plugin server for ${plugin.name}`, error);
    }
  }

  return {
    list() {
      return {
        plugins: dependencies.scanPlugins().map((plugin) => ({
          ...plugin,
          serverRunning: plugin.server ? dependencies.isServerRunning(plugin.name) : false,
        })),
      };
    },
    getManifest(pluginName: string) {
      validatePluginName(pluginName);
      const plugin = dependencies.scanPlugins().find((candidate) => candidate.name === pluginName);
      if (!plugin) throw new AppError('Plugin not found', { code: 'PLUGIN_NOT_FOUND', statusCode: 404 });
      return plugin;
    },
    resolveAsset(pluginName: string, assetPath: string) {
      validatePluginName(pluginName);
      if (!assetPath) throw new AppError('No asset path specified', { code: 'PLUGIN_ASSET_REQUIRED', statusCode: 400 });
      const resolvedPath = dependencies.resolveAsset(pluginName, assetPath);
      if (!resolvedPath || !dependencies.assetIsFile(resolvedPath)) {
        throw new AppError('Asset not found', { code: 'PLUGIN_ASSET_NOT_FOUND', statusCode: 404 });
      }
      return { path: resolvedPath, contentType: dependencies.contentType(resolvedPath) };
    },
    async setEnabled(pluginName: string, enabled: unknown) {
      validatePluginName(pluginName);
      if (typeof enabled !== 'boolean') {
        throw new AppError('"enabled" must be a boolean', { code: 'INVALID_PLUGIN_ENABLED', statusCode: 400 });
      }
      const plugin = this.getManifest(pluginName);
      const config = dependencies.readConfig();
      config[pluginName] = { ...config[pluginName], enabled };
      dependencies.saveConfig(config);
      if (plugin.server && enabled) await startServerIfAvailable(plugin);
      if (plugin.server && !enabled && dependencies.isServerRunning(pluginName)) {
        await dependencies.stopServer(pluginName);
      }
      return { success: true, name: pluginName, enabled };
    },
    /** `userId` is the user installing the plugin: their stored Forgejo token authenticates a private repository on that instance. */
    async install(urlInput: unknown, userId: number) {
      const url = typeof urlInput === 'string' ? urlInput.trim() : '';
      if (!url || (!url.startsWith('https://') && !url.startsWith('git@'))) {
        throw new AppError('URL must start with https:// or git@', { code: 'INVALID_PLUGIN_URL', statusCode: 400 });
      }
      const gitEnvironment = dependencies.resolveGitEnvironment(url, userId);
      const plugin = normalizePluginManifest(await dependencies.install(url, gitEnvironment));
      await startServerIfAvailable(plugin);
      return { success: true, plugin };
    },
    /** `userId` is the user updating the plugin; see `install`. */
    async update(pluginName: string, userId: number) {
      validatePluginName(pluginName);
      // Resolved before the server is stopped: reading the remote cannot fail the update.
      const remoteUrl = await dependencies.getRemoteUrl(pluginName);
      const gitEnvironment = remoteUrl ? dependencies.resolveGitEnvironment(remoteUrl, userId) : undefined;
      const wasRunning = dependencies.isServerRunning(pluginName);
      if (wasRunning) await dependencies.stopServer(pluginName);
      let updatedManifest: unknown;
      try {
        updatedManifest = await dependencies.update(pluginName, gitEnvironment);
      } catch (error) {
        // A failed update must not leave the plugin's server stopped. It is
        // restarted from whatever is on disk: the previous version when the
        // pull itself failed, the pulled one when npm install or the build
        // failed after it.
        if (wasRunning) {
          const previousPlugin = dependencies.scanPlugins().find((candidate) => candidate.name === pluginName);
          if (previousPlugin) await startServerIfAvailable(previousPlugin);
        }
        throw error;
      }
      const plugin = normalizePluginManifest(updatedManifest);
      if (wasRunning) await startServerIfAvailable(plugin);
      return { success: true, plugin };
    },
    async prepareRpc(pluginName: string) {
      validatePluginName(pluginName);
      let port = dependencies.getServerPort(pluginName);
      if (!port) {
        const plugin = this.getManifest(pluginName);
        if (!plugin.server) throw new AppError('Plugin server is not running', { code: 'PLUGIN_SERVER_UNAVAILABLE', statusCode: 503 });
        if (!plugin.enabled) throw new AppError('Plugin is disabled', { code: 'PLUGIN_DISABLED', statusCode: 503 });
        const pluginDirectory = dependencies.joinPath(
          dependencies.getPluginsDirectory(),
          plugin.dirName ?? plugin.name,
        );
        port = await dependencies.startServer(pluginName, pluginDirectory, plugin.server);
      }
      const secrets = dependencies.readConfig()[pluginName]?.secrets ?? {};
      return { port, secrets };
    },
    async uninstall(pluginName: string) {
      validatePluginName(pluginName);
      if (dependencies.isServerRunning(pluginName)) await dependencies.stopServer(pluginName);
      await dependencies.uninstall(pluginName);
      return { success: true, name: pluginName };
    },
  };
}
