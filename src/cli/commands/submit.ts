import { readFile as fsReadFile } from 'node:fs/promises';
import chalk from 'chalk';
import type { Command } from 'commander';
import type { ProblemMetadata } from '../../config/schema.js';
import type { ApproachManager } from '../../core/approach-manager.js';
import {
  ConflictError,
  InvalidIdentifierError,
  LeetxError,
  ProviderCapabilityError,
  RemoteSubmissionOutcomeUnknownError,
} from '../../core/errors.js';
import { validateLeetCodeSlugInput } from '../../providers/leetcode/leetcode-graphql-queries.js';
import { validateLeetCodeQuestionId } from '../../providers/leetcode/leetcode-submission-client.js';
import type {
  RemoteSubmissionStatus,
  SubmissionReceipt,
  SubmissionRequest,
} from '../../providers/provider.interface.js';
import { createCliContext } from '../context.js';
import {
  createCliProviderRegistryGetter,
  createLazyLeetCodeAuthGetter,
  resolveSelectedProvider,
  type ProviderCommandDependencies,
} from '../provider-resolution.js';

const CANONICAL_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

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

function enrichOutcomeUnknownError(
  error: RemoteSubmissionOutcomeUnknownError,
): RemoteSubmissionOutcomeUnknownError {
  const detail = error.message.trim();
  const providerLabel = error.providerId === 'leetcode' ? 'LeetCode' : error.providerId;
  const lower = detail.toLowerCase();
  const hasGuidance =
    lower.includes('check your remote submissions') &&
    (lower.includes('before attempting') || lower.includes('resubmit'));

  const message = hasGuidance
    ? `Submission outcome unknown: ${detail}`
    : `Submission outcome unknown: the submission may have reached ${providerLabel}. Check your remote submissions before attempting another submission.${detail.length > 0 ? ` (${detail})` : ''}`;

  return new RemoteSubmissionOutcomeUnknownError(error.providerId, message, error.httpStatus);
}

function printSubmissionSummary(params: {
  readonly providerId: string;
  readonly problem: ProblemMetadata;
  readonly approachName: string;
  readonly languageId: string;
  readonly receipt: SubmissionReceipt;
}): void {
  const { providerId, problem, approachName, languageId, receipt } = params;

  console.log('');
  console.log(`Provider:     ${providerId}`);
  console.log(`Problem:      ${problem.frontendId} - ${problem.title}`);
  console.log(`Approach:     ${approachName}`);
  console.log(`Language:     ${languageId}`);
  console.log(`Submission:   ${receipt.submissionId}`);
  console.log(`Status:       ${formatSubmissionStatus(receipt.status)}`);
  if (receipt.detail) {
    console.log(`Details:      ${receipt.detail}`);
  }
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
  const readSolutionFile = deps.readFile ?? ((filePath: string) => fsReadFile(filePath, 'utf8'));

  program
    .command('submit [problem-id]')
    .description('Submit a local approach solution to a remote submission provider')
    .option('-a, --approach <name>', 'Approach name (defaults to active approach)')
    .option('-l, --lang <language>', 'Language ID (defaults to active/default language)')
    .option('-p, --provider <provider>', 'Submission provider ID (overrides workspace defaultProvider)')
    .action(async (problemId: string | undefined, options: SubmitCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const providerId = await resolveSelectedProvider(options.provider, globalOpts.workspace, deps);
      const registry = getRegistry();
      const submissionProvider = registry.getSubmissionProvider(providerId);

      if (providerId === 'local') {
        throw new ProviderCapabilityError('local', 'submission');
      }

      const approachManager = getApproachManager(globalOpts.workspace);
      const resolved = await approachManager.resolveSolutionFile({
        problemIdentifier: problemId,
        approachName: options.approach,
        language: options.lang,
        createLanguageIfMissing: false,
      });

      const remoteProblem = validateSubmissionProblemMetadata(resolved.problem, providerId);
      const code = await readSolutionFile(resolved.filePath);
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

      console.log('Submitting solution...');

      let receipt: SubmissionReceipt;
      try {
        receipt = await submissionProvider.submitSolution(request);
      } catch (error) {
        if (error instanceof RemoteSubmissionOutcomeUnknownError) {
          throw enrichOutcomeUnknownError(error);
        }
        throw error;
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
