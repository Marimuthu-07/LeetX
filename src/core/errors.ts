import { SUPPORTED_LANGUAGES } from '../languages/catalog.js';

export class LeetxError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(code: string, message: string, exitCode = 1, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = this.constructor.name;
    this.code = code;
    this.exitCode = exitCode;
  }
}

export class WorkspaceNotInitializedError extends LeetxError {
  constructor(workspaceRoot: string) {
    super(
      'WORKSPACE_NOT_INITIALIZED',
      `No LeetX workspace found at "${workspaceRoot}". Run "leetx init" first.`,
    );
  }
}

export class ConflictError extends LeetxError {
  constructor(message: string, code = 'CONFLICT', cause?: unknown) {
    super(code, message, 1, cause);
  }
}

export class StaleSetupPlanError extends ConflictError {
  constructor(message: string, cause?: unknown) {
    super(message, 'STALE_SETUP_PLAN', cause);
  }
}

export interface RollbackFailure {
  readonly step: string;
  readonly resource: string;
  readonly error: unknown;
}

export interface RollbackStep {
  readonly step: string;
  readonly resource: string;
  readonly run: () => Promise<void>;
}

function formatErrorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class TransactionRollbackError extends LeetxError {
  readonly operation: string;
  readonly originalError: unknown;
  readonly rollbackFailures: readonly RollbackFailure[];

  constructor(options: {
    readonly operation: string;
    readonly originalError: unknown;
    readonly rollbackFailures: readonly RollbackFailure[];
    readonly code?: string | undefined;
  }) {
    const originalDetail = formatErrorDetail(options.originalError);
    const rollbackDetails = options.rollbackFailures
      .map((failure) => `[${failure.step} (${failure.resource}): ${formatErrorDetail(failure.error)}]`)
      .join('; ');
    const message =
      `${options.operation} failed: ${originalDetail}. Additionally, ${options.rollbackFailures.length} rollback step(s) failed: ${rollbackDetails}`;

    super(options.code ?? 'TRANSACTION_ROLLBACK_FAILED', message, 1, options.originalError);
    this.operation = options.operation;
    this.originalError = options.originalError;
    this.rollbackFailures = [...options.rollbackFailures];
  }
}

export class SetupRollbackError extends TransactionRollbackError {
  constructor(options: {
    readonly originalError: unknown;
    readonly rollbackFailures: readonly RollbackFailure[];
  }) {
    super({
      operation: 'Setup',
      originalError: options.originalError,
      rollbackFailures: options.rollbackFailures,
      code: 'SETUP_ROLLBACK_FAILED',
    });
  }
}

export interface AtomicCleanupFailure {
  readonly step: string;
  readonly error: unknown;
}

export class AtomicFileCleanupError extends LeetxError {
  readonly operation: string;
  readonly filePath: string;
  readonly originalError: unknown;
  readonly cleanupFailures: readonly AtomicCleanupFailure[];

  constructor(options: {
    readonly operation: string;
    readonly filePath: string;
    readonly originalError: unknown;
    readonly cleanupFailures: readonly AtomicCleanupFailure[];
  }) {
    const originalDetail = formatErrorDetail(options.originalError);
    const cleanupDetails = options.cleanupFailures
      .map((failure) => `[${failure.step}: ${formatErrorDetail(failure.error)}]`)
      .join('; ');
    const message =
      `${options.operation} failed for "${options.filePath}": ${originalDetail}. Additionally, ${options.cleanupFailures.length} cleanup step(s) failed: ${cleanupDetails}`;

    super('ATOMIC_FILE_CLEANUP_FAILED', message, 1, options.originalError);
    this.operation = options.operation;
    this.filePath = options.filePath;
    this.originalError = options.originalError;
    this.cleanupFailures = [...options.cleanupFailures];
  }
}

export class StagedContainerCleanupError extends LeetxError {
  readonly stagedDir: string;
  readonly restoredDestination: string;

  constructor(options: {
    readonly stagedDir: string;
    readonly restoredDestination: string;
    readonly cause: unknown;
  }) {
    const detail = formatErrorDetail(options.cause);
    super(
      'STAGED_CONTAINER_CLEANUP_FAILED',
      `Restored approach directory to "${options.restoredDestination}", but failed to remove empty staging container "${options.stagedDir}": ${detail}. Remove "${options.stagedDir}" manually.`,
      1,
      options.cause,
    );
    this.stagedDir = options.stagedDir;
    this.restoredDestination = options.restoredDestination;
  }
}

/**
 * Executes every rollback step independently even if an earlier step fails, preserving the
 * original error. Throws TransactionRollbackError if any rollback step fails, or rethrows the
 * original error unchanged when all rollback steps succeed.
 */
export async function runRollback(
  operation: string,
  originalError: unknown,
  steps: readonly RollbackStep[],
  options?: { readonly code?: string | undefined },
): Promise<never> {
  const rollbackFailures: RollbackFailure[] = [];

  for (const item of steps) {
    try {
      await item.run();
    } catch (rollbackError) {
      if (rollbackError instanceof StagedContainerCleanupError) {
        rollbackFailures.push({
          step: 'remove empty staging container',
          resource: rollbackError.stagedDir,
          error: rollbackError,
        });
      } else {
        rollbackFailures.push({
          step: item.step,
          resource: item.resource,
          error: rollbackError,
        });
      }
    }
  }

  if (rollbackFailures.length > 0) {
    throw new TransactionRollbackError({
      operation,
      originalError,
      rollbackFailures,
      code: options?.code,
    });
  }

  throw originalError;
}

export class ConfigValidationError extends LeetxError {
  constructor(message: string, cause?: unknown) {
    super('CONFIG_VALIDATION_ERROR', message, 1, cause);
  }
}

export class StorageCorruptionError extends LeetxError {
  readonly filePath: string;

  constructor(filePath: string, message: string, cause?: unknown) {
    super('STORAGE_CORRUPTION', message, 1, cause);
    this.filePath = filePath;
  }
}

export class ProblemNotFoundError extends LeetxError {
  constructor(identifier: string | number) {
    super('PROBLEM_NOT_FOUND', `Problem "${identifier}" was not found in this workspace.`);
  }
}

export class ApproachNotFoundError extends LeetxError {
  constructor(problemId: number, approachName: string) {
    super(
      'APPROACH_NOT_FOUND',
      `Approach "${approachName}" was not found for problem #${problemId}.`,
    );
  }
}

export class UnsupportedLanguageError extends LeetxError {
  constructor(language: string) {
    const supported = SUPPORTED_LANGUAGES.map((lang) => lang.id).join(', ');
    super(
      'UNSUPPORTED_LANGUAGE',
      `Unsupported language "${language}". Supported languages: ${supported}.`,
    );
  }
}

export class InvalidIdentifierError extends LeetxError {
  constructor(kind: string, value: string, reason: string) {
    super('INVALID_IDENTIFIER', `Invalid ${kind} identifier "${value}": ${reason}`);
  }
}

export class TestCaseNotFoundError extends LeetxError {
  constructor(problemId: number, caseId: string) {
    super('TEST_CASE_NOT_FOUND', `Test case "${caseId}" was not found for problem #${problemId}.`);
  }
}

export class ProviderNotFoundError extends LeetxError {
  readonly providerId: string;

  constructor(providerId: string) {
    super('PROVIDER_NOT_FOUND', `Provider "${providerId}" is not registered.`);
    this.providerId = providerId;
  }
}

export class DuplicateProviderError extends ConflictError {
  readonly providerId: string;

  constructor(providerId: string) {
    super(`Provider "${providerId}" is already registered.`, 'DUPLICATE_PROVIDER');
    this.providerId = providerId;
  }
}

export class ProviderCapabilityError extends LeetxError {
  readonly providerId: string;
  readonly capability: string;

  constructor(providerId: string, capability: string, message?: string) {
    super(
      'PROVIDER_CAPABILITY_UNSUPPORTED',
      message ?? `Provider "${providerId}" does not support capability "${capability}".`,
    );
    this.providerId = providerId;
    this.capability = capability;
  }
}

export class ProviderConfigurationError extends LeetxError {
  readonly providerId?: string | undefined;

  constructor(message: string, providerId?: string, cause?: unknown) {
    super('PROVIDER_CONFIGURATION_ERROR', message, 1, cause);
    this.providerId = providerId;
  }
}
