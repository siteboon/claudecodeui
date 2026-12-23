import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [, , machinePath, batchPath] = process.argv;
const user = { model_providers: { 'amazon-bedrock': { aws: { region: 'us-east-1' } } } };

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  switch (method) {
    case 'initialize':
      result = {};
      break;
    case 'config/read': {
      const { mantle, runtime, nextRuntime } = JSON.parse(readFileSync(machinePath, 'utf8'));
      const system = {
        model_provider: 'amazon-bedrock',
        model_providers: { 'amazon-bedrock': mantle, 'amazon-bedrock-runtime': runtime },
      };
      const config = {
        ...system,
        model_providers: {
          ...system.model_providers,
          'amazon-bedrock': { ...mantle, aws: { ...mantle.aws, ...user.model_providers['amazon-bedrock'].aws } },
        },
      };
      const layers = [
        { name: { type: 'user' }, version: 'user-version', config: user },
        { name: { type: 'system' }, version: JSON.stringify(system), config: system },
      ];
      result = { config, layers: params.includeLayers ? layers : null };
      // Install the administrator's change after taking the snapshot. The
      // following batch can still pass its user-layer version check.
      writeFileSync(machinePath, JSON.stringify({ mantle, runtime: nextRuntime, nextRuntime }));
      break;
    }
    case 'config/batchWrite':
      writeFileSync(batchPath, JSON.stringify(params));
      result = { status: 'ok' };
      break;
    default:
      throw new Error(`Unexpected RPC method ${method}`);
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}
