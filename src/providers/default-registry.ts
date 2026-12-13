import type { AuthStatus } from '../auth/auth-status.js';
import { LeetCodeAuthService } from '../auth/leetcode-auth-service.js';
import { ProviderCapabilityError, ProviderConfigurationError } from '../core/errors.js';
import type { FetchLike } from './leetcode/leetcode-graphql-client.js';
import {
  LeetCodeProblemProvider,
  type LeetCodeCredentialSource,
} from './leetcode/leetcode-problem-provider.js';
import { LeetCodeSessionValidator } from './leetcode/leetcode-session-validator.js';
import { LeetCodeSubmissionProvider } from './leetcode/leetcode-submission-provider.js';
import { ProviderRegistry } from './provider-registry.js';
import type { AuthProvider, ProblemProvider, SubmissionProvider } from './provider.interface.js';

export interface LazyLeetCodeAuth extends AuthProvider, LeetCodeCredentialSource {
  getStatus(): Promise<AuthStatus>;
}

export interface DefaultProviderRegistryOptions {
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly userAgent?: string | undefined;
  readonly createAuthService?: (() => LazyLeetCodeAuth) | undefined;
  readonly authProvider?: AuthProvider | undefined;
  readonly credentials?: LeetCodeCredentialSource | undefined;
  readonly submissionProvider?: SubmissionProvider | undefined;
}

/**
 * Built-in offline local provider stub registered for capability inspection and error
 * reporting when remote-only operations (`search`, `daily`) target `local`.
 */
export const LOCAL_PROBLEM_PROVIDER: ProblemProvider = {
  id: 'local',
  displayName: 'Local Workspace',
  capabilities: Object.freeze({
    remoteSearch: false,
    dailyChallenge: false,
    authentication: false,
    submission: false,
  }),
  async searchProblems() {
    throw new ProviderCapabilityError('local', 'remoteSearch');
  },
  async getProblem() {
    throw new ProviderConfigurationError(
      'Local problems are managed locally in the workspace and cannot be fetched remotely.',
      'local',
    );
  },
};

/**
 * Constructs a `ProviderRegistry` pre-populated with `local` and `leetcode` providers.
 * Keyring/authentication services are constructed lazily only when an authenticated operation
 * needs credentials or auth state inspection.
 */
export function createDefaultProviderRegistry(
  options: DefaultProviderRegistryOptions = {},
): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register({ problem: LOCAL_PROBLEM_PROVIDER });

  let authInstance: LazyLeetCodeAuth | undefined;
  const getAuth = (): LazyLeetCodeAuth => {
    if (!authInstance) {
      authInstance =
        options.createAuthService?.() ??
        new LeetCodeAuthService({
          ...(options.fetch !== undefined
            ? { validator: new LeetCodeSessionValidator({ fetch: options.fetch }) }
            : {}),
        });
    }
    return authInstance;
  };

  const authProvider: AuthProvider = options.authProvider ?? {
    isAuthenticated: () => getAuth().isAuthenticated(),
    loginInteractive: () => getAuth().loginInteractive(),
    logout: () => getAuth().logout(),
  };

  const credentials: LeetCodeCredentialSource = options.credentials ?? {
    getSessionCredentials: () => getAuth().getSessionCredentials(),
  };

  const leetcodeProvider = new LeetCodeProblemProvider({
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
    userAgent: options.userAgent,
    credentials,
  });

  const leetcodeSubmissionProvider =
    options.submissionProvider ??
    new LeetCodeSubmissionProvider({
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
      userAgent: options.userAgent,
      credentials,
    });

  registry.register({
    problem: leetcodeProvider,
    auth: authProvider,
    submission: leetcodeSubmissionProvider,
  });

  return registry;
}
