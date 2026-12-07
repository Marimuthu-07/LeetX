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
