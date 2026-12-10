import { describe, expect, it } from 'vitest';
import {
  ConflictError,
  DuplicateProviderError,
  LeetxError,
  ProviderCapabilityError,
  ProviderConfigurationError,
  ProviderNotFoundError,
} from '../../src/core/errors.js';
import { ProviderRegistry as ExportedProviderRegistry } from '../../src/index.js';
import {
  ProviderRegistry,
  type RegisteredProvider,
} from '../../src/providers/provider-registry.js';
import type {
  AuthProvider,
  ProblemDetail,
  ProblemProvider,
  ProviderCapabilities,
  SubmissionProvider,
} from '../../src/providers/provider.interface.js';

function makeDetail(id = 1): ProblemDetail {
  return {
    id,
    frontendId: String(id),
    slug: 'two-sum',
    title: 'Two Sum',
    difficulty: 'easy',
    tags: ['array'],
    isPaidOnly: false,
    descriptionMarkdown: 'Find two numbers.',
    constraints: ['2 <= nums.length <= 10^4'],
    examples: [
      {
        id: 'ex-1',
        args: [[2, 7, 11, 15], 9],
        expected: [0, 1],
        comparisonMode: 'exact',
      },
    ],
    starterSnippets: { python3: 'class Solution:\n    pass' },
  };
}

function makeProblemProvider(options?: {
  readonly id?: string;
  readonly displayName?: string;
  readonly capabilities?: Partial<ProviderCapabilities>;
  readonly withDailyChallenge?: boolean;
}): ProblemProvider {
  const capabilities: ProviderCapabilities = {
    remoteSearch: options?.capabilities?.remoteSearch ?? false,
    dailyChallenge: options?.capabilities?.dailyChallenge ?? false,
    authentication: options?.capabilities?.authentication ?? false,
    submission: options?.capabilities?.submission ?? false,
  };

  const base: ProblemProvider = {
    id: options?.id ?? 'local',
    displayName: options?.displayName ?? 'Local Provider',
    capabilities,
    async searchProblems() {
      return [];
    },
    async getProblem(identifier) {
      return makeDetail(typeof identifier === 'number' ? identifier : 1);
    },
  };

  if (options?.withDailyChallenge) {
    return {
      ...base,
      async getDailyChallenge() {
        return makeDetail(1);
      },
    };
  }

  return base;
}

function makeAuthProvider(): AuthProvider {
  return {
    async isAuthenticated() {
      return false;
    },
    async loginInteractive() {},
    async logout() {},
  };
}

function makeSubmissionProvider(): SubmissionProvider {
  return {
    async submitSolution(request) {
      return {
        submissionId: `sub-${request.problemId}`,
        status: 'accepted',
      };
    },
  };
}

describe('ProviderRegistry', () => {
  it('exports ProviderRegistry from the package entry point', () => {
    expect(ExportedProviderRegistry).toBe(ProviderRegistry);
  });

  it('registers and looks up a problem-only provider without requiring extra impl for remoteSearch', () => {
    const registry = new ProviderRegistry();
    const localProblem = makeProblemProvider({
      id: 'local',
      displayName: 'Local Practice',
      capabilities: {
        remoteSearch: true,
        dailyChallenge: false,
        authentication: false,
        submission: false,
      },
    });

    registry.register({ problem: localProblem });

    expect(registry.has('local')).toBe(true);
    expect(registry.getProblemProvider('local')).toBe(localProblem);
    expect(registry.get('local')).toEqual({
      id: 'local',
      problem: localProblem,
    });
    expect(registry.list()).toEqual([
      {
        id: 'local',
        problem: localProblem,
      },
    ]);
  });

  it('normalizes provider IDs with trim and lowercase on registration and lookup', () => {
    const registry = new ProviderRegistry();
    const auth = makeAuthProvider();
    const submission = makeSubmissionProvider();
    const problem = makeProblemProvider({
      id: '  LeetCode  ',
      displayName: 'LeetCode',
      capabilities: {
        remoteSearch: true,
        dailyChallenge: true,
        authentication: true,
        submission: true,
      },
      withDailyChallenge: true,
    });

    registry.register({ problem, auth, submission });

    expect(registry.has('leetcode')).toBe(true);
    expect(registry.has('  LEETCODE ')).toBe(true);
    expect(registry.get('  LeetCode  ').id).toBe('leetcode');
    expect(registry.getProblemProvider('LEETCODE')).toBe(problem);
    expect(registry.getAuthProvider('  leetcode ')).toBe(auth);
    expect(registry.getSubmissionProvider('LeEtCoDe')).toBe(submission);
  });

  it('rejects duplicate registrations (including normalized IDs) without overwriting', () => {
    const registry = new ProviderRegistry();
    const first = makeProblemProvider({ id: 'leetcode', displayName: 'First' });
    const duplicate = makeProblemProvider({ id: '  LEETCODE ', displayName: 'Second' });

    registry.register({ problem: first });

    let caught: unknown;
    try {
      registry.register({ problem: duplicate });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(DuplicateProviderError);
    expect(caught).toBeInstanceOf(ConflictError);
    expect(caught).toBeInstanceOf(LeetxError);
    expect((caught as DuplicateProviderError).code).toBe('DUPLICATE_PROVIDER');
    expect((caught as DuplicateProviderError).providerId).toBe('leetcode');

    expect(registry.getProblemProvider('leetcode')).toBe(first);
    expect(registry.list()).toHaveLength(1);
  });

  it('rejects empty and whitespace-only provider IDs', () => {
    const registry = new ProviderRegistry();

    for (const badId of ['', '   ', '\t\n']) {
      let regError: unknown;
      try {
        registry.register({ problem: makeProblemProvider({ id: badId }) });
      } catch (error) {
        regError = error;
      }

      expect(regError).toBeInstanceOf(ProviderConfigurationError);
      expect(regError).toBeInstanceOf(LeetxError);
      expect((regError as ProviderConfigurationError).code).toBe(
        'PROVIDER_CONFIGURATION_ERROR',
      );

      expect(registry.has(badId)).toBe(false);
      expect(() => registry.get(badId)).toThrow(ProviderConfigurationError);
      expect(() => registry.getProblemProvider(badId)).toThrow(ProviderConfigurationError);
      expect(() => registry.getAuthProvider(badId)).toThrow(ProviderConfigurationError);
      expect(() => registry.getSubmissionProvider(badId)).toThrow(ProviderConfigurationError);
    }

    expect(registry.list()).toEqual([]);
  });

  it('rejects lookups for unknown providers', () => {
    const registry = new ProviderRegistry();

    for (const call of [
      () => registry.get('unknown'),
      () => registry.getProblemProvider('unknown'),
      () => registry.getAuthProvider('unknown'),
      () => registry.getSubmissionProvider('unknown'),
    ]) {
      let caught: unknown;
      try {
        call();
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ProviderNotFoundError);
      expect(caught).toBeInstanceOf(LeetxError);
      expect((caught as ProviderNotFoundError).code).toBe('PROVIDER_NOT_FOUND');
      expect((caught as ProviderNotFoundError).providerId).toBe('unknown');
    }

    expect(registry.has('unknown')).toBe(false);
  });

  it('resolves auth and submission providers when capabilities and implementations match', () => {
    const registry = new ProviderRegistry();
    const auth = makeAuthProvider();
    const submission = makeSubmissionProvider();
    const problem = makeProblemProvider({
      id: 'leetcode',
      capabilities: {
        remoteSearch: true,
        dailyChallenge: true,
        authentication: true,
        submission: true,
      },
      withDailyChallenge: true,
    });

    registry.register({ problem, auth, submission });

    expect(registry.getAuthProvider('leetcode')).toBe(auth);
    expect(registry.getSubmissionProvider('leetcode')).toBe(submission);
  });

  it('rejects unsupported auth or submission capability accessors', () => {
    const registry = new ProviderRegistry();
    registry.register({
      problem: makeProblemProvider({
        id: 'local',
        capabilities: {
          authentication: false,
          submission: false,
        },
      }),
    });

    let authError: unknown;
    try {
      registry.getAuthProvider('local');
    } catch (error) {
      authError = error;
    }
    expect(authError).toBeInstanceOf(ProviderCapabilityError);
    expect(authError).toBeInstanceOf(LeetxError);
    expect((authError as ProviderCapabilityError).code).toBe(
      'PROVIDER_CAPABILITY_UNSUPPORTED',
    );
    expect((authError as ProviderCapabilityError).providerId).toBe('local');
    expect((authError as ProviderCapabilityError).capability).toBe('authentication');

    let submissionError: unknown;
    try {
      registry.getSubmissionProvider('local');
    } catch (error) {
      submissionError = error;
    }
    expect(submissionError).toBeInstanceOf(ProviderCapabilityError);
    expect(submissionError).toBeInstanceOf(LeetxError);
    expect((submissionError as ProviderCapabilityError).code).toBe(
      'PROVIDER_CAPABILITY_UNSUPPORTED',
    );
    expect((submissionError as ProviderCapabilityError).providerId).toBe('local');
    expect((submissionError as ProviderCapabilityError).capability).toBe('submission');
  });

  it('rejects inconsistent authentication and submission capability declarations', () => {
    const registry = new ProviderRegistry();

    expect(() =>
      registry.register({
        problem: makeProblemProvider({
          id: 'missing-auth',
          capabilities: { authentication: true },
        }),
      }),
    ).toThrow(ProviderConfigurationError);
    expect(registry.has('missing-auth')).toBe(false);

    expect(() =>
      registry.register({
        problem: makeProblemProvider({
          id: 'unexpected-auth',
          capabilities: { authentication: false },
        }),
        auth: makeAuthProvider(),
      }),
    ).toThrow(ProviderConfigurationError);
    expect(registry.has('unexpected-auth')).toBe(false);

    expect(() =>
      registry.register({
        problem: makeProblemProvider({
          id: 'missing-submission',
          capabilities: { submission: true },
        }),
      }),
    ).toThrow(ProviderConfigurationError);
    expect(registry.has('missing-submission')).toBe(false);

    expect(() =>
      registry.register({
        problem: makeProblemProvider({
          id: 'unexpected-submission',
          capabilities: { submission: false },
        }),
        submission: makeSubmissionProvider(),
      }),
    ).toThrow(ProviderConfigurationError);
    expect(registry.has('unexpected-submission')).toBe(false);
  });

  it('validates dailyChallenge capability against getDailyChallenge method', () => {
    const registry = new ProviderRegistry();

    expect(() =>
      registry.register({
        problem: makeProblemProvider({
          id: 'missing-daily',
          capabilities: { dailyChallenge: true },
          withDailyChallenge: false,
        }),
      }),
    ).toThrow(ProviderConfigurationError);
    expect(registry.has('missing-daily')).toBe(false);

    expect(() =>
      registry.register({
        problem: makeProblemProvider({
          id: 'unexpected-daily',
          capabilities: { dailyChallenge: false },
          withDailyChallenge: true,
        }),
      }),
    ).toThrow(ProviderConfigurationError);
    expect(registry.has('unexpected-daily')).toBe(false);

    const validDaily = makeProblemProvider({
      id: 'with-daily',
      capabilities: { dailyChallenge: true },
      withDailyChallenge: true,
    });
    registry.register({ problem: validDaily });
    expect(registry.getProblemProvider('with-daily')).toBe(validDaily);
  });

  it('returns a defensive snapshot from list() and get() without exposing mutable state', () => {
    const registry = new ProviderRegistry();
    const localProblem = makeProblemProvider({ id: 'local' });
    registry.register({ problem: localProblem });

    const listed = registry.list() as RegisteredProvider[];
    expect(listed).toHaveLength(1);

    const fakeProblem = makeProblemProvider({ id: 'fake' });
    listed.push({ id: 'fake', problem: fakeProblem });
    (listed[0] as { id: string }).id = 'mutated';

    expect(registry.has('fake')).toBe(false);
    expect(registry.has('mutated')).toBe(false);
    expect(registry.has('local')).toBe(true);
    expect(registry.list()).toEqual([{ id: 'local', problem: localProblem }]);

    const resolved = registry.get('local') as { id: string };
    resolved.id = 'tampered';
    expect(registry.get('local').id).toBe('local');
  });

  it('snapshots and freezes capabilities without freezing or relying on the original provider object', () => {
    const registry = new ProviderRegistry();
    const auth = makeAuthProvider();
    const submission = makeSubmissionProvider();
    const mutableCapabilities = {
      remoteSearch: true,
      dailyChallenge: true,
      authentication: true,
      submission: true,
    };
    const problem: ProblemProvider = {
      ...makeProblemProvider({
        id: 'leetcode',
        withDailyChallenge: true,
      }),
      capabilities: mutableCapabilities,
    };

    registry.register({ problem, auth, submission });

    expect(Object.isFrozen(problem)).toBe(false);
    expect(Object.isFrozen(problem.capabilities)).toBe(false);

    mutableCapabilities.authentication = false;
    mutableCapabilities.submission = false;
    mutableCapabilities.remoteSearch = false;
    mutableCapabilities.dailyChallenge = false;

    expect(registry.getAuthProvider('leetcode')).toBe(auth);
    expect(registry.getSubmissionProvider('leetcode')).toBe(submission);

    const localCapabilities = {
      remoteSearch: false,
      dailyChallenge: false,
      authentication: false,
      submission: false,
    };
    const localProblem: ProblemProvider = {
      ...makeProblemProvider({ id: 'local' }),
      capabilities: localCapabilities,
    };
    registry.register({ problem: localProblem });

    localCapabilities.authentication = true;
    localCapabilities.submission = true;

    expect(() => registry.getAuthProvider('local')).toThrow(ProviderCapabilityError);
    expect(() => registry.getSubmissionProvider('local')).toThrow(ProviderCapabilityError);
  });
});
