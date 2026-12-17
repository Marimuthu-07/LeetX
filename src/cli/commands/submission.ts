import chalk from 'chalk';
import type { Command } from 'commander';
import {
  AuthenticationRequiredError,
  InvalidCredentialsError,
  InvalidIdentifierError,
  KeychainUnavailableError,
  LeetxError,
  ProviderCapabilityError,
  ProviderConfigurationError,
  RemoteChallengeError,
  RemoteProviderUnavailableError,
  RemoteRateLimitError,
  RemoteSchemaError,
  SessionExpiredError,
} from '../../core/errors.js';
import type {
  RemoteSubmissionStatus,
  SubmissionOutcome,
} from '../../providers/provider.interface.js';
import {
  createCliProviderRegistryGetter,
  createLazyLeetCodeAuthGetter,
  normalizeExplicitProvider,
  type ProviderCommandDependencies,
} from '../provider-resolution.js';

const DEFAULT_SUBMISSION_STATUS_PROVIDER = 'leetcode';
const MAX_PROVIDER_ID_LENGTH = 64;
const MAX_SUBMISSION_ID_LENGTH = 128;
const MAX_CHECKED_AT_LENGTH = 64;
const UNSAFE_TERMINAL_CONTROL_REGEX = /[\x00-\x1f\x7f-\x9f]/;
const SAFE_ERROR_NAME_REGEX = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_ERRNO_CODE_REGEX = /^[A-Z][A-Z0-9_]{0,31}$/;

const STATUS_LABELS: Readonly<Record<RemoteSubmissionStatus, string>> = {
  pending: 'Pending',
  processing: 'Processing',
  accepted: 'Accepted',
  wrong_answer: 'Wrong Answer',
  time_limit_exceeded: 'Time Limit Exceeded',
  memory_limit_exceeded: 'Memory Limit Exceeded',
  runtime_error: 'Runtime Error',
  compile_error: 'Compile Error',
  internal_error: 'Internal Error',
  unknown: 'Unknown',
};

export type SubmissionCommandDependencies = ProviderCommandDependencies;

export interface SubmissionStatusCommandOptions {
  provider?: string | undefined;
  json?: boolean | undefined;
}

export interface SubmissionStatusJsonOutput {
  readonly providerId: string;
  readonly submissionId: string;
  readonly status: RemoteSubmissionStatus;
  readonly runtimeMs?: number;
  readonly memoryKb?: number;
  readonly passedTestcases?: number;
  readonly totalTestcases?: number;
  readonly checkedAt?: string;
}

function isValidProviderId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_PROVIDER_ID_LENGTH &&
    !UNSAFE_TERMINAL_CONTROL_REGEX.test(value)
  );
}

function validateProviderId(rawId: unknown): string {
  if (!isValidProviderId(rawId)) {
    throw new LeetxError(
      'INVALID_IDENTIFIER',
      'Invalid provider ID: must be a non-empty string of at most 64 characters without control characters.',
    );
  }

  return rawId;
}

function resolveSubmissionStatusProviderId(
  explicitProvider: string | undefined,
): string {
  const rawProvider = explicitProvider ?? DEFAULT_SUBMISSION_STATUS_PROVIDER;
  if (
    typeof rawProvider !== 'string' ||
    UNSAFE_TERMINAL_CONTROL_REGEX.test(rawProvider)
  ) {
    throw new LeetxError(
      'INVALID_IDENTIFIER',
      'Invalid provider ID: must be a non-empty string of at most 64 characters without control characters.',
    );
  }

  let normalized: string;
  try {
    normalized =
      explicitProvider !== undefined
        ? normalizeExplicitProvider(rawProvider)
        : rawProvider.trim().toLowerCase();
  } catch {
    throw new LeetxError(
      'INVALID_IDENTIFIER',
      'Invalid provider ID: must be a non-empty string of at most 64 characters without control characters.',
    );
  }

  return validateProviderId(normalized);
}

function isValidSubmissionId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value === value.trim() &&
    value.length <= MAX_SUBMISSION_ID_LENGTH &&
    !UNSAFE_TERMINAL_CONTROL_REGEX.test(value)
  );
}

function validateSubmissionId(rawId: unknown): string {
  if (!isValidSubmissionId(rawId)) {
    throw new LeetxError(
      'INVALID_IDENTIFIER',
      'Invalid submission ID: must be non-empty, have no leading/trailing whitespace or control characters, and be at most 128 characters.',
    );
  }

  return rawId;
}

function validateSafeHttpStatus(status: unknown): number | undefined {
  if (
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
  ) {
    return status;
  }

  return undefined;
}

function extractSafeDiagnosticTag(error: unknown): string {
  if (typeof error !== 'object' || error === null) {
    return typeof error;
  }

  const candidate = error as {
    name?: unknown;
    code?: unknown;
    httpStatus?: unknown;
  };
  const parts: string[] = [];

  if (
    typeof candidate.name === 'string' &&
    SAFE_ERROR_NAME_REGEX.test(candidate.name)
  ) {
    parts.push(candidate.name);
  }

  if (
    typeof candidate.code === 'string' &&
    SAFE_ERRNO_CODE_REGEX.test(candidate.code)
  ) {
    parts.push(`code=${candidate.code}`);
  }

  const httpStatus = validateSafeHttpStatus(candidate.httpStatus);
  if (httpStatus !== undefined) {
    parts.push(`httpStatus=${String(httpStatus)}`);
  }

  return parts.length > 0 ? parts.join(' ') : 'Error';
}

function reconstructSafeStatusError(
  error: unknown,
  rawAuthoritativeProviderId: string,
): LeetxError {
  const authoritativeProviderId = validateProviderId(rawAuthoritativeProviderId);
  if (error instanceof InvalidIdentifierError) {
    return new LeetxError(
      'INVALID_IDENTIFIER',
      `Invalid submission ID for provider "${authoritativeProviderId}".`,
    );
  }

  if (error instanceof AuthenticationRequiredError) {
    return new AuthenticationRequiredError(
      `Authentication is required for provider "${authoritativeProviderId}". Run "leetx auth login" first.`,
    );
  }

  if (error instanceof InvalidCredentialsError) {
    return new InvalidCredentialsError(
      `Stored credentials for provider "${authoritativeProviderId}" are invalid or malformed. Run "leetx auth login" to re-authenticate.`,
    );
  }

  if (error instanceof SessionExpiredError) {
    return new SessionExpiredError(
      `Session for provider "${authoritativeProviderId}" has expired or signed out. Run "leetx auth login" to re-authenticate.`,
    );
  }

  if (error instanceof KeychainUnavailableError) {
    return new KeychainUnavailableError('read');
  }

  if (error instanceof RemoteChallengeError) {
    return new RemoteChallengeError(
      authoritativeProviderId,
      undefined,
      validateSafeHttpStatus(error.httpStatus),
    );
  }

  if (error instanceof RemoteRateLimitError) {
    return new RemoteRateLimitError(
      authoritativeProviderId,
      undefined,
      validateSafeHttpStatus(error.httpStatus),
    );
  }

  if (error instanceof RemoteProviderUnavailableError) {
    return new RemoteProviderUnavailableError(
      authoritativeProviderId,
      undefined,
      validateSafeHttpStatus(error.httpStatus),
    );
  }

  if (error instanceof RemoteSchemaError) {
    return new RemoteSchemaError(
      authoritativeProviderId,
      `Remote provider "${authoritativeProviderId}" returned a malformed submission status response.`,
    );
  }

  if (error instanceof ProviderCapabilityError) {
    const safeCapability =
      error.capability === 'submission' || error.capability === 'submissionStatus'
        ? error.capability
        : 'submissionStatus';
    return new ProviderCapabilityError(authoritativeProviderId, safeCapability);
  }

  if (error instanceof ProviderConfigurationError) {
    return new ProviderConfigurationError(
      `Invalid provider configuration for "${authoritativeProviderId}".`,
    );
  }

  if (
    error instanceof LeetxError &&
    error.code === 'INVALID_IDENTIFIER'
  ) {
    return new LeetxError(
      'INVALID_IDENTIFIER',
      `Invalid submission ID for provider "${authoritativeProviderId}".`,
    );
  }

  const tag = extractSafeDiagnosticTag(error);
  return new LeetxError(
    'SUBMISSION_STATUS_FAILED',
    `Submission status lookup failed (${tag}). Check your network connection or provider state and try again.`,
  );
}

function isRemoteSubmissionStatus(
  value: unknown,
): value is RemoteSubmissionStatus {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(STATUS_LABELS, value)
  );
}

function toSafeMetric(value: unknown, integerOnly: boolean): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }

  if (integerOnly && !Number.isInteger(value)) {
    return undefined;
  }

  return value;
}

function toSafeCheckedAt(value: unknown): string | undefined {
  if (
    typeof value === 'string' &&
    value.length > 0 &&
    value === value.trim() &&
    value.length <= MAX_CHECKED_AT_LENGTH &&
    !UNSAFE_TERMINAL_CONTROL_REGEX.test(value)
  ) {
    return value;
  }

  return undefined;
}

function buildNormalizedOutput(
  rawProviderId: string,
  requestedSubmissionId: string,
  outcome: SubmissionOutcome,
): SubmissionStatusJsonOutput {
  const providerId = validateProviderId(rawProviderId);

  if (typeof outcome !== 'object' || outcome === null) {
    throw new RemoteSchemaError(
      providerId,
      `Remote provider "${providerId}" returned an invalid submission status response.`,
    );
  }

  if (!isValidSubmissionId(outcome.submissionId)) {
    throw new RemoteSchemaError(
      providerId,
      `Remote provider "${providerId}" returned an invalid submission ID.`,
    );
  }

  if (outcome.submissionId !== requestedSubmissionId) {
    throw new RemoteSchemaError(
      providerId,
      `Remote provider "${providerId}" returned a mismatched submission ID.`,
    );
  }

  if (!isRemoteSubmissionStatus(outcome.status)) {
    throw new RemoteSchemaError(
      providerId,
      `Remote provider "${providerId}" returned an unrecognized submission status.`,
    );
  }

  const runtimeMs = toSafeMetric(outcome.runtimeMs, false);
  const memoryKb = toSafeMetric(outcome.memoryKb, false);
  const passedTestcases = toSafeMetric(outcome.passedTestcases, true);
  const totalTestcases = toSafeMetric(outcome.totalTestcases, true);
  const checkedAt = toSafeCheckedAt(outcome.checkedAt);

  return {
    providerId,
    submissionId: outcome.submissionId,
    status: outcome.status,
    ...(runtimeMs !== undefined ? { runtimeMs } : {}),
    ...(memoryKb !== undefined ? { memoryKb } : {}),
    ...(passedTestcases !== undefined ? { passedTestcases } : {}),
    ...(totalTestcases !== undefined ? { totalTestcases } : {}),
    ...(checkedAt !== undefined ? { checkedAt } : {}),
  };
}

function formatStatusLabel(status: RemoteSubmissionStatus): string {
  return STATUS_LABELS[status];
}

function styleStatusLabel(status: RemoteSubmissionStatus): string {
  const label = formatStatusLabel(status);
  if (status === 'accepted') {
    return chalk.green(label);
  }

  if (status === 'pending' || status === 'processing') {
    return chalk.yellow(label);
  }

  if (status === 'unknown') {
    return chalk.gray(label);
  }

  return chalk.red(label);
}

function printHumanStatus(output: SubmissionStatusJsonOutput): void {
  console.log('');
  console.log(chalk.bold('LeetX Submission Status'));
  console.log('');
  console.log(`  Provider:       ${output.providerId}`);
  console.log(`  Submission ID:  ${output.submissionId}`);
  console.log(`  Verdict:        ${styleStatusLabel(output.status)}`);

  if (output.runtimeMs !== undefined) {
    console.log(`  Runtime:        ${output.runtimeMs} ms`);
  }

  if (output.memoryKb !== undefined) {
    console.log(`  Memory:         ${output.memoryKb} KB`);
  }

  if (
    output.passedTestcases !== undefined &&
    output.totalTestcases !== undefined
  ) {
    console.log(
      `  Testcases:      ${output.passedTestcases} / ${output.totalTestcases}`,
    );
  }

  console.log('');
}

export function registerSubmissionCommand(
  program: Command,
  deps: SubmissionCommandDependencies = {},
): void {
  const getAuth = createLazyLeetCodeAuthGetter(deps);
  const getRegistry = createCliProviderRegistryGetter(deps, getAuth);

  const submissionCommand = program
    .command('submission')
    .description('Inspect remote submission state');

  submissionCommand
    .command('status <submission-id>')
    .description('Check the status of a remote submission')
    .option(
      '-p, --provider <provider>',
      'Explicitly select provider (default: leetcode)',
    )
    .option('--json', 'Output normalized submission status as JSON')
    .action(
      async (
        rawSubmissionId: string,
        options: SubmissionStatusCommandOptions,
      ) => {
        const submissionId = validateSubmissionId(rawSubmissionId);
        const providerId = resolveSubmissionStatusProviderId(options.provider);

        const registry = getRegistry();
        const capabilities = registry.getCapabilities(providerId);

        if (!capabilities.submission) {
          throw new ProviderCapabilityError(providerId, 'submission');
        }

        if (!capabilities.submissionStatus) {
          throw new ProviderCapabilityError(providerId, 'submissionStatus');
        }

        const submissionProvider = registry.getSubmissionProvider(providerId);
        if (typeof submissionProvider.getSubmissionStatus !== 'function') {
          throw new ProviderCapabilityError(providerId, 'submissionStatus');
        }

        let rawOutcome: SubmissionOutcome;
        try {
          rawOutcome = await submissionProvider.getSubmissionStatus({
            submissionId,
          });
        } catch (error) {
          throw reconstructSafeStatusError(error, providerId);
        }

        const output = buildNormalizedOutput(
          providerId,
          submissionId,
          rawOutcome,
        );

        if (options.json) {
          console.log(JSON.stringify(output, null, 2));
          return;
        }

        printHumanStatus(output);
      },
    );
}
