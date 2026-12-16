import path from 'node:path';
import chalk from 'chalk';
import type { Command } from 'commander';
import type { ProblemMetadata } from '../../config/schema.js';
import type { ApproachManager } from '../../core/approach-manager.js';
import {
  AuthenticationRequiredError,
  ConflictError,
  InvalidCredentialsError,
  InvalidIdentifierError,
  KeychainUnavailableError,
  LeetxError,
  ProviderCapabilityError,
  ProviderConfigurationError,
  RemoteChallengeError,
  RemoteProviderUnavailableError,
  RemoteRateLimitError,
  RemoteSubmissionError,
  RemoteSubmissionOutcomeUnknownError,
  SessionExpiredError,
  UnsupportedLanguageError,
} from '../../core/errors.js';
import { validateLeetCodeSlugInput } from '../../providers/leetcode/leetcode-graphql-queries.js';
import { validateLeetCodeQuestionId } from '../../providers/leetcode/leetcode-submission-client.js';
import type {
  RemoteSubmissionStatus,
  SubmissionReceipt,
  SubmissionRequest,
} from '../../providers/provider.interface.js';
import { readRegularFileSafely } from '../../storage/atomic-fs.js';
import { createCliContext } from '../context.js';
import {
  createCliProviderRegistryGetter,
  createLazyLeetCodeAuthGetter,
  resolveSelectedProvider,
  type ProviderCommandDependencies,
} from '../provider-resolution.js';

const CANONICAL_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SUBMISSION_ID_LENGTH = 128;
const UNSAFE_TERMINAL_CONTROL_REGEX = /[\x00-\x1f\x7f-\x9f]/;

export type SubmitApproachResolver = Pick<ApproachManager, 'resolveSolutionFile'>;

export interface SubmitCommandDependencies extends ProviderCommandDependencies {
  readonly createApproachManager?: ((workspaceRoot?: string) => SubmitApproachResolver) | undefined;
  readonly readFile?: ((filePath: string) => Promise<string>) | undefined;
}

export interface SubmitCommandOptions {
  approach?: string;
  lang?: string;
  provider?: string;
}

interface ValidatedRemoteProblem {
  readonly externalId: string;
  readonly slug: string;
}

function validateGenericCanonicalSlug(rawSlug: string): string {
  const trimmed = rawSlug.trim();
  if (trimmed.length === 0) {
    throw new InvalidIdentifierError('problem slug', rawSlug, 'Slug cannot be empty.');
  }
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('.') ||
    trimmed.includes('\0')
  ) {
    throw new InvalidIdentifierError(
      'problem slug',
      rawSlug,
      'Path separators, dots, and traversal segments are not allowed.',
    );
  }
  const normalized = trimmed.toLowerCase();
  if (!CANONICAL_SLUG_REGEX.test(normalized)) {
    throw new InvalidIdentifierError(
      'problem slug',
      rawSlug,
      'Slug must use lowercase alphanumeric segments separated by single hyphens.',
    );
  }
  return normalized;
}

function validateSubmissionProblemMetadata(
  problem: ProblemMetadata,
  selectedProviderId: string,
): ValidatedRemoteProblem {
  const rawSourceProvider = problem.source?.provider;
  const sourceProvider =
    typeof rawSourceProvider === 'string' ? rawSourceProvider.trim().toLowerCase() : '';

  if (sourceProvider !== selectedProviderId) {
    throw new ConflictError(
      `Problem #${problem.id} ("${problem.title}") belongs to source provider "${rawSourceProvider ?? 'unknown'}", not "${selectedProviderId}".`,
    );
  }

  const rawExternalId = problem.source?.externalId;
  if (typeof rawExternalId !== 'string' || rawExternalId.trim().length === 0) {
    throw new InvalidIdentifierError(
      'problem externalId',
      String(rawExternalId ?? ''),
      `Problem #${problem.id} ("${problem.slug}") is missing source.externalId required for remote submission.`,
    );
  }

  const rawSlug = problem.slug;
  if (typeof rawSlug !== 'string' || rawSlug.trim().length === 0) {
    throw new InvalidIdentifierError(
      'problem slug',
      String(rawSlug ?? ''),
      `Problem #${problem.id} is missing a canonical problem slug.`,
    );
  }

  if (selectedProviderId === 'leetcode') {
    return {
      externalId: validateLeetCodeQuestionId(rawExternalId),
      slug: validateLeetCodeSlugInput(rawSlug),
    };
  }

  return {
    externalId: rawExternalId.trim(),
    slug: validateGenericCanonicalSlug(rawSlug),
  };
}

function formatSubmissionStatus(status: RemoteSubmissionStatus): string {
  switch (status) {
    case 'pending':
      return 'Pending';
    case 'processing':
      return 'Processing';
    case 'accepted':
      return 'Accepted';
    case 'wrong_answer':
      return 'Wrong Answer';
    case 'time_limit_exceeded':
      return 'Time Limit Exceeded';
    case 'memory_limit_exceeded':
      return 'Memory Limit Exceeded';
    case 'runtime_error':
      return 'Runtime Error';
    case 'compile_error':
      return 'Compile Error';
    case 'internal_error':
      return 'Internal Error';
    case 'unknown':
      return 'Unknown';
  }
}

function validateSafeHttpStatus(rawStatus: unknown): number | undefined {
  if (
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
  ) {
    return rawStatus;
  }
  return undefined;
}

function extractSafeDiagnosticTag(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const parts: string[] = [];
  const errName = (error as { name?: unknown }).name;
  if (typeof errName === 'string' && /^[a-zA-Z0-9_]{1,40}$/.test(errName)) {
    parts.push(errName);
  }
  const errno = (error as { code?: unknown }).code;
  if (typeof errno === 'string' && /^[A-Z0-9_]{1,32}$/.test(errno)) {
    parts.push(`code=${errno}`);
  }
  const rawStatus =
    (error as { httpStatus?: unknown; status?: unknown }).httpStatus ??
    (error as { status?: unknown }).status;
  const safeStatus = validateSafeHttpStatus(rawStatus);
  if (safeStatus !== undefined) {
    parts.push(`status=${safeStatus}`);
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

function sanitizeUnexpectedFileReadError(error: unknown, filePath: string): LeetxError {
  const tag = extractSafeDiagnosticTag(error);
  const fileName = path.basename(filePath) || 'solution';
  const detail = tag ? ` (${tag})` : '';
  return new LeetxError(
    'SUBMISSION_FILE_READ_ERROR',
    `Failed to read solution file "${fileName}"${detail}.`,
  );
}

function sanitizeUnexpectedSubmissionError(error: unknown, providerId: string): LeetxError {
  const tag = extractSafeDiagnosticTag(error);
  const detail = tag ? ` (${tag})` : '';
  return new LeetxError(
    'SUBMISSION_FAILED',
    `Submission to provider "${providerId}" failed unexpectedly${detail}. Details were omitted to protect sensitive data.`,
  );
}

function buildCanonicalOutcomeUnknownError(
  error: RemoteSubmissionOutcomeUnknownError,
  authoritativeProviderId: string,
): RemoteSubmissionOutcomeUnknownError {
  const safeHttpStatus = validateSafeHttpStatus(error.httpStatus);
  const providerLabel =
    authoritativeProviderId === 'leetcode' ? 'LeetCode' : authoritativeProviderId;
  const statusTag = safeHttpStatus !== undefined ? ` (HTTP ${safeHttpStatus})` : '';

  const message =
    `Submission outcome unknown: the submission may have reached ${providerLabel}${statusTag}. ` +
    'Check your remote submissions before attempting another submission.';

  return new RemoteSubmissionOutcomeUnknownError(
    authoritativeProviderId,
    message,
    safeHttpStatus,
  );
}

function reconstructSafeSubmissionError(
  error: unknown,
  authoritativeProviderId: string,
  resolvedLanguageId: string,
): LeetxError {
  if (error instanceof RemoteSubmissionOutcomeUnknownError) {
    return buildCanonicalOutcomeUnknownError(error, authoritativeProviderId);
  }

  const rawHttpStatus =
    typeof error === 'object' && error !== null
      ? (error as { httpStatus?: unknown }).httpStatus
      : undefined;
  const safeHttpStatus = validateSafeHttpStatus(rawHttpStatus);

  if (error instanceof RemoteChallengeError) {
    return new RemoteChallengeError(authoritativeProviderId, undefined, safeHttpStatus);
  }
  if (error instanceof RemoteRateLimitError) {
    return new RemoteRateLimitError(authoritativeProviderId, undefined, safeHttpStatus ?? 429);
  }
  if (error instanceof RemoteProviderUnavailableError) {
    const statusTag = safeHttpStatus !== undefined ? ` (HTTP ${safeHttpStatus})` : '';
    return new RemoteProviderUnavailableError(
      authoritativeProviderId,
      `Remote provider "${authoritativeProviderId}" is currently unavailable${statusTag}.`,
      safeHttpStatus,
    );
  }
  if (error instanceof RemoteSubmissionError) {
    return new RemoteSubmissionError(authoritativeProviderId);
  }
  if (error instanceof AuthenticationRequiredError) {
    return new AuthenticationRequiredError();
  }
  if (error instanceof InvalidCredentialsError) {
    return new InvalidCredentialsError();
  }
  if (error instanceof SessionExpiredError) {
    return new SessionExpiredError();
  }
  if (error instanceof KeychainUnavailableError) {
    return new KeychainUnavailableError('read');
  }
  if (error instanceof UnsupportedLanguageError) {
    return new UnsupportedLanguageError(resolvedLanguageId);
  }
  if (error instanceof InvalidIdentifierError) {
    return new InvalidIdentifierError(
      'submission',
      authoritativeProviderId,
      'Rejected by provider validation.',
    );
  }
  if (error instanceof ProviderCapabilityError) {
    return new ProviderCapabilityError(authoritativeProviderId, 'submission');
  }
  if (error instanceof ProviderConfigurationError) {
    return new ProviderConfigurationError(
      `Provider "${authoritativeProviderId}" is misconfigured.`,
      authoritativeProviderId,
    );
  }

  return sanitizeUnexpectedSubmissionError(error, authoritativeProviderId);
}

function createInvalidSubmissionReceiptError(providerId: string, reason: string): LeetxError {
  const providerLabel = providerId === 'leetcode' ? 'LeetCode' : providerId;
  return new LeetxError(
    'INVALID_SUBMISSION_RECEIPT',
    `Provider "${providerId}" returned ${reason}; the submission may have reached ${providerLabel}. Check your remote submissions before attempting another submission.`,
  );
}

function validateSubmissionId(rawId: unknown, providerId: string): string {
  if (typeof rawId !== 'string' || rawId.length === 0) {
    throw createInvalidSubmissionReceiptError(providerId, 'an empty or invalid submission ID');
  }
  if (rawId !== rawId.trim()) {
    throw createInvalidSubmissionReceiptError(
      providerId,
      'a submission ID with leading or trailing whitespace',
    );
  }
  if (rawId.length > MAX_SUBMISSION_ID_LENGTH) {
    throw createInvalidSubmissionReceiptError(
      providerId,
      `a submission ID exceeding ${MAX_SUBMISSION_ID_LENGTH} characters`,
    );
  }
  if (UNSAFE_TERMINAL_CONTROL_REGEX.test(rawId)) {
    throw createInvalidSubmissionReceiptError(
      providerId,
      'a submission ID containing unsafe control or escape characters',
    );
  }
  return rawId;
}

function printSubmissionSummary(params: {
  readonly providerId: string;
  readonly problem: ProblemMetadata;
  readonly approachName: string;
  readonly languageId: string;
  readonly receipt: SubmissionReceipt;
}): void {
  const { providerId, problem, approachName, languageId, receipt } = params;
  if (typeof receipt !== 'object' || receipt === null) {
    throw createInvalidSubmissionReceiptError(providerId, 'an invalid submission receipt');
  }
  const submissionId = validateSubmissionId(receipt.submissionId, providerId);

  console.log('Submitting solution...');
  console.log('');
  console.log(`Provider:     ${providerId}`);
  console.log(`Problem:      ${problem.frontendId} - ${problem.title}`);
  console.log(`Approach:     ${approachName}`);
  console.log(`Language:     ${languageId}`);
  console.log(`Submission:   ${submissionId}`);
  console.log(`Status:       ${formatSubmissionStatus(receipt.status)}`);
  console.log('');

  if (receipt.status === 'pending' || receipt.status === 'processing') {
    console.log(chalk.green('Submission was sent successfully.'));
    console.log('Check the remote submission status separately.');
    return;
  }

  if (receipt.status === 'unknown') {
    console.log(chalk.green('Submission was sent successfully.'));
    console.log(
      chalk.yellow(
        'Provider returned an unknown receipt status; check the remote submission status separately.',
      ),
    );
    return;
  }

  console.log(chalk.green('Submission was sent successfully.'));
  console.log('Receipt is not a final verdict; check the remote submission status separately.');
}

export function registerSubmitCommand(
  program: Command,
  deps: SubmitCommandDependencies = {},
): void {
  const getApproachManager = (workspaceRoot?: string): SubmitApproachResolver =>
    deps.createApproachManager?.(workspaceRoot) ?? createCliContext(workspaceRoot).approachManager;
  const getAuth = createLazyLeetCodeAuthGetter(deps);
  const getRegistry = createCliProviderRegistryGetter(deps, getAuth);
  const usingInjectedReader = deps.readFile !== undefined;
  const readSolutionFile =
    deps.readFile ??
    ((filePath: string) =>
      readRegularFileSafely(filePath, { expectedDir: path.dirname(filePath) }));

  program
    .command('submit [problem-id]')
    .description('Submit a local approach solution to a remote submission provider')
    .option('-a, --approach <name>', 'Approach name (defaults to active approach)')
    .option('-l, --lang <language>', 'Language ID (defaults to active/default language)')
    .option('-p, --provider <provider>', 'Submission provider ID (overrides workspace defaultProvider)')
    .action(async (problemId: string | undefined, options: SubmitCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const providerId = await resolveSelectedProvider(options.provider, globalOpts.workspace, deps);
      if (providerId === 'local') {
        throw new ProviderCapabilityError('local', 'submission');
      }

      const registry = getRegistry();
      const submissionProvider = registry.getSubmissionProvider(providerId);

      const approachManager = getApproachManager(globalOpts.workspace);
      const resolved = await approachManager.resolveSolutionFile({
        problemIdentifier: problemId,
        approachName: options.approach,
        language: options.lang,
        createLanguageIfMissing: false,
      });

      const remoteProblem = validateSubmissionProblemMetadata(resolved.problem, providerId);
      let code: string;
      try {
        code = await readSolutionFile(resolved.filePath);
      } catch (error) {
        if (
          !usingInjectedReader &&
          error instanceof LeetxError &&
          error.constructor === LeetxError &&
          error.code === 'UNSAFE_PATH'
        ) {
          throw error;
        }
        throw sanitizeUnexpectedFileReadError(error, resolved.filePath);
      }

      if (code.trim().length === 0) {
        throw new LeetxError(
          'INVALID_SUBMISSION_REQUEST',
          `Solution file "${resolved.filePath}" is empty or contains only whitespace.`,
        );
      }

      const request: SubmissionRequest = {
        problem: {
          externalId: remoteProblem.externalId,
          slug: remoteProblem.slug,
        },
        languageId: resolved.language.id,
        code,
      };

      let receipt: SubmissionReceipt;
      try {
        receipt = await submissionProvider.submitSolution(request);
      } catch (error) {
        throw reconstructSafeSubmissionError(error, providerId, resolved.language.id);
      }

      printSubmissionSummary({
        providerId,
        problem: resolved.problem,
        approachName: resolved.approach.name,
        languageId: resolved.language.id,
        receipt,
      });
    });
}
