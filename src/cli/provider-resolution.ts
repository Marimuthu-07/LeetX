import path from 'node:path';
import { LeetCodeAuthService } from '../auth/leetcode-auth-service.js';
import { InvalidIdentifierError } from '../core/errors.js';
import {
  createDefaultProviderRegistry,
  type LazyLeetCodeAuth,
} from '../providers/default-registry.js';
import type { FetchLike } from '../providers/leetcode/leetcode-graphql-client.js';
import { LeetCodeSessionValidator } from '../providers/leetcode/leetcode-session-validator.js';
import type { ProviderRegistry } from '../providers/provider-registry.js';
import { pathExists } from '../storage/atomic-fs.js';
import { JsonStorageBackend } from '../storage/json-storage.js';
import { getConfigPath } from '../utils/paths.js';

export interface ProviderCommandDependencies {
  readonly createProviderRegistry?: (() => ProviderRegistry) | undefined;
  readonly createAuthService?: (() => LazyLeetCodeAuth) | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly readDefaultProvider?: ((workspaceRoot: string) => Promise<string | undefined>) | undefined;
}

export function normalizeExplicitProvider(rawProvider: string): string {
  const normalized = rawProvider.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new InvalidIdentifierError('provider', rawProvider, 'Provider ID cannot be empty.');
  }
  return normalized;
}

export async function resolveDefaultWorkspaceProvider(
  workspaceRoot: string | undefined,
  readDefaultProvider?: (workspaceRoot: string) => Promise<string | undefined>,
): Promise<string> {
  const resolvedRoot = path.resolve(workspaceRoot ?? process.cwd());
  if (readDefaultProvider) {
    const customDefault = await readDefaultProvider(resolvedRoot);
    return customDefault !== undefined ? normalizeExplicitProvider(customDefault) : 'local';
  }
  if (!(await pathExists(getConfigPath(resolvedRoot)))) {
    return 'local';
  }
  const storage = new JsonStorageBackend(resolvedRoot);
  const config = await storage.readConfig();
  return config.defaultProvider;
}

export async function resolveSelectedProvider(
  explicitProvider: string | undefined,
  workspaceRoot: string | undefined,
  deps: Pick<ProviderCommandDependencies, 'readDefaultProvider'> = {},
): Promise<string> {
  if (explicitProvider !== undefined) {
    return normalizeExplicitProvider(explicitProvider);
  }
  return resolveDefaultWorkspaceProvider(workspaceRoot, deps.readDefaultProvider);
}

export function createLazyLeetCodeAuthGetter(
  deps: Pick<ProviderCommandDependencies, 'createAuthService' | 'fetch'> = {},
): () => LazyLeetCodeAuth {
  let authInstance: LazyLeetCodeAuth | undefined;
  return (): LazyLeetCodeAuth => {
    if (!authInstance) {
      authInstance =
        deps.createAuthService?.() ??
        new LeetCodeAuthService({
          ...(deps.fetch !== undefined
            ? { validator: new LeetCodeSessionValidator({ fetch: deps.fetch }) }
            : {}),
        });
    }
    return authInstance;
  };
}

export function createCliProviderRegistryGetter(
  deps: Pick<ProviderCommandDependencies, 'createProviderRegistry' | 'createAuthService' | 'fetch'> = {},
  getAuth: () => LazyLeetCodeAuth = createLazyLeetCodeAuthGetter(deps),
): () => ProviderRegistry {
  return (): ProviderRegistry =>
    deps.createProviderRegistry?.() ??
    createDefaultProviderRegistry({
      fetch: deps.fetch,
      createAuthService: () => getAuth(),
    });
}
