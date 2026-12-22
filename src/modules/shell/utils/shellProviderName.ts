import { MCP_PROVIDER_NAMES } from '@/shared/constants';

/**
 * Display name of the CLI the Shell tab starts for `provider`, for the
 * connect overlay. A missing provider matches the server's historical Claude
 * default; an unknown provider defensively uses the same label here, while
 * the server gives it a neutral terminal welcome and starts no provider CLI.
 */
export function getShellProviderName(provider: string | null | undefined): string {
  if (provider && Object.prototype.hasOwnProperty.call(MCP_PROVIDER_NAMES, provider)) {
    return MCP_PROVIDER_NAMES[provider as keyof typeof MCP_PROVIDER_NAMES];
  }
  return MCP_PROVIDER_NAMES.claude;
}
