import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { readObjectRecord, readOptionalString, resolveClaudeUserSettingsPath } from '@/shared/utils.js';

/** The alias that names no model of its own; a setting that holds it configures nothing. */
const DEFAULT_MODEL_ALIAS = 'default';

type ClaudeSettingsFile = {
  model?: string;
  envModel?: string;
};

/** Reads the two places one settings file can name a model, or nothing when the file is missing or not JSON. */
async function readSettingsFile(filePath: string): Promise<ClaudeSettingsFile> {
  try {
    const settings = readObjectRecord(JSON.parse(await readFile(filePath, 'utf8')));
    return {
      model: readOptionalString(settings?.model),
      envModel: readOptionalString(readObjectRecord(settings?.env)?.ANTHROPIC_MODEL),
    };
  } catch {
    return {};
  }
}

/**
 * The model the Claude CLI starts a session with when it is given none: the
 * one the user configured, or undefined when they configured nothing.
 *
 * The CLI looks, in this order, at `ANTHROPIC_MODEL` in the `env` block of
 * its settings files, at `ANTHROPIC_MODEL` in the environment it inherits
 * (the server's, which is forwarded whole), and at `model` in its settings
 * files. Among the files the project's `.claude/settings.local.json` wins
 * over its `.claude/settings.json`, which wins over the user's file.
 *
 * Used by the Claude runtime for the picker's "Default": an explicit
 * `--model default` skips all of the above and asks for the account's
 * default, which a gateway that serves its own model names does not have.
 */
export async function readClaudeConfiguredModel(
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const filePaths = [
    ...(cwd
      ? [path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json')]
      : []),
    resolveClaudeUserSettingsPath(),
  ];
  const files = await Promise.all(filePaths.map(readSettingsFile));

  const configured = files.find((file) => file.envModel)?.envModel
    ?? readOptionalString(environment.ANTHROPIC_MODEL)
    ?? files.find((file) => file.model)?.model;

  return configured && configured !== DEFAULT_MODEL_ALIAS ? configured : undefined;
}
