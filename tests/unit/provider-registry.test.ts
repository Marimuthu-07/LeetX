import { describe, expect, it } from 'vitest';
import {
  ConflictError,
  DuplicateProviderError,
  LeetxError,
  ProviderCapabilityError,
  ProviderConfigurationError,
  ProviderNotFoundError,
  RemoteSubmissionError,
} from '../../src/core/errors.js';
import {
  ProviderRegistry as ExportedProviderRegistry,
  RemoteSubmissionError as ExportedRemoteSubmissionError,
} from '../../src/index.js';
import {
  ProviderRegistry,
  type RegisteredProvider,
  type ResolvedProviderCapabilities,
} from '../../src/providers/provider-registry.js';
import type {
  AuthProvider,
  ProblemDetail,
  ProblemProvider,
  ProviderCapabilities,
  RemoteProblemReference,
  RemoteSubmissionStatus,
  SubmissionOutcome,
  SubmissionProvider,
  SubmissionReceipt,
  SubmissionRequest,
  SubmissionStatusQuery,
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
    ...(options?.capabilities?.submissionStatus !== undefined
      ? { submissionStatus: options.capabilities.submissionStatus }
      : {}),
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

function makeSubmissionProvider(options?: {
  readonly withStatus?: boolean | undefined;
  readonly statusToReturn?: RemoteSubmissionStatus | undefined;
}): SubmissionProvider {
  const base: SubmissionProvider = {
    async submitSolution(request: SubmissionRequest): Promise<SubmissionReceipt> {
      return {
        submissionId: `sub-${request.problem.externalId}-${request.languageId}`,
        status: 'pending',
        submittedAt: '2026-12-13T00:00:00.000Z',
      };
    },
  };

  if (options?.withStatus) {
    return {
      ...base,
      async getSubmissionStatus(query: SubmissionStatusQuery): Promise<SubmissionOutcome> {
        return {
          submissionId: query.submissionId,
          status: options.statusToReturn ?? 'accepted',
          checkedAt: '2026-12-13T00:00:02.000Z',
          runtimeMs: 12,
          memoryKb: 4096,
        };
      },
    };
  }

  return base;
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
      expect(() => registry.getCapabilities(badId)).toThrow(ProviderConfigurationError);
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
      () => registry.getCapabilities('unknown'),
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

  it('resolves auth and submission providers and supports new submission contracts', async () => {
    const registry = new ProviderRegistry();
    const auth = makeAuthProvider();
    const submission = makeSubmissionProvider({ withStatus: true });
    const problem = makeProblemProvider({
      id: 'leetcode',
      capabilities: {
        remoteSearch: true,
        dailyChallenge: true,
        authentication: true,
        submission: true,
        submissionStatus: true,
      },
      withDailyChallenge: true,
    });

    registry.register({ problem, auth, submission });

    expect(registry.getAuthProvider('leetcode')).toBe(auth);
    const resolvedSubmission = registry.getSubmissionProvider('leetcode');
    expect(resolvedSubmission).toBe(submission);

    const problemRef: RemoteProblemReference = {
      externalId: '1',
      slug: 'two-sum',
    };
    const receipt = await resolvedSubmission.submitSolution({
      problem: problemRef,
      languageId: 'python3',
      code: 'class Solution:\n    pass\n',
    });
    expect(receipt).toEqual({
      submissionId: 'sub-1-python3',
      status: 'pending',
      submittedAt: '2026-12-13T00:00:00.000Z',
    });

    expect(typeof resolvedSubmission.getSubmissionStatus).toBe('function');
    const outcome = await resolvedSubmission.getSubmissionStatus!({
      submissionId: receipt.submissionId,
      problem: problemRef,
    });
    expect(outcome).toEqual({
      submissionId: 'sub-1-python3',
      status: 'accepted',
      checkedAt: '2026-12-13T00:00:02.000Z',
      runtimeMs: 12,
      memoryKb: 4096,
    });
  });

  it('supports submitSolution-only provider and submissionStatus capability validation matrix', async () => {
    const registry = new ProviderRegistry();

    // submission: false with no submission implementation
    registry.register({
      problem: makeProblemProvider({
        id: 'local',
        capabilities: { submission: false },
      }),
    });
    expect(registry.getCapabilities('local')).toEqual({
      remoteSearch: false,
      dailyChallenge: false,
      authentication: false,
      submission: false,
      submissionStatus: false,
    });

    // submission: false with submissionStatus: true -> rejected
    expect(() =>
      registry.register({
        problem: makeProblemProvider({
          id: 'bad-status-without-sub',
          capabilities: { submission: false, submissionStatus: true },
        }),
      }),
    ).toThrow(ProviderConfigurationError);
    expect(registry.has('bad-status-without-sub')).toBe(false);

    // submissionStatus: true without getSubmissionStatus() -> rejected
    expect(() =>
      registry.register({
        problem: makeProblemProvider({
          id: 'missing-status-method',
          capabilities: { submission: true, submissionStatus: true },
        }),
        submission: makeSubmissionProvider({ withStatus: false }),
      }),
    ).toThrow(ProviderConfigurationError);
    expect(registry.has('missing-status-method')).toBe(false);

    // submissionStatus: false with getSubmissionStatus() -> rejected
    expect(() =>
      registry.register({
        problem: makeProblemProvider({
          id: 'unexpected-status-method',
          capabilities: { submission: true, submissionStatus: false },
        }),
        submission: makeSubmissionProvider({ withStatus: true }),
      }),
    ).toThrow(ProviderConfigurationError);
    expect(registry.has('unexpected-status-method')).toBe(false);

    // submission: true, submissionStatus: false, submitSolution only -> accepted
    const submitOnly = makeSubmissionProvider({ withStatus: false });
    registry.register({
      problem: makeProblemProvider({
        id: 'submit-only-explicit',
        capabilities: { submission: true, submissionStatus: false },
      }),
      submission: submitOnly,
    });
    expect(registry.getCapabilities('submit-only-explicit')).toEqual({
      remoteSearch: false,
      dailyChallenge: false,
      authentication: false,
      submission: true,
      submissionStatus: false,
    });
    expect(registry.getSubmissionProvider('submit-only-explicit').getSubmissionStatus).toBeUndefined();
    const submitOnlyReceipt = await registry.getSubmissionProvider('submit-only-explicit').submitSolution({
      problem: { externalId: '42' },
      languageId: 'go',
      code: 'package solution',
    });
    expect(submitOnlyReceipt.submissionId).toBe('sub-42-go');
    expect(submitOnlyReceipt.status).toBe('pending');

    // Omitted submissionStatus with getSubmissionStatus() -> inferred true
    const inferredWithStatus = makeSubmissionProvider({
      withStatus: true,
      statusToReturn: 'unknown',
    });
    registry.register({
      problem: makeProblemProvider({
        id: 'inferred-with-status',
        capabilities: { submission: true },
      }),
      submission: inferredWithStatus,
    });
    expect(registry.getCapabilities('inferred-with-status').submissionStatus).toBe(true);
    const unknownOutcome = await registry
      .getSubmissionProvider('inferred-with-status')
      .getSubmissionStatus!({ submissionId: 'sub-99' });
    expect(unknownOutcome.status).toBe('unknown');

    // Omitted submissionStatus without getSubmissionStatus() -> inferred false
    registry.register({
      problem: makeProblemProvider({
        id: 'inferred-without-status',
        capabilities: { submission: true },
      }),
      submission: makeSubmissionProvider({ withStatus: false }),
    });
    expect(registry.getCapabilities('inferred-without-status').submissionStatus).toBe(false);
    expect(registry.getSubmissionProvider('inferred-without-status').getSubmissionStatus).toBeUndefined();

    // getSubmissionStatus: null with omitted submissionStatus -> rejected
    const malformedSubmission = {
      ...makeSubmissionProvider({ withStatus: false }),
      getSubmissionStatus: null,
    } as unknown as SubmissionProvider;
    expect(() =>
      registry.register({
        problem: makeProblemProvider({
          id: 'malformed-status-null',
          capabilities: { submission: true },
        }),
        submission: malformedSubmission,
      }),
    ).toThrow(ProviderConfigurationError);
    expect(registry.has('malformed-status-null')).toBe(false);

    // getSubmissionStatus: undefined with omitted submissionStatus -> inferred false
    const undefinedStatusSubmission = {
      ...makeSubmissionProvider({ withStatus: false }),
      getSubmissionStatus: undefined,
    } as unknown as SubmissionProvider;
    registry.register({
      problem: makeProblemProvider({
        id: 'undefined-status-inferred',
        capabilities: { submission: true },
      }),
      submission: undefinedStatusSubmission,
    });
    expect(registry.getCapabilities('undefined-status-inferred').submissionStatus).toBe(false);
    expect(
      registry.getSubmissionProvider('undefined-status-inferred').getSubmissionStatus,
    ).toBeUndefined();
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
    const submission = makeSubmissionProvider({ withStatus: true });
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

    const capsSnapshot: ResolvedProviderCapabilities = registry.getCapabilities('leetcode');
    expect(capsSnapshot).toEqual({
      remoteSearch: true,
      dailyChallenge: true,
      authentication: true,
      submission: true,
      submissionStatus: true,
    });
    expect(Object.isFrozen(capsSnapshot)).toBe(true);
    expect(() => {
      (capsSnapshot as { submissionStatus: boolean }).submissionStatus = false;
    }).toThrow(TypeError);
    expect(registry.getCapabilities('leetcode').submissionStatus).toBe(true);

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

    expect(registry.getCapabilities('local')).toEqual({
      remoteSearch: false,
      dailyChallenge: false,
      authentication: false,
      submission: false,
      submissionStatus: false,
    });
    expect(() => registry.getAuthProvider('local')).toThrow(ProviderCapabilityError);
    expect(() => registry.getSubmissionProvider('local')).toThrow(ProviderCapabilityError);
  });
});

describe('RemoteSubmissionError', () => {
  it('exports RemoteSubmissionError with REMOTE_SUBMISSION_ERROR code and sanitized properties', () => {
    expect(ExportedRemoteSubmissionError).toBe(RemoteSubmissionError);

    const defaultErr = new RemoteSubmissionError('leetcode');
    expect(defaultErr).toBeInstanceOf(RemoteSubmissionError);
    expect(defaultErr).toBeInstanceOf(LeetxError);
    expect(defaultErr.name).toBe('RemoteSubmissionError');
    expect(defaultErr.code).toBe('REMOTE_SUBMISSION_ERROR');
    expect(defaultErr.exitCode).toBe(1);
    expect(defaultErr.providerId).toBe('leetcode');
    expect(defaultErr.message).toBe('Remote provider "leetcode" rejected the submission.');
    expect(defaultErr.cause).toBeUndefined();

    const customErr = new RemoteSubmissionError(
      'leetcode',
      'Submission cooldown active; please wait before submitting again.',
    );
    expect(customErr.code).toBe('REMOTE_SUBMISSION_ERROR');
    expect(customErr.providerId).toBe('leetcode');
    expect(customErr.message).toBe(
      'Submission cooldown active; please wait before submitting again.',
    );
    expect(customErr.cause).toBeUndefined();
  });
});
