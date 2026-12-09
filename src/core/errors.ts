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

function formatErrorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class SetupRollbackError extends LeetxError {
  readonly originalError: unknown;
  readonly rollbackFailures: readonly RollbackFailure[];

  constructor(options: {
    readonly originalError: unknown;
    readonly rollbackFailures: readonly RollbackFailure[];
  }) {
    const originalDetail = formatErrorDetail(options.originalError);
    const rollbackDetails = options.rollbackFailures
      .map((failure) => `[${failure.step} (${failure.resource}): ${formatErrorDetail(failure.error)}]`)
      .join('; ');
    const message =
      `Setup failed: ${originalDetail}. Additionally, ${options.rollbackFailures.length} rollback step(s) failed: ${rollbackDetails}`;

    super('SETUP_ROLLBACK_FAILED', message, 1, options.originalError);
    this.originalError = options.originalError;
    this.rollbackFailures = [...options.rollbackFailures];
  }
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
