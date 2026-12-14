import path from 'node:path';

import {
  managedClaudeSettingsPath,
  readClaudeSettingsFile,
} from '@/modules/providers/services/claude-settings-file.service.js';
import type { AnyRecord, ProviderModelOption } from '@/shared/types.js';
import { readStringArray, resolveClaudeUserSettingsPath } from '@/shared/utils.js';

/**
 * The model restrictions the Claude CLI applies from its settings files.
 *
 * `available` is the allowlist (`availableModels`); `undefined` means there is
 * none, an empty list means only the default model may be used. `match` is
 * `availableModelsMatch`. `denied` is `deniedModels`.
 */
export type ClaudeModelRestrictions = {
  available?: string[];
  match: 'prefix' | 'exact';
  denied: string[];
};

/** The settings files to read; tests point these at temporary files. */
type ClaudeModelRestrictionPaths = {
  /** Managed sources, highest precedence first. */
  managed: string[];
  user: string;
};

/** A model name reduced to what the restrictions compare: family and version. */
type ClaudeModelName = { family: string; version: string };

const CLAUDE_MODEL_FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];

// "opus", "opus-4-5", "claude-opus-5-5", "claude-haiku-4-5-20251001" and a
// provider-prefixed id such as "us.anthropic.claude-opus-5-5-v1:0".
const CLAUDE_MODEL_NAME_PATTERN = new RegExp(
  `(?:^|\\.)(?:claude-)?(${CLAUDE_MODEL_FAMILIES.join('|')})(?:-(\\d[\\w.:-]*))?$`,
);

/**
 * Reads the family and version out of a model name, or `null` when the name is
 * not one this code can place: a custom gateway name, or an entry with a path
 * in front of the id, which by the CLI's rule does not cover the plain id.
 */
const parseClaudeModelName = (name: string): ClaudeModelName | null => {
  const normalized = name.trim().toLowerCase().replace(/\[1m\]$/, '');
  if (normalized.includes('/')) {
    return null;
  }

  const match = CLAUDE_MODEL_NAME_PATTERN.exec(normalized);
  return match ? { family: match[1], version: match[2] ?? '' } : null;
};

/**
 * Whether an allowlist entry's version covers a model's version.
 *
 * With "prefix" matching an entry also allows every id that extends it, so
 * `claude-opus-5` allows `claude-opus-5-5`. With "exact" it still allows the
 * dated ids of its own version, but not a later minor version.
 */
const versionIsAllowed = (version: string, entryVersion: string, match: 'prefix' | 'exact'): boolean => {
  if (version === entryVersion) {
    return true;
  }
  if (version.startsWith(`${entryVersion}-`)) {
    const extension = version.slice(entryVersion.length + 1);
    return match === 'prefix' || !/^\d{1,2}(?:-|$)/.test(extension);
  }

  // A dated entry names one version; the picker lists that version undated.
  return entryVersion.startsWith(`${version}-`) && /^\d{8}/.test(entryVersion.slice(version.length + 1));
};

/** The first managed file that defines `key` decides it; managed sources never merge. */
const readManagedSetting = (managedSettings: AnyRecord[], key: string): unknown =>
  managedSettings.find((settings) => settings[key] !== undefined)?.[key];

const defaultRestrictionPaths = (): ClaudeModelRestrictionPaths => {
  const userSettingsPath = resolveClaudeUserSettingsPath();
  return {
    // Server-managed settings, which the CLI caches next to the user's own
    // settings, come before the file an administrator installs on the machine.
    managed: [path.join(path.dirname(userSettingsPath), 'remote-settings.json'), managedClaudeSettingsPath()],
    user: userSettingsPath,
  };
};

/**
 * Applies the Claude CLI's model restrictions to the model picker.
 *
 * The CLI enforces `availableModels` and `deniedModels` itself: a model that is
 * not allowed is replaced when the session starts. The picker used to offer
 * such models anyway and showed them as selected, so people believed they ran
 * a model they did not.
 *
 * Used by the Claude models adapter (claude-models.provider.ts). Not read:
 * restrictions delivered through macOS or Windows device management, and a
 * project's own settings, since the picker has no project.
 */
export const claudeModelRestrictionsService = {
  /** Reads the restrictions in force, or `null` when no file sets any. */
  async read(paths: ClaudeModelRestrictionPaths = defaultRestrictionPaths()): Promise<ClaudeModelRestrictions | null> {
    const [userFile, ...managedFiles] = await Promise.all([
      readClaudeSettingsFile(paths.user),
      ...paths.managed.map((managedPath) => readClaudeSettingsFile(managedPath)),
    ]);
    const managedSettings = managedFiles.map((file) => file.settings);

    // A managed allowlist is applied as it stands and the user's own is then
    // ignored. The other two settings are read from managed settings only.
    const available = readStringArray(readManagedSetting(managedSettings, 'availableModels'))
      ?? readStringArray(userFile.settings.availableModels);
    const denied = readStringArray(readManagedSetting(managedSettings, 'deniedModels')) ?? [];
    if (available === undefined && denied.length === 0) {
      return null;
    }

    return {
      ...(available ? { available } : {}),
      match: readManagedSetting(managedSettings, 'availableModelsMatch') === 'exact' ? 'exact' : 'prefix',
      denied,
    };
  },

  /**
   * Keeps the picker rows the restrictions allow.
   *
   * "Default" always stays: the CLI resolves it to a model the account may
   * use. A row whose name cannot be placed in a model family stays too, since
   * hiding a model that is allowed is worse than showing one the CLI replaces.
   */
  filterOptions(options: ProviderModelOption[], restrictions: ClaudeModelRestrictions | null): ProviderModelOption[] {
    if (!restrictions) {
      return options;
    }

    const allowed = restrictions.available
      ?.map(parseClaudeModelName)
      .filter((entry): entry is ClaudeModelName => entry !== null);
    const denied = restrictions.denied
      .map(parseClaudeModelName)
      .filter((entry): entry is ClaudeModelName => entry !== null);

    const isAllowed = (value: string): boolean => {
      if (value === 'default') {
        return true;
      }
      // "best" names whichever model the release and the account settle on. An
      // allowlist cannot name it, so with one in force the CLI does not offer it.
      if (value === 'best') {
        return allowed === undefined;
      }
      // "opusplan" plans with Opus and works with Sonnet, so it needs both.
      if (value === 'opusplan') {
        return isAllowed('opus') && isAllowed('sonnet');
      }

      const model = parseClaudeModelName(value);
      if (!model) {
        return true;
      }

      const familyEntries = (entries: ClaudeModelName[]) => entries.filter((entry) => entry.family === model.family);
      // A family alias ("opus") is blocked only by its own name: with single
      // versions blocked, the CLI steps down to one that is allowed.
      const isDenied = familyEntries(denied).some((entry) => entry.version === '' || (
        model.version !== ''
        && (model.version === entry.version || model.version.startsWith(`${entry.version}-`))
      ));
      if (isDenied) {
        return false;
      }
      if (allowed === undefined) {
        return true;
      }

      // The alias resolves to the newest version the list allows, so any entry
      // of its family keeps it.
      return familyEntries(allowed).some((entry) => model.version === ''
        || entry.version === ''
        || versionIsAllowed(model.version, entry.version, restrictions.match));
    };

    return options.filter((option) => isAllowed(option.value));
  },
};
