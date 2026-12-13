import {
  DuplicateProviderError,
  ProviderCapabilityError,
  ProviderConfigurationError,
  ProviderNotFoundError,
} from '../core/errors.js';
import type {
  AuthProvider,
  ProblemProvider,
  ProviderCapabilities,
  SubmissionProvider,
} from './provider.interface.js';

export interface ProviderRegistration {
  readonly problem: ProblemProvider;
  readonly auth?: AuthProvider | undefined;
  readonly submission?: SubmissionProvider | undefined;
}

export interface ResolvedProviderCapabilities {
  readonly remoteSearch: boolean;
  readonly dailyChallenge: boolean;
  readonly authentication: boolean;
  readonly submission: boolean;
  readonly submissionStatus: boolean;
}

export interface RegisteredProvider {
  readonly id: string;
  readonly problem: ProblemProvider;
  readonly auth?: AuthProvider | undefined;
  readonly submission?: SubmissionProvider | undefined;
}

interface InternalProviderEntry extends RegisteredProvider {
  readonly capabilities: ResolvedProviderCapabilities;
}

function normalizeProviderId(providerId: string): string {
  return providerId.trim().toLowerCase();
}

function requireNonEmptyProviderId(providerId: string): string {
  const normalizedId = normalizeProviderId(providerId);
  if (normalizedId.length === 0) {
    throw new ProviderConfigurationError('Provider ID cannot be empty.', providerId);
  }
  return normalizedId;
}

function snapshotRawCapabilities(capabilities: ProviderCapabilities): ProviderCapabilities {
  return {
    remoteSearch: capabilities.remoteSearch,
    dailyChallenge: capabilities.dailyChallenge,
    authentication: capabilities.authentication,
    submission: capabilities.submission,
    ...(capabilities.submissionStatus !== undefined
      ? { submissionStatus: capabilities.submissionStatus }
      : {}),
  };
}

function validateAndResolveCapabilities(
  providerId: string,
  capabilities: ProviderCapabilities,
  registration: ProviderRegistration,
): ResolvedProviderCapabilities {
  const { problem, auth, submission } = registration;

  if (capabilities.authentication && auth === undefined) {
    throw new ProviderConfigurationError(
      `Provider "${providerId}" declares authentication capability, but no AuthProvider implementation was supplied.`,
      providerId,
    );
  }
  if (!capabilities.authentication && auth !== undefined) {
    throw new ProviderConfigurationError(
      `Provider "${providerId}" supplied an AuthProvider implementation, but capabilities.authentication is false.`,
      providerId,
    );
  }

  if (!capabilities.submission && submission !== undefined) {
    throw new ProviderConfigurationError(
      `Provider "${providerId}" supplied a SubmissionProvider implementation, but capabilities.submission is false.`,
      providerId,
    );
  }
  if (!capabilities.submission && capabilities.submissionStatus === true) {
    throw new ProviderConfigurationError(
      `Provider "${providerId}" declares submissionStatus capability, but capabilities.submission is false.`,
      providerId,
    );
  }
  if (
    capabilities.submission &&
    (submission === undefined || typeof submission.submitSolution !== 'function')
  ) {
    throw new ProviderConfigurationError(
      `Provider "${providerId}" declares submission capability, but no valid SubmissionProvider implementation was supplied.`,
      providerId,
    );
  }

  const getSubmissionStatusValue = submission?.getSubmissionStatus;
  if (getSubmissionStatusValue !== undefined && typeof getSubmissionStatusValue !== 'function') {
    throw new ProviderConfigurationError(
      `Provider "${providerId}" supplied a non-function getSubmissionStatus property.`,
      providerId,
    );
  }

  const hasSubmissionStatus = typeof getSubmissionStatusValue === 'function';
  if (capabilities.submissionStatus === true && !hasSubmissionStatus) {
    throw new ProviderConfigurationError(
      `Provider "${providerId}" declares submissionStatus capability, but getSubmissionStatus() is not implemented.`,
      providerId,
    );
  }
  if (capabilities.submissionStatus === false && hasSubmissionStatus) {
    throw new ProviderConfigurationError(
      `Provider "${providerId}" implements getSubmissionStatus(), but capabilities.submissionStatus is false.`,
      providerId,
    );
  }

  const hasDailyChallenge = typeof problem.getDailyChallenge === 'function';
  if (capabilities.dailyChallenge && !hasDailyChallenge) {
    throw new ProviderConfigurationError(
      `Provider "${providerId}" declares dailyChallenge capability, but getDailyChallenge() is not implemented.`,
      providerId,
    );
  }
  if (!capabilities.dailyChallenge && problem.getDailyChallenge !== undefined) {
    throw new ProviderConfigurationError(
      `Provider "${providerId}" implements getDailyChallenge(), but capabilities.dailyChallenge is false.`,
      providerId,
    );
  }

  const resolvedSubmissionStatus = capabilities.submission
    ? (capabilities.submissionStatus ?? hasSubmissionStatus)
    : false;

  return Object.freeze({
    remoteSearch: capabilities.remoteSearch,
    dailyChallenge: capabilities.dailyChallenge,
    authentication: capabilities.authentication,
    submission: capabilities.submission,
    submissionStatus: resolvedSubmissionStatus,
  });
}

function snapshotEntry(entry: RegisteredProvider): RegisteredProvider {
  return {
    id: entry.id,
    problem: entry.problem,
    ...(entry.auth !== undefined ? { auth: entry.auth } : {}),
    ...(entry.submission !== undefined ? { submission: entry.submission } : {}),
  };
}

/**
 * In-memory registry of problem, authentication, and submission providers keyed
 * by normalized provider ID.
 */
export class ProviderRegistry {
  private readonly providers = new Map<string, InternalProviderEntry>();

  /**
   * Registers a provider bundle by its normalized ID (`trim().toLowerCase()`),
   * rejecting empty or duplicate IDs and inconsistent capability declarations.
   */
  register(registration: ProviderRegistration): void {
    const normalizedId = requireNonEmptyProviderId(registration.problem.id);

    if (this.providers.has(normalizedId)) {
      throw new DuplicateProviderError(normalizedId);
    }

    const rawCapabilities = snapshotRawCapabilities(registration.problem.capabilities);
    const capabilities = validateAndResolveCapabilities(
      normalizedId,
      rawCapabilities,
      registration,
    );

    const entry: InternalProviderEntry = Object.freeze({
      id: normalizedId,
      problem: registration.problem,
      capabilities,
      ...(registration.auth !== undefined ? { auth: registration.auth } : {}),
      ...(registration.submission !== undefined ? { submission: registration.submission } : {}),
    });

    this.providers.set(normalizedId, entry);
  }

  /** Returns whether a provider with the given normalized ID is registered. */
  has(providerId: string): boolean {
    const normalizedId = normalizeProviderId(providerId);
    if (normalizedId.length === 0) {
      return false;
    }
    return this.providers.has(normalizedId);
  }

  /** Resolves a registered provider entry snapshot by normalized ID. */
  get(providerId: string): RegisteredProvider {
    return snapshotEntry(this.resolveEntry(providerId));
  }

  /** Resolves an immutable capability snapshot for the given provider ID. */
  getCapabilities(providerId: string): ResolvedProviderCapabilities {
    const entry = this.resolveEntry(providerId);
    return Object.freeze({ ...entry.capabilities });
  }

  /** Resolves the problem provider for the given ID. */
  getProblemProvider(providerId: string): ProblemProvider {
    return this.resolveEntry(providerId).problem;
  }

  /** Resolves the auth provider for the given ID, rejecting if unsupported. */
  getAuthProvider(providerId: string): AuthProvider {
    const entry = this.resolveEntry(providerId);
    if (!entry.capabilities.authentication || entry.auth === undefined) {
      throw new ProviderCapabilityError(entry.id, 'authentication');
    }
    return entry.auth;
  }

  /** Resolves the submission provider for the given ID, rejecting if unsupported. */
  getSubmissionProvider(providerId: string): SubmissionProvider {
    const entry = this.resolveEntry(providerId);
    if (!entry.capabilities.submission || entry.submission === undefined) {
      throw new ProviderCapabilityError(entry.id, 'submission');
    }
    return entry.submission;
  }

  /** Returns a snapshot array of all registered providers. */
  list(): readonly RegisteredProvider[] {
    return Array.from(this.providers.values(), (entry) => snapshotEntry(entry));
  }

  private resolveEntry(providerId: string): InternalProviderEntry {
    const normalizedId = requireNonEmptyProviderId(providerId);
    const entry = this.providers.get(normalizedId);
    if (!entry) {
      throw new ProviderNotFoundError(normalizedId);
    }
    return entry;
  }
}
