import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// The system selects Mantle and supplies the Runtime region. A session flag
// overrides the user's Mantle profile in the effective configuration.
const system = {
  model_provider: 'amazon-bedrock',
  model_providers: {
    'amazon-bedrock-runtime': { aws: { region: 'us-west-2' } },
  },
};
const userAws = { profile: 'user-profile', region: 'us-east-1' };
const sessionAws = { profile: 'inherited' };
const config = {
  ...system,
  model_providers: {
    ...system.model_providers,
    'amazon-bedrock': { aws: { ...userAws, ...sessionAws } },
  },
};
const layers = [
  { name: { type: 'sessionFlags' }, version: 'session-version', config: { model_providers: { 'amazon-bedrock': { aws: sessionAws } } } },
  { name: { type: 'user' }, version: 'user-version', config: { model_providers: { 'amazon-bedrock': { aws: userAws } } } },
  { name: { type: 'system' }, version: 'system-version', config: system },
];

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  switch (method) {
    case 'initialize':
      result = {};
      break;
    case 'config/read':
      result = { config, layers: params.includeLayers ? layers : null };
      break;
    case 'config/batchWrite':
      writeFileSync(process.argv[2], JSON.stringify(params));
      result = { status: 'ok' };
      break;
    default:
      throw new Error(`Unexpected RPC method ${method}`);
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}
