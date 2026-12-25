import { KiloProviderAuth } from '@/modules/providers/list/kilo/kilo-auth.provider.js';
import { KiloProviderModels } from '@/modules/providers/list/kilo/kilo-models.provider.js';
import { kiloRuntime } from '@/modules/providers/list/kilo/kilo-runtime.provider.js';
import { KiloMcpProvider } from '@/modules/providers/list/kilo/kilo-mcp.provider.js';
import { KiloSessionSynchronizer } from '@/modules/providers/list/kilo/kilo-session-synchronizer.provider.js';
import { KiloSessionsProvider } from '@/modules/providers/list/kilo/kilo-sessions.provider.js';
import { KiloSkillsProvider } from '@/modules/providers/list/kilo/kilo-skills.provider.js';
import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import type {
  IProviderAuth,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSkills,
  IProviderSessions,
} from '@/shared/interfaces.js';

/**
 * The Kilo provider wrapper, registered by the provider registry once the
 * later wave that enumerates providers lands. The models, MCP, skills,
 * sessions and session synchronizer facets are ported by a follow-up wave:
 * their files do not exist yet, so nothing may import this file until that
 * wave lands.
 */
export class KiloProvider extends AbstractProvider {
  readonly runtime: IProviderRuntime = kiloRuntime;
  readonly models: IProviderModels = new KiloProviderModels();
  readonly mcp = new KiloMcpProvider();
  readonly auth: IProviderAuth = new KiloProviderAuth();
  readonly skills: IProviderSkills = new KiloSkillsProvider();
  readonly sessions: IProviderSessions = new KiloSessionsProvider();
  readonly sessionSynchronizer: IProviderSessionSynchronizer = new KiloSessionSynchronizer();

  constructor() {
    super('kilo');
  }
}
