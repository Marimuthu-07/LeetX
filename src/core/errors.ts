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
  constructor(message: string) {
    super('CONFLICT', message);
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
