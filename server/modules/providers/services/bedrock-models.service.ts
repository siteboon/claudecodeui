import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { defaultProvider } from '@aws-sdk/credential-provider-node';

import { appConfigDb } from '@/modules/database/index.js';
import type {
  BedrockFoundationModel,
  BedrockInferenceProfile,
  BedrockTarget,
  LLMProvider,
  ProviderModelOption,
  ProviderModelsBedrockSource,
} from '@/shared/types.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

/** The AWS credentials a request is signed with. */
type AwsCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
};

/**
 * The Bedrock list calls a catalog build may make. The AWS credentials are
 * resolved on the first call, and a build that makes none needs none.
 */
type BedrockListing = {
  /** Active system-defined inference profiles of the Region, every vendor. */
  listInferenceProfiles(): Promise<BedrockInferenceProfile[]>;
  /** Foundation models of one vendor (`Anthropic`, `OpenAI`) in the Region. */
  listFoundationModels(vendor: string): Promise<BedrockFoundationModel[]>;
  /** Ids of the models the Mantle endpoint reports as available to the account. */
  listMantleModelIds(): Promise<string[]>;
};

type BedrockCatalogRequest = {
  provider: LLMProvider;
  target: BedrockTarget;
  /** Asks Bedrock again even when a stored catalog matches the target. */
  refresh?: boolean;
  /**
   * Maps Bedrock's listings to the provider's model options. A thrown error
   * leaves the last stored options in place. A returned `error` stores the
   * options and reports that Bedrock could not confirm them.
   */
  build(bedrock: BedrockListing): Promise<{ options: ProviderModelOption[]; error?: string }>;
};

/** One provider's catalog as `app_config` holds it, JSON-encoded. */
type StoredBedrockCatalog = {
  /** Endpoint, Region and profile the listing was made for. */
  key: string;
  refreshedAt: string | null;
  options: ProviderModelOption[] | null;
  error?: string;
};

type BedrockModelsServiceDependencies = {
  settings?: Pick<typeof appConfigDb, 'get' | 'set'>;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /**
   * Resolves the credentials of a named AWS profile. The default runs the AWS
   * SDK's credential chain for the profile over the shared files `env` names.
   */
  resolveProfileCredentials?: (profile: string) => Promise<AwsCredentials>;
};

const BEDROCK_REQUEST_TIMEOUT_MS = 20_000;

const bedrockCatalogConfigKey = (provider: LLMProvider): string => `provider_models_bedrock:${provider}`;

const sha256Hex = (data: string): string => createHash('sha256').update(data).digest('hex');

const hmacSha256 = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding, which a Signature Version 4 canonical query string requires. */
const encodeRfc3986 = (value: string): string => (
  encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
);

const readArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const readErrorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Reads one section of an AWS shared file (`credentials` or `config`) as
 * lower-cased keys. A missing file or section reads as empty.
 */
const readAwsFileSection = async (filePath: string, section: string): Promise<Record<string, string>> => {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch {
    return {};
  }

  const values: Record<string, string> = {};
  let currentSection: string | null = null;
  for (const line of text.split('\n')) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (header) {
      currentSection = header[1].trim();
      continue;
    }
    const pair = line.match(/^\s*([A-Za-z_]+)\s*=\s*(.*?)\s*$/);
    if (pair && currentSection === section) {
      values[pair[1].toLowerCase()] = pair[2];
    }
  }
  return values;
};

const parseStoredCatalog = (raw: string | null): StoredBedrockCatalog | null => {
  if (!raw) {
    return null;
  }
  try {
    const stored = readObjectRecord(JSON.parse(raw));
    if (typeof stored?.key !== 'string') {
      return null;
    }
    return {
      key: stored.key,
      refreshedAt: typeof stored.refreshedAt === 'string' ? stored.refreshedAt : null,
      options: Array.isArray(stored.options) ? stored.options as ProviderModelOption[] : null,
      ...(typeof stored.error === 'string' ? { error: stored.error } : {}),
    };
  } catch {
    return null;
  }
};

/**
 * Creates the service that lists Amazon Bedrock's models for the Claude and
 * Codex model adapters and keeps each provider's catalog in `app_config`.
 *
 * A catalog is listed on the first read for a target and on a forced refresh.
 * Every other read answers from the stored copy. The adapters call this on
 * each catalog read, and a read must not wait on AWS.
 *
 * Requests are signed with Signature Version 4. With no profile named, the
 * keys in the environment sign. A named profile, or `default`, is resolved by
 * the AWS SDK's credential chain: static keys, SSO, an assumed role,
 * `credential_process`, a web identity token, or container and instance
 * metadata.
 */
export const createBedrockModelsService = (dependencies: BedrockModelsServiceDependencies = {}) => {
  const settings = dependencies.settings ?? appConfigDb;
  const fetchImpl = dependencies.fetch ?? fetch;
  const env = dependencies.env ?? process.env;
  const now = dependencies.now ?? (() => new Date());
  const resolveProfileCredentials = dependencies.resolveProfileCredentials ?? (async (profile: string) => {
    const credentialsPath = readOptionalString(env.AWS_SHARED_CREDENTIALS_FILE);
    const configPath = readOptionalString(env.AWS_CONFIG_FILE);
    const { accessKeyId, secretAccessKey, sessionToken } = await defaultProvider({
      profile,
      ...(credentialsPath ? { filepath: credentialsPath } : {}),
      ...(configPath ? { configFilepath: configPath } : {}),
      // The SDK keeps a parsed shared file for the life of the process. A
      // refresh reads the files again and picks up rotated keys.
      ignoreCache: true,
    })();
    return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
  });

  /** Catalog builds under way, shared by the reads that arrive while one runs. */
  const buildsInFlight = new Map<string, Promise<{ options: ProviderModelOption[] | null; source: ProviderModelsBedrockSource }>>();

  const readCredentials = async (target: BedrockTarget, profile: string): Promise<AwsCredentials> => {
    // Keys in the environment are used only when nothing names a profile.
    const namesProfile = Boolean(target.profile || readOptionalString(env.AWS_PROFILE));
    const envAccessKeyId = readOptionalString(env.AWS_ACCESS_KEY_ID);
    const envSecretAccessKey = readOptionalString(env.AWS_SECRET_ACCESS_KEY);
    if (!namesProfile && envAccessKeyId && envSecretAccessKey) {
      const sessionToken = readOptionalString(env.AWS_SESSION_TOKEN);
      return { accessKeyId: envAccessKeyId, secretAccessKey: envSecretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
    }

    try {
      return await resolveProfileCredentials(profile);
    } catch (error) {
      throw new Error(`AWS credentials for profile "${profile}" could not be resolved: ${readErrorMessage(error)}`);
    }
  };

  /** The Region of a profile in the shared config file, where a section is `[default]` or `[profile <name>]`. */
  const readProfileRegion = async (profile: string): Promise<string | undefined> => {
    const configPath = readOptionalString(env.AWS_CONFIG_FILE) ?? path.join(os.homedir(), '.aws', 'config');
    const section = await readAwsFileSection(configPath, profile === 'default' ? 'default' : `profile ${profile}`);
    return readOptionalString(section.region);
  };

  /**
   * Sends one Signature Version 4 `GET` and returns the JSON body. `path` and
   * `query` hold plain ASCII in every call below, and the path needs no encoding.
   */
  const signedGetJson = async (
    request: { host: string; path: string; query?: Record<string, string>; service: string },
    region: string,
    credentials: AwsCredentials,
  ): Promise<Record<string, unknown>> => {
    const amzDate = now().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const signedHeaders: Record<string, string> = {
      host: request.host,
      'x-amz-date': amzDate,
      ...(credentials.sessionToken ? { 'x-amz-security-token': credentials.sessionToken } : {}),
    };
    const headerNames = Object.keys(signedHeaders).sort();
    const canonicalQuery = Object.entries(request.query ?? {})
      .map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`)
      .sort()
      .join('&');
    const canonicalRequest = [
      'GET',
      request.path,
      canonicalQuery,
      headerNames.map((name) => `${name}:${signedHeaders[name]}\n`).join(''),
      headerNames.join(';'),
      sha256Hex(''),
    ].join('\n');
    const day = amzDate.slice(0, 8);
    const scope = `${day}/${region}/${request.service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const signingKey = [day, region, request.service, 'aws4_request'].reduce<string | Buffer>(
      (key, part) => hmacSha256(key, part),
      `AWS4${credentials.secretAccessKey}`,
    );
    const signature = hmacSha256(signingKey, stringToSign).toString('hex');

    // `fetch` sets Host itself. It is signed and left out of the headers sent.
    const { host: _host, ...sentHeaders } = signedHeaders;
    const response = await fetchImpl(
      `https://${request.host}${request.path}${canonicalQuery ? `?${canonicalQuery}` : ''}`,
      {
        headers: {
          ...sentHeaders,
          authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, `
            + `SignedHeaders=${headerNames.join(';')}, Signature=${signature}`,
        },
        signal: AbortSignal.timeout(BEDROCK_REQUEST_TIMEOUT_MS),
      },
    );
    const body = readObjectRecord(await response.json().catch(() => null)) ?? {};
    if (!response.ok) {
      // The control plane answers `{ message }`, Mantle answers `{ error: { message } }`.
      const detail = readOptionalString(body.message)
        ?? readOptionalString(body.Message)
        ?? readOptionalString(readObjectRecord(body.error)?.message);
      throw new Error(
        `Amazon Bedrock answered ${response.status} for ${request.host}${request.path}${detail ? `: ${detail}` : ''}`,
      );
    }
    return body;
  };

  const createListing = (target: BedrockTarget, profile: string, region: string): BedrockListing => {
    let credentials: Promise<AwsCredentials> | null = null;
    const get = async (request: Parameters<typeof signedGetJson>[0]) => {
      credentials ??= readCredentials(target, profile);
      return signedGetJson(request, region, await credentials);
    };

    return {
      async listInferenceProfiles() {
        const profiles: BedrockInferenceProfile[] = [];
        let nextToken: string | undefined;
        do {
          const page = await get({
            host: `bedrock.${region}.amazonaws.com`,
            path: '/inference-profiles',
            query: { maxResults: '1000', ...(nextToken ? { nextToken } : {}) },
            service: 'bedrock',
          });
          for (const entry of readArray(page.inferenceProfileSummaries)) {
            const summary = readObjectRecord(entry);
            const id = readOptionalString(summary?.inferenceProfileId);
            // Every model of a profile is the same foundation model in another Region.
            const modelArn = readOptionalString(readObjectRecord(readArray(summary?.models)[0])?.modelArn);
            if (!id || !modelArn || summary?.status !== 'ACTIVE') {
              continue;
            }
            profiles.push({
              id,
              description: readOptionalString(summary.description) ?? '',
              modelId: modelArn.slice(modelArn.lastIndexOf('/') + 1),
              createdAt: readOptionalString(summary.createdAt) ?? '',
            });
          }
          nextToken = readOptionalString(page.nextToken);
        } while (nextToken);
        return profiles;
      },

      async listFoundationModels(vendor) {
        const page = await get({
          host: `bedrock.${region}.amazonaws.com`,
          path: '/foundation-models',
          query: { byProvider: vendor },
          service: 'bedrock',
        });
        const models: BedrockFoundationModel[] = [];
        for (const entry of readArray(page.modelSummaries)) {
          const summary = readObjectRecord(entry);
          const id = readOptionalString(summary?.modelId);
          if (!id) {
            continue;
          }
          models.push({
            id,
            name: readOptionalString(summary?.modelName) ?? id,
            legacy: readObjectRecord(summary?.modelLifecycle)?.status === 'LEGACY',
          });
        }
        return models;
      },

      async listMantleModelIds() {
        const page = await get({
          host: `bedrock-mantle.${region}.api.aws`,
          path: '/v1/models',
          service: 'bedrock-mantle',
        });
        const ids: string[] = [];
        for (const entry of readArray(page.data)) {
          const model = readObjectRecord(entry);
          const id = readOptionalString(model?.id);
          // Mantle marks a model the account cannot call, for instance under
          // its data retention mode, as `unavailable`.
          if (id && (model?.status === undefined || model.status === 'available')) {
            ids.push(id);
          }
        }
        return ids;
      },
    };
  };

  const toResult = (
    stored: StoredBedrockCatalog,
    region: string,
  ): { options: ProviderModelOption[] | null; source: ProviderModelsBedrockSource } => ({
    options: stored.options,
    source: {
      region,
      refreshedAt: stored.refreshedAt,
      ...(stored.error ? { error: stored.error } : {}),
    },
  });

  /**
   * Returns one provider's Bedrock catalog: the stored copy when it was listed
   * for the same endpoint, Region and profile, a fresh listing otherwise.
   * `options` is null when Bedrock has never been listed for the target, and
   * the adapter then answers with its own fallback.
   */
  const loadCatalog = async (
    request: BedrockCatalogRequest,
  ): Promise<{ options: ProviderModelOption[] | null; source: ProviderModelsBedrockSource }> => {
    const { provider, target } = request;
    const profile = target.profile ?? readOptionalString(env.AWS_PROFILE) ?? 'default';
    const region = target.region
      ?? readOptionalString(env.AWS_REGION)
      ?? readOptionalString(env.AWS_DEFAULT_REGION)
      ?? await readProfileRegion(profile)
      ?? 'us-east-1';
    const key = `${target.endpoint}|${region}|${profile}`;

    const stored = parseStoredCatalog(settings.get(bedrockCatalogConfigKey(provider)));
    const current = stored?.key === key ? stored : null;
    if (current && !request.refresh) {
      return toResult(current, region);
    }

    const buildKey = `${provider}|${key}`;
    let build = buildsInFlight.get(buildKey);
    if (!build) {
      build = (async () => {
        let next: StoredBedrockCatalog;
        try {
          const built = await request.build(createListing(target, profile, region));
          if (built.options.length === 0) {
            throw new Error(`Amazon Bedrock lists no ${provider} model in ${region}.`);
          }
          next = {
            key,
            // A listing Bedrock could not confirm keeps the time of the last one it did.
            refreshedAt: built.error ? current?.refreshedAt ?? null : now().toISOString(),
            options: built.options,
            ...(built.error ? { error: built.error } : {}),
          };
        } catch (error) {
          next = {
            key,
            refreshedAt: current?.refreshedAt ?? null,
            options: current?.options ?? null,
            error: readErrorMessage(error),
          };
        }
        settings.set(bedrockCatalogConfigKey(provider), JSON.stringify(next));
        return toResult(next, region);
      })().finally(() => {
        buildsInFlight.delete(buildKey);
      });
      buildsInFlight.set(buildKey, build);
    }
    return build;
  };

  return { loadCatalog };
};

/** Shared Bedrock models service used by the Claude and Codex model adapters. */
export const bedrockModelsService = createBedrockModelsService();
