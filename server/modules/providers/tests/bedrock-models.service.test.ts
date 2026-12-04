import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createBedrockModelsService } from '@/modules/providers/services/bedrock-models.service.js';
import type { BedrockTarget, ProviderModelOption } from '@/shared/types.js';

// The keys of AWS's documentation. The signatures asserted below were computed
// from them by a separate implementation, one that reproduces the vectors of
// AWS's Signature Version 4 test suite.
const ACCESS_KEY_ID = 'AKIDEXAMPLE';
const SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const NOW = new Date('2026-12-03T00:00:00.000Z');

const EXAMPLE_CREDENTIALS = [
  '[example-profile]',
  `aws_access_key_id = ${ACCESS_KEY_ID}`,
  `aws_secret_access_key = ${SECRET_ACCESS_KEY}`,
  '',
].join('\n');

const RUNTIME_TARGET: BedrockTarget = { endpoint: 'runtime', profile: 'example-profile', region: 'us-east-1' };
const MANTLE_TARGET: BedrockTarget = { endpoint: 'mantle', profile: 'example-profile', region: 'us-east-1' };

const OPTION: ProviderModelOption = { value: 'us.example.model', label: 'Example' };

type RecordedRequest = { url: string; headers: Record<string, string> };

type ServiceHarness = {
  service: ReturnType<typeof createBedrockModelsService>;
  requests: RecordedRequest[];
  /** Mutable: a test changes it to move the clock. */
  clock: { now: Date };
};

/**
 * Builds the service over a temp credentials and config file, an in-memory
 * `app_config`, a fixed clock, and a `fetch` that answers from `respond`.
 * Named profiles go through the AWS SDK's credential chain over those files
 * unless `resolveProfileCredentials` replaces it.
 */
const withService = async (
  options: {
    credentials?: string;
    config?: string;
    env?: Record<string, string>;
    respond?: (url: URL) => { status?: number; body: unknown };
    resolveProfileCredentials?: (
      profile: string,
    ) => Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string }>;
  },
  run: (harness: ServiceHarness) => Promise<void>,
) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'bedrock-models-test-'));
  const credentialsPath = path.join(directory, 'credentials');
  const configPath = path.join(directory, 'config');
  await writeFile(credentialsPath, options.credentials ?? EXAMPLE_CREDENTIALS);
  await writeFile(configPath, options.config ?? '');

  const requests: RecordedRequest[] = [];
  const values = new Map<string, string>();
  const clock = { now: NOW };
  const service = createBedrockModelsService({
    settings: {
      get: (key) => values.get(key) ?? null,
      set: (key, value) => {
        values.set(key, value);
      },
    },
    env: { AWS_SHARED_CREDENTIALS_FILE: credentialsPath, AWS_CONFIG_FILE: configPath, ...options.env },
    ...(options.resolveProfileCredentials ? { resolveProfileCredentials: options.resolveProfileCredentials } : {}),
    now: () => clock.now,
    fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      requests.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } });
      const answer: { status?: number; body: unknown } = options.respond?.(new URL(String(input))) ?? { body: {} };
      return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
    }) as typeof fetch,
  });

  try {
    await run({ service, requests, clock });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test('a first read builds the catalog and later reads answer from the stored copy', async () => {
  await withService({}, async ({ service }) => {
    let builds = 0;
    const build = async () => {
      builds += 1;
      return { options: [OPTION] };
    };

    const first = await service.loadCatalog({ provider: 'claude', target: RUNTIME_TARGET, build });
    const second = await service.loadCatalog({ provider: 'claude', target: RUNTIME_TARGET, build });

    assert.equal(builds, 1);
    assert.deepEqual(first, {
      options: [OPTION],
      source: { region: 'us-east-1', refreshedAt: '2026-12-03T00:00:00.000Z' },
    });
    assert.deepEqual(second, first);
  });
});

test('a refresh builds again, and a catalog stored for another Region is not served', async () => {
  await withService({}, async ({ service, clock }) => {
    let builds = 0;
    const build = async () => {
      builds += 1;
      return { options: [{ ...OPTION, label: `Build ${builds}` }] };
    };
    await service.loadCatalog({ provider: 'claude', target: RUNTIME_TARGET, build });

    clock.now = new Date('2026-12-04T00:00:00.000Z');
    const refreshed = await service.loadCatalog({ provider: 'claude', target: RUNTIME_TARGET, refresh: true, build });
    assert.equal(refreshed.options?.[0].label, 'Build 2');
    assert.equal(refreshed.source.refreshedAt, '2026-12-04T00:00:00.000Z');

    const otherRegion = await service.loadCatalog({
      provider: 'claude',
      target: { ...RUNTIME_TARGET, region: 'us-west-2' },
      build,
    });
    assert.equal(otherRegion.options?.[0].label, 'Build 3');
    assert.equal(otherRegion.source.region, 'us-west-2');

    // Each provider has a catalog of its own.
    const codex = await service.loadCatalog({ provider: 'codex', target: { ...RUNTIME_TARGET, region: 'us-west-2' }, build });
    assert.equal(codex.options?.[0].label, 'Build 4');
  });
});

test('reads that arrive while a catalog is being built share that build', async () => {
  await withService({}, async ({ service }) => {
    let builds = 0;
    let finish: () => void = () => {};
    const build = async () => {
      builds += 1;
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { options: [OPTION] };
    };

    const reads = [
      service.loadCatalog({ provider: 'claude', target: RUNTIME_TARGET, build }),
      service.loadCatalog({ provider: 'claude', target: RUNTIME_TARGET, build }),
    ];
    await new Promise((resolve) => setImmediate(resolve));
    finish();
    const [first, second] = await Promise.all(reads);

    assert.equal(builds, 1);
    assert.deepEqual(first, second);
  });
});

test('a list call is signed with Signature Version 4 from the keys of the profile', async () => {
  await withService(
    { respond: () => ({ body: { inferenceProfileSummaries: [] } }) },
    async ({ service, requests }) => {
      await service.loadCatalog({
        provider: 'claude',
        target: RUNTIME_TARGET,
        build: async (bedrock) => {
          await bedrock.listInferenceProfiles();
          return { options: [OPTION] };
        },
      });

      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, 'https://bedrock.us-east-1.amazonaws.com/inference-profiles?maxResults=1000');
      assert.deepEqual(requests[0].headers, {
        'x-amz-date': '20261203T000000Z',
        authorization: 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261203/us-east-1/bedrock/aws4_request, '
          + 'SignedHeaders=host;x-amz-date, '
          + 'Signature=e1e6d0d56916f440db78af194f9ad3032f56852e07128f2601a886351b28670c',
      });
    },
  );
});

test('a session token of the profile is signed and sent, and Mantle is signed under its own service name', async () => {
  await withService(
    {
      credentials: `${EXAMPLE_CREDENTIALS}aws_session_token = EXAMPLESESSIONTOKEN\n`,
      respond: () => ({ body: { data: [] } }),
    },
    async ({ service, requests }) => {
      await service.loadCatalog({
        provider: 'codex',
        target: MANTLE_TARGET,
        build: async (bedrock) => {
          await bedrock.listMantleModelIds();
          return { options: [OPTION] };
        },
      });

      assert.equal(requests[0].url, 'https://bedrock-mantle.us-east-1.api.aws/v1/models');
      assert.deepEqual(requests[0].headers, {
        'x-amz-date': '20261203T000000Z',
        'x-amz-security-token': 'EXAMPLESESSIONTOKEN',
        authorization: 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261203/us-east-1/bedrock-mantle/aws4_request, '
          + 'SignedHeaders=host;x-amz-date;x-amz-security-token, '
          + 'Signature=f77e210bf9afea42f7cc94f4adf83312f25e1bb8f8533bbbf1a13066d3eb9fc5',
      });
    },
  );
});

test('inference profiles are read across pages: the active ones, each with the model it routes to', async () => {
  await withService(
    {
      respond: (url) => (url.searchParams.get('nextToken')
        ? {
          body: {
            inferenceProfileSummaries: [
              {
                inferenceProfileId: 'global.anthropic.claude-example-2',
                description: 'Routes requests globally.',
                status: 'ACTIVE',
                createdAt: '2026-11-06T06:22:39Z',
                models: [{ modelArn: 'arn:aws:bedrock:::foundation-model/anthropic.claude-example-2' }],
              },
            ],
          },
        }
        : {
          body: {
            nextToken: 'page+2/x=',
            inferenceProfileSummaries: [
              {
                inferenceProfileId: 'us.anthropic.claude-example-1-v1:0',
                description: 'Routes requests in the US.',
                status: 'ACTIVE',
                createdAt: '2026-02-03T19:06:46Z',
                models: [
                  { modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-example-1-v1:0' },
                  { modelArn: 'arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-example-1-v1:0' },
                ],
              },
              { inferenceProfileId: 'us.anthropic.claude-retired', status: 'DEPRECATED', models: [{ modelArn: 'x/y' }] },
            ],
          },
        }),
    },
    async ({ service, requests }) => {
      let profiles: unknown;
      await service.loadCatalog({
        provider: 'claude',
        target: RUNTIME_TARGET,
        build: async (bedrock) => {
          profiles = await bedrock.listInferenceProfiles();
          return { options: [OPTION] };
        },
      });

      assert.deepEqual(profiles, [
        {
          id: 'us.anthropic.claude-example-1-v1:0',
          description: 'Routes requests in the US.',
          modelId: 'anthropic.claude-example-1-v1:0',
          createdAt: '2026-02-03T19:06:46Z',
        },
        {
          id: 'global.anthropic.claude-example-2',
          description: 'Routes requests globally.',
          modelId: 'anthropic.claude-example-2',
          createdAt: '2026-11-06T06:22:39Z',
        },
      ]);
      // The token is RFC 3986 encoded in the URL, the form the signature covers.
      assert.equal(
        requests[1].url,
        'https://bedrock.us-east-1.amazonaws.com/inference-profiles?maxResults=1000&nextToken=page%2B2%2Fx%3D',
      );
    },
  );
});

test('foundation models carry their legacy flag, and Mantle models the account cannot call are left out', async () => {
  await withService(
    {
      respond: (url) => (url.host.startsWith('bedrock-mantle')
        ? {
          body: {
            data: [
              { id: 'openai.example-a', status: 'available' },
              { id: 'openai.example-b', status: 'unavailable', status_reason: 'Not available under data retention mode.' },
              { id: 'openai.example-c' },
            ],
          },
        }
        : {
          body: {
            modelSummaries: [
              { modelId: 'anthropic.claude-example-2', modelName: 'Claude Example 2', modelLifecycle: { status: 'ACTIVE' } },
              { modelId: 'anthropic.claude-example-1-v1:0', modelName: 'Claude Example 1', modelLifecycle: { status: 'LEGACY' } },
            ],
          },
        }),
    },
    async ({ service, requests }) => {
      let models: unknown;
      let mantleIds: unknown;
      await service.loadCatalog({
        provider: 'codex',
        target: MANTLE_TARGET,
        build: async (bedrock) => {
          models = await bedrock.listFoundationModels('Anthropic');
          mantleIds = await bedrock.listMantleModelIds();
          return { options: [OPTION] };
        },
      });

      assert.deepEqual(models, [
        { id: 'anthropic.claude-example-2', name: 'Claude Example 2', legacy: false },
        { id: 'anthropic.claude-example-1-v1:0', name: 'Claude Example 1', legacy: true },
      ]);
      assert.deepEqual(mantleIds, ['openai.example-a', 'openai.example-c']);
      assert.equal(requests[0].url, 'https://bedrock.us-east-1.amazonaws.com/foundation-models?byProvider=Anthropic');
    },
  );
});

test('a profile whose credentials cannot be resolved reports why, and the failure is stored and not retried on the next read', async () => {
  await withService(
    {
      resolveProfileCredentials: async () => {
        throw new Error('The SSO session associated with this profile has expired.');
      },
    },
    async ({ service, requests }) => {
      let builds = 0;
      const build: Parameters<typeof service.loadCatalog>[0]['build'] = async (bedrock) => {
        builds += 1;
        await bedrock.listInferenceProfiles();
        return { options: [OPTION] };
      };

      const first = await service.loadCatalog({ provider: 'claude', target: RUNTIME_TARGET, build });
      const second = await service.loadCatalog({ provider: 'claude', target: RUNTIME_TARGET, build });

      assert.equal(first.options, null);
      assert.equal(first.source.refreshedAt, null);
      assert.equal(
        first.source.error,
        'AWS credentials for profile "example-profile" could not be resolved: '
          + 'The SSO session associated with this profile has expired.',
      );
      assert.deepEqual(second, first);
      assert.equal(builds, 1);
      assert.equal(requests.length, 0);
    },
  );
});

test('a named profile is resolved once per listing, and its session token is signed', async () => {
  const resolved: string[] = [];
  await withService(
    {
      // An SSO or assumed-role profile resolves to temporary credentials.
      resolveProfileCredentials: async (profile) => {
        resolved.push(profile);
        return { accessKeyId: 'ASIATEMPORARY', secretAccessKey: 'temporary-secret', sessionToken: 'TEMPORARYTOKEN' };
      },
      respond: (url) => ({
        body: url.pathname === '/inference-profiles' ? { inferenceProfileSummaries: [] } : { modelSummaries: [] },
      }),
    },
    async ({ service, requests }) => {
      await service.loadCatalog({
        provider: 'claude',
        target: { endpoint: 'runtime', profile: 'sso-developer', region: 'us-east-1' },
        build: async (bedrock) => {
          await bedrock.listInferenceProfiles();
          await bedrock.listFoundationModels('Anthropic');
          return { options: [OPTION] };
        },
      });

      assert.deepEqual(resolved, ['sso-developer']);
      assert.equal(requests.length, 2);
      for (const request of requests) {
        assert.match(request.headers.authorization, /Credential=ASIATEMPORARY\/20261203\/us-east-1\/bedrock\//);
        assert.match(request.headers.authorization, /SignedHeaders=host;x-amz-date;x-amz-security-token,/);
        assert.equal(request.headers['x-amz-security-token'], 'TEMPORARYTOKEN');
      }
    },
  );
});

test('a credential_process profile is resolved by the AWS SDK credential chain', async () => {
  const output = Buffer.from(JSON.stringify({
    Version: 1,
    AccessKeyId: 'PROCESSKEY',
    SecretAccessKey: 'process-secret',
    SessionToken: 'PROCESSTOKEN',
  })).toString('base64');
  // Base64 keeps quotes out of the command the shared config file holds.
  const command = `${process.execPath} -e "process.stdout.write(Buffer.from('${output}', 'base64').toString())"`;
  await withService(
    {
      credentials: '',
      config: `[profile tooling]\nregion = eu-central-1\ncredential_process = ${command}\n`,
      respond: () => ({ body: { inferenceProfileSummaries: [] } }),
    },
    async ({ service, requests }) => {
      const result = await service.loadCatalog({
        provider: 'claude',
        target: { endpoint: 'runtime', profile: 'tooling' },
        build: async (bedrock) => {
          await bedrock.listInferenceProfiles();
          return { options: [OPTION] };
        },
      });

      assert.equal(result.source.error, undefined);
      assert.equal(result.source.region, 'eu-central-1');
      assert.match(requests[0].headers.authorization, /Credential=PROCESSKEY\/20261203\/eu-central-1\/bedrock\//);
      assert.equal(requests[0].headers['x-amz-security-token'], 'PROCESSTOKEN');
    },
  );
});

test('a refresh that Bedrock refuses keeps the last listing and its time, and reports the answer', async () => {
  let refuse = false;
  await withService(
    {
      respond: () => (refuse
        ? { status: 403, body: { message: 'User is not authorized to perform: bedrock:ListInferenceProfiles' } }
        : { body: { inferenceProfileSummaries: [] } }),
    },
    async ({ service, clock }) => {
      const build: Parameters<typeof service.loadCatalog>[0]['build'] = async (bedrock) => {
        await bedrock.listInferenceProfiles();
        return { options: [OPTION] };
      };
      await service.loadCatalog({ provider: 'claude', target: RUNTIME_TARGET, build });

      refuse = true;
      clock.now = new Date('2026-12-04T00:00:00.000Z');
      const refreshed = await service.loadCatalog({ provider: 'claude', target: RUNTIME_TARGET, refresh: true, build });

      assert.deepEqual(refreshed.options, [OPTION]);
      assert.equal(refreshed.source.refreshedAt, '2026-12-03T00:00:00.000Z');
      assert.equal(
        refreshed.source.error,
        'Amazon Bedrock answered 403 for bedrock.us-east-1.amazonaws.com/inference-profiles: '
          + 'User is not authorized to perform: bedrock:ListInferenceProfiles',
      );
    },
  );
});

test('a Mantle error body is read for its message', async () => {
  await withService(
    { respond: () => ({ status: 401, body: { error: { message: 'Invalid bearer token' } } }) },
    async ({ service }) => {
      const result = await service.loadCatalog({
        provider: 'codex',
        target: MANTLE_TARGET,
        build: async (bedrock) => {
          await bedrock.listMantleModelIds();
          return { options: [OPTION] };
        },
      });

      assert.equal(
        result.source.error,
        'Amazon Bedrock answered 401 for bedrock-mantle.us-east-1.api.aws/v1/models: Invalid bearer token',
      );
    },
  );
});

test('options a build could not confirm with Bedrock are stored with the reason and no listing time', async () => {
  await withService({}, async ({ service }) => {
    const result = await service.loadCatalog({
      provider: 'codex',
      target: MANTLE_TARGET,
      build: async () => ({ options: [OPTION], error: 'Bedrock could not be asked.' }),
    });

    assert.deepEqual(result, {
      options: [OPTION],
      source: { region: 'us-east-1', refreshedAt: null, error: 'Bedrock could not be asked.' },
    });
  });
});

test('a listing with no model is a failure', async () => {
  await withService({}, async ({ service }) => {
    const result = await service.loadCatalog({
      provider: 'codex',
      target: MANTLE_TARGET,
      build: async () => ({ options: [] }),
    });

    assert.equal(result.options, null);
    assert.equal(result.source.error, 'Amazon Bedrock lists no codex model in us-east-1.');
  });
});

test('with no profile named, the keys of the environment sign and the default profile gives the Region', async () => {
  await withService(
    {
      config: '[default]\nregion = eu-west-1\n\n[profile work]\nregion = ap-southeast-2\n',
      credentials: '[work]\naws_access_key_id = WORKKEY\naws_secret_access_key = work-secret\n',
      env: { AWS_ACCESS_KEY_ID: 'ENVKEY', AWS_SECRET_ACCESS_KEY: 'env-secret' },
      respond: () => ({ body: { inferenceProfileSummaries: [] } }),
    },
    async ({ service, requests }) => {
      const build: Parameters<typeof service.loadCatalog>[0]['build'] = async (bedrock) => {
        await bedrock.listInferenceProfiles();
        return { options: [OPTION] };
      };

      const unnamed = await service.loadCatalog({ provider: 'claude', target: { endpoint: 'runtime' }, build });
      assert.equal(unnamed.source.region, 'eu-west-1');
      assert.match(requests[0].url, /^https:\/\/bedrock\.eu-west-1\.amazonaws\.com\//);
      assert.match(requests[0].headers.authorization, /Credential=ENVKEY\/20261203\/eu-west-1\/bedrock\//);

      // A named profile outranks the keys of the environment and brings its own Region.
      const named = await service.loadCatalog({ provider: 'claude', target: { endpoint: 'runtime', profile: 'work' }, build });
      assert.equal(named.source.region, 'ap-southeast-2');
      assert.match(requests[1].headers.authorization, /Credential=WORKKEY\/20261203\/ap-southeast-2\/bedrock\//);
    },
  );
});

test('the Region falls back to AWS_REGION, then us-east-1', async () => {
  await withService({ env: { AWS_REGION: 'us-west-2' } }, async ({ service }) => {
    const result = await service.loadCatalog({
      provider: 'claude',
      target: { endpoint: 'runtime', profile: 'example-profile' },
      build: async () => ({ options: [OPTION] }),
    });
    assert.equal(result.source.region, 'us-west-2');
  });

  await withService({}, async ({ service }) => {
    const result = await service.loadCatalog({
      provider: 'claude',
      target: { endpoint: 'runtime', profile: 'example-profile' },
      build: async () => ({ options: [OPTION] }),
    });
    assert.equal(result.source.region, 'us-east-1');
  });
});
