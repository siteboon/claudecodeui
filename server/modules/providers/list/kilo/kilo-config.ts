import { constants as fsConstants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  readObjectRecord,
  readOptionalString,
  stripJsonComments,
  stripTrailingCommas,
} from '@/shared/utils.js';

/**
 * Global Kilo config files, in the order the CLI loads them. Kilo still reads
 * OpenCode's names (it is an OpenCode fork), so those legacy files come after
 * the Kilo ones.
 */
const KILO_CONFIG_FILES = ['config.json', 'kilo.json', 'kilo.jsonc', 'opencode.json', 'opencode.jsonc'];

/** Config files Kilo reads from `KILO_CONFIG_DIR`. */
const KILO_DIR_CONFIG_FILES = ['kilo.json', 'kilo.jsonc', 'opencode.json', 'opencode.jsonc'];

/** v1 declares providers under `provider`, v2 under `providers`. */
const PROVIDER_SECTION_KEYS = ['provider', 'providers'] as const;

/** v2 keeps the key in `settings`, v1 in `options`. */
const API_KEY_SECTION_KEYS = ['settings', 'options'];

const WHOLE_ENV_TOKEN = /^\{env:([^}]+)\}$/;
const WHOLE_FILE_TOKEN = /^\{file:([^}]+)\}$/;

/**
 * One config source Kilo could load. Produced by [[readKiloConfigs]] and
 * consumed by [[listConfiguredProviders]] (Kilo auth).
 */
export type KiloConfigSource = {
  config: Record<string, unknown>;
  /** Directory relative `{file:}` paths resolve against; null for inline config. */
  sourceDir: string | null;
};

export type KiloFileCredential = { kind: 'file'; path: string; sourceDir: string | null };

/**
 * What a provider's `apiKey` points at. The key itself is never carried.
 * Classified here for Kilo auth, which checks only whether it resolves.
 */
export type KiloCredential =
  | { kind: 'none' }
  | { kind: 'literal' }
  | { kind: 'env'; name: string }
  | KiloFileCredential;

/** One provider a Kilo config declares, with its credential classification, for Kilo auth. */
export type KiloConfiguredProvider = {
  id: string;
  section: (typeof PROVIDER_SECTION_KEYS)[number];
  credential: KiloCredential;
};

const NO_CREDENTIAL: KiloCredential = { kind: 'none' };

/** Kilo accepts JSONC in its config files and inline config. */
const parseKiloJsonc = (content: string): Record<string, unknown> | null => {
  try {
    return readObjectRecord(JSON.parse(stripTrailingCommas(stripJsonComments(content))));
  } catch {
    return null;
  }
};

const readConfigFile = async (
  filePath: string,
): Promise<KiloConfigSource | null> => {
  try {
    const config = parseKiloJsonc(await readFile(filePath, 'utf8'));
    return config ? { config, sourceDir: path.dirname(filePath) } : null;
  } catch {
    // A missing or unreadable file contributes nothing.
    return null;
  }
};

/** An XDG base directory, falling back to its default under the home directory. */
const readXdgDir = (envKey: string, ...fallback: string[]): string =>
  readOptionalString(process.env[envKey]) ?? path.join(os.homedir(), ...fallback);

/** Kilo's global config directory, under `XDG_CONFIG_HOME` or `~/.config`. */
const getKiloGlobalConfigDir = (): string => path.join(readXdgDir('XDG_CONFIG_HOME', '.config'), 'kilo');

/**
 * Kilo's data directory, which holds `auth.json` and `kilo.db`, under
 * `XDG_DATA_HOME` or `~/.local/share`. Used by Kilo auth, which reads the
 * auth store there.
 */
export const getKiloDataDir = (): string => path.join(readXdgDir('XDG_DATA_HOME', '.local', 'share'), 'kilo');

/**
 * Reads the global config files, `KILO_CONFIG_DIR`, `KILO_CONFIG` (a file
 * path) and `KILO_CONFIG_CONTENT` (inline config). Malformed or unreadable
 * sources are skipped rather than failing the caller. Used by Kilo auth, which
 * classifies the provider keys the sources declare.
 */
export const readKiloConfigs = async (): Promise<KiloConfigSource[]> => {
  const configDir = getKiloGlobalConfigDir();
  const filePaths = KILO_CONFIG_FILES.map((fileName) => path.join(configDir, fileName));

  const extraConfigDir = readOptionalString(process.env.KILO_CONFIG_DIR);
  if (extraConfigDir) {
    filePaths.push(...KILO_DIR_CONFIG_FILES.map((fileName) => path.join(path.resolve(extraConfigDir), fileName)));
  }

  const customConfigPath = readOptionalString(process.env.KILO_CONFIG);
  if (customConfigPath) {
    filePaths.push(path.resolve(customConfigPath));
  }

  const sources: KiloConfigSource[] = [];
  for (const filePath of filePaths) {
    const source = await readConfigFile(filePath);
    if (source) {
      sources.push(source);
    }
  }

  const inlineConfig = readOptionalString(process.env.KILO_CONFIG_CONTENT);
  const config = inlineConfig ? parseKiloJsonc(inlineConfig) : null;
  if (config) {
    sources.push({ config, sourceDir: null });
  }

  return sources;
};

/**
 * Classifies an `apiKey` value. Only a whole-value token is resolvable here;
 * a token inside a longer string depends on substitution this cannot verify,
 * so it fails closed. Note that Kilo itself honors a `{env:}` token only in
 * config it trusts, so an untrusted source's token may not resolve to a key
 * for Kilo either.
 */
const classifyApiKey = (value: unknown, sourceDir: string | null): KiloCredential => {
  if (typeof value !== 'string') {
    return NO_CREDENTIAL;
  }

  const trimmed = value.trim();
  const envMatch = WHOLE_ENV_TOKEN.exec(trimmed);
  if (envMatch) {
    return { kind: 'env', name: envMatch[1] };
  }

  const fileMatch = WHOLE_FILE_TOKEN.exec(trimmed);
  if (fileMatch) {
    return { kind: 'file', path: fileMatch[1], sourceDir };
  }

  if (!trimmed || trimmed.includes('{env:') || trimmed.includes('{file:')) {
    return NO_CREDENTIAL;
  }

  return { kind: 'literal' };
};

const readProviderCredential = (entry: unknown, sourceDir: string | null): KiloCredential => {
  const providerRecord = readObjectRecord(entry);
  for (const sectionKey of API_KEY_SECTION_KEYS) {
    const section = readObjectRecord(providerRecord?.[sectionKey]);
    const credential = classifyApiKey(section?.apiKey, sourceDir);
    if (credential.kind !== 'none') {
      return credential;
    }
  }

  return NO_CREDENTIAL;
};

/**
 * Lists every provider the configs declare, under either shape, with what its
 * `apiKey` points at. A provider declared in several places appears once per
 * declaration. Used by Kilo auth, which reports whether any of them holds a
 * usable key.
 */
export const listConfiguredProviders = (
  configs: KiloConfigSource[],
): KiloConfiguredProvider[] => {
  const providers: KiloConfiguredProvider[] = [];
  for (const { config, sourceDir } of configs) {
    for (const sectionKey of PROVIDER_SECTION_KEYS) {
      for (const [id, entry] of Object.entries(readObjectRecord(config[sectionKey]) ?? {})) {
        providers.push({ id, section: sectionKey, credential: readProviderCredential(entry, sourceDir) });
      }
    }
  }

  return providers;
};

/**
 * Resolves a `{file:}` path: `~` is the home directory, and a relative path
 * belongs to the config file that holds it. Inline config has no such file,
 * so a relative path there resolves to nothing.
 */
const resolveCredentialFilePath = ({ path: filePath, sourceDir }: KiloFileCredential): string | null => {
  if (filePath.startsWith('~')) {
    return path.join(os.homedir(), filePath.slice(1));
  }

  if (path.isAbsolute(filePath)) {
    return filePath;
  }

  return sourceDir ? path.resolve(sourceDir, filePath) : null;
};

/**
 * Whether a `{file:}` key file is present: a readable, non-empty regular file.
 * It is checked with `stat` and `access` only and never opened, so the key
 * stays out of this process. Used by Kilo auth, via `isCredentialPresent`.
 */
export const hasFileCredential = async (credential: KiloFileCredential): Promise<boolean> => {
  const resolvedPath = resolveCredentialFilePath(credential);
  if (!resolvedPath) {
    return false;
  }

  try {
    const stats = await stat(resolvedPath);
    if (!stats.isFile() || stats.size <= 0) {
      return false;
    }

    await access(resolvedPath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
};
