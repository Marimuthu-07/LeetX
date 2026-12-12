import path from 'node:path';
import chalk from 'chalk';
import type { Command } from 'commander';
import type { AuthStatus } from '../../auth/auth-status.js';
import { LeetCodeAuthService } from '../../auth/leetcode-auth-service.js';
import { DifficultySchema, type Difficulty } from '../../config/schema.js';
import {
  AuthenticationRequiredError,
  ConfigValidationError,
  ConflictError,
  InvalidCredentialsError,
  InvalidIdentifierError,
  KeychainUnavailableError,
  ProblemNotFoundError,
  ProviderCapabilityError,
  RemoteConversionError,
  SessionExpiredError,
} from '../../core/errors.js';
import type { ProblemManager } from '../../core/problem-manager.js';
import {
  createDefaultProviderRegistry,
  type LazyLeetCodeAuth,
} from '../../providers/default-registry.js';
import type { FetchLike } from '../../providers/leetcode/leetcode-graphql-client.js';
import {
  DEFAULT_LEETCODE_SEARCH_LIMIT,
  MAX_LEETCODE_SEARCH_LIMIT,
} from '../../providers/leetcode/leetcode-graphql-queries.js';
import { adaptNormalizedQuestionToProblemDetail } from '../../providers/leetcode/leetcode-problem-adapter.js';
import { LeetCodeProblemProvider } from '../../providers/leetcode/leetcode-problem-provider.js';
import { LeetCodeSessionValidator } from '../../providers/leetcode/leetcode-session-validator.js';
import type { ProviderRegistry } from '../../providers/provider-registry.js';
import type { ProblemDetail, ProblemSummary } from '../../providers/provider.interface.js';
import { pathExists } from '../../storage/atomic-fs.js';
import { JsonStorageBackend } from '../../storage/json-storage.js';
import { getConfigPath } from '../../utils/paths.js';
import { createCliContext } from '../context.js';
import { isInteractiveTerminal } from '../prompts/confirm.js';
import { printLocalPickResult, runLocalPickFlow, type PickCommandOptions } from './pick.js';

const QUALIFIED_PREFIX_REGEX = /^[a-z0-9][a-z0-9_-]*$/;
const POSITIVE_INT_STRING_REGEX = /^[1-9]\d*$/;

export interface ProblemCommandDependencies {
  readonly createProviderRegistry?: (() => ProviderRegistry) | undefined;
  readonly createAuthService?: (() => LazyLeetCodeAuth) | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly createProblemManager?: ((workspaceRoot?: string) => ProblemManager) | undefined;
  readonly readDefaultProvider?: ((workspaceRoot: string) => Promise<string | undefined>) | undefined;
  readonly isInteractive?: (() => boolean) | undefined;
}

export interface ProblemSearchCommandOptions {
  provider?: string;
  difficulty?: string;
  tag?: string[];
  limit?: string;
  json?: boolean;
}

export interface ProblemPickCommandOptions extends PickCommandOptions {
  provider?: string;
  activate?: boolean;
}

export interface ProblemDailyCommandOptions {
  provider?: string;
  import?: boolean;
  activate?: boolean;
  json?: boolean;
}

interface ParsedIdentifier {
  readonly raw: string;
  readonly prefix?: string | undefined;
  readonly value: string;
}

function normalizeExplicitProvider(rawProvider: string): string {
  const normalized = rawProvider.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new InvalidIdentifierError('provider', rawProvider, 'Provider ID cannot be empty.');
  }
  return normalized;
}

function parseQualifiedIdentifier(rawIdentifier: string): ParsedIdentifier {
  const trimmed = rawIdentifier.trim();
  if (trimmed.length === 0) {
    throw new InvalidIdentifierError('problem', rawIdentifier, 'Problem identifier cannot be empty.');
  }
  if (!trimmed.includes(':')) {
    return { raw: trimmed, value: trimmed };
  }

  const parts = trimmed.split(':');
  if (parts.length !== 2) {
    throw new InvalidIdentifierError(
      'problem',
      rawIdentifier,
      'Qualified problem identifier must use "<provider>:<id-or-slug>".',
    );
  }

  const prefix = parts[0]!.trim().toLowerCase();
  const value = parts[1]!.trim();
  if (prefix.length === 0 || value.length === 0 || !QUALIFIED_PREFIX_REGEX.test(prefix)) {
    throw new InvalidIdentifierError(
      'problem',
      rawIdentifier,
      'Qualified problem identifier must use a valid non-empty "<provider>:<id-or-slug>".',
    );
  }

  return { raw: trimmed, prefix, value };
}

async function resolveDefaultWorkspaceProvider(
  workspaceRoot: string | undefined,
  readDefaultProvider?: (workspaceRoot: string) => Promise<string | undefined>,
): Promise<string> {
  const resolvedRoot = path.resolve(workspaceRoot ?? process.cwd());
  if (readDefaultProvider) {
    return (await readDefaultProvider(resolvedRoot)) ?? 'local';
  }
  if (!(await pathExists(getConfigPath(resolvedRoot)))) {
    return 'local';
  }
  const storage = new JsonStorageBackend(resolvedRoot);
  const config = await storage.readConfig();
  return config.defaultProvider;
}

async function resolveSelectedProvider(
  explicitProvider: string | undefined,
  workspaceRoot: string | undefined,
  deps: ProblemCommandDependencies,
): Promise<string> {
  if (explicitProvider !== undefined) {
    return normalizeExplicitProvider(explicitProvider);
  }
  return resolveDefaultWorkspaceProvider(workspaceRoot, deps.readDefaultProvider);
}

function parseSearchDifficulty(raw?: string): Difficulty | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const parsed = DifficultySchema.safeParse(raw.trim().toLowerCase());
  if (!parsed.success) {
    throw new ConfigValidationError(
      `Invalid difficulty "${raw}". Expected one of: easy, medium, hard.`,
    );
  }
  return parsed.data;
}

function parseSearchLimit(raw?: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!POSITIVE_INT_STRING_REGEX.test(trimmed)) {
    throw new ConfigValidationError(
      `Invalid --limit "${raw}". Expected an integer between 1 and ${MAX_LEETCODE_SEARCH_LIMIT}.`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LEETCODE_SEARCH_LIMIT) {
    throw new ConfigValidationError(
      `Invalid --limit "${raw}". Expected an integer between 1 and ${MAX_LEETCODE_SEARCH_LIMIT}.`,
    );
  }
  return value;
}

function collectTagOption(value: string, previous: string[]): string[] {
  const parts = value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return [...previous, ...parts];
}

function formatPaidBadge(isPaidOnly: boolean, useColor = true): string {
  if (!isPaidOnly) {
    return useColor ? chalk.dim('free') : 'free';
  }
  return useColor ? chalk.yellow('paid') : 'paid';
}

function formatDifficulty(difficulty: Difficulty): string {
  if (difficulty === 'easy') {
    return chalk.green(difficulty.padEnd(7));
  }
  if (difficulty === 'medium') {
    return chalk.yellow(difficulty.padEnd(7));
  }
  return chalk.red(difficulty.padEnd(7));
}

function buildSearchSummaryText(
  providerId: string,
  results: readonly ProblemSummary[],
  effectiveLimit: number,
): void {
  if (results.length === 0) {
    console.log(chalk.yellow(`No matching problems found on provider "${providerId}".`));
    return;
  }

  console.log(chalk.bold(`Search results from ${providerId} (${results.length})`));
  for (const item of results) {
    const paidLabel = formatPaidBadge(item.isPaidOnly, true);
    console.log(
      `  ${item.frontendId.padEnd(6)} ${item.title.padEnd(36)} ${formatDifficulty(item.difficulty)} ${item.slug} [${paidLabel}]`,
    );
  }

  if (results.length >= effectiveLimit) {
    console.log(
      chalk.dim(
        `Showing first ${results.length} result(s) (limit=${effectiveLimit}; pagination offset is not supported).`,
      ),
    );
  }
}

async function throwRestrictedContentError(
  providerId: string,
  slug: string,
  getAuthStatus: () => Promise<AuthStatus>,
): Promise<never> {
  const status = await getAuthStatus();
  if (status.state === 'unavailable') {
    throw new KeychainUnavailableError(
      'read',
      `Problem "${slug}" is marked paid-only on "${providerId}", and the OS credential store is unavailable or locked.`,
    );
  }
  if (status.state === 'unauthenticated') {
    throw new AuthenticationRequiredError(
      `Problem "${slug}" is marked paid-only on "${providerId}" and no stored credentials were found. Run "leetx auth login" to authenticate.`,
    );
  }
  if (status.credentialsMalformed) {
    throw new InvalidCredentialsError(
      `Problem "${slug}" is marked paid-only on "${providerId}", and stored credentials are malformed or invalid. Run "leetx auth login" to re-authenticate.`,
    );
  }
  if (status.state === 'expired') {
    throw new SessionExpiredError(
      `Problem "${slug}" is marked paid-only on "${providerId}", and your session appears expired or signed out. Run "leetx auth login" to re-authenticate.`,
    );
  }
  if (status.state === 'unverified') {
    throw new RemoteConversionError(
      providerId,
      'content_access',
      `Problem "${slug}" is marked paid-only on "${providerId}" and returned no accessible content after retrying with stored credentials. Your session status was not verified online and may be expired, signed out, or lack entitlement — run "leetx auth status --validate" to verify.`,
    );
  }
  throw new RemoteConversionError(
    providerId,
    'content_access',
    `Problem "${slug}" is marked paid-only on "${providerId}" and returned no accessible content even for an authenticated session (premium entitlement may be required or upstream withheld content).`,
  );
}

export function registerProblemCommand(
  program: Command,
  deps: ProblemCommandDependencies = {},
): void {
  const getProblemManager = (workspaceRoot?: string): ProblemManager =>
    deps.createProblemManager?.(workspaceRoot) ?? createCliContext(workspaceRoot).problemManager;

  const getAuth = (() => {
    let authInstance: LazyLeetCodeAuth | undefined;
    return (): LazyLeetCodeAuth => {
      if (!authInstance) {
        authInstance =
          deps.createAuthService?.() ??
          new LeetCodeAuthService({
            ...(deps.fetch !== undefined
              ? { validator: new LeetCodeSessionValidator({ fetch: deps.fetch }) }
              : {}),
          });
      }
      return authInstance;
    };
  })();

  const getRegistry = (): ProviderRegistry =>
    deps.createProviderRegistry?.() ??
    createDefaultProviderRegistry({
      fetch: deps.fetch,
      createAuthService: () => getAuth(),
    });

  const problemCmd = program
    .command('problem')
    .description('Search, inspect daily challenges, and pick local or remote problems');

  problemCmd
    .command('search [query]')
    .description('Search problems on a remote provider (requires explicit remote provider or defaultProvider)')
    .option('-p, --provider <provider>', 'Provider ID (overrides workspace defaultProvider)')
    .option('-d, --difficulty <level>', 'Filter by difficulty (easy, medium, hard)')
    .option('-t, --tag <tag>', 'Filter by topic tag (repeatable or comma-separated)', collectTagOption, [])
    .option('-l, --limit <n>', `Maximum number of results (1-${MAX_LEETCODE_SEARCH_LIMIT})`)
    .option('--json', 'Output search results as JSON')
    .action(async (rawQuery: string | undefined, options: ProblemSearchCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const providerId = await resolveSelectedProvider(options.provider, globalOpts.workspace, deps);
      const registry = getRegistry();
      const provider = registry.getProblemProvider(providerId);
      if (!provider.capabilities.remoteSearch) {
        throw new ProviderCapabilityError(provider.id, 'remoteSearch');
      }

      const difficulty = parseSearchDifficulty(options.difficulty);
      const limit = parseSearchLimit(options.limit);
      const tags = options.tag && options.tag.length > 0 ? options.tag : undefined;
      const query = rawQuery?.trim() ? rawQuery.trim() : undefined;

      const results = await provider.searchProblems({
        query,
        difficulty,
        tags,
        limit,
      });

      const effectiveLimit = limit ?? DEFAULT_LEETCODE_SEARCH_LIMIT;
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              provider: provider.id,
              ...(query !== undefined ? { query } : {}),
              ...(difficulty !== undefined ? { difficulty } : {}),
              ...(tags !== undefined ? { tags } : {}),
              limit: effectiveLimit,
              results,
            },
            null,
            2,
          ),
        );
        return;
      }

      buildSearchSummaryText(provider.id, results, effectiveLimit);
    });

  problemCmd
    .command('pick <identifier>')
    .description('Select a local problem or fetch & hydrate a remote problem into the workspace')
    .option('-p, --provider <provider>', 'Provider ID (overrides workspace defaultProvider)')
    .option('-t, --title <title>', 'Problem title (local creation only)')
    .option('-s, --slug <slug>', 'Problem slug (local creation only)')
    .option('-d, --difficulty <level>', 'Difficulty: easy, medium, or hard (local creation only)')
    .option('--tags <tags>', 'Comma-separated topic tags (local creation only)')
    .option('--no-activate', 'Hydrate remote problem without making it active')
    .option('--json', 'Output result as JSON')
    .action(async (rawIdentifier: string, options: ProblemPickCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const explicitProvider =
        options.provider !== undefined ? normalizeExplicitProvider(options.provider) : undefined;
      const parsedId = parseQualifiedIdentifier(rawIdentifier);

      if (explicitProvider !== undefined && parsedId.prefix !== undefined) {
        if (parsedId.prefix === 'workspace' && explicitProvider !== 'local') {
          throw new ConflictError(
            `Workspace-qualified identifier "${parsedId.raw}" cannot be used with remote provider "${explicitProvider}".`,
          );
        }
        if (parsedId.prefix !== 'workspace' && parsedId.prefix !== explicitProvider) {
          throw new ConflictError(
            `Qualified identifier "${parsedId.raw}" conflicts with --provider "${explicitProvider}".`,
          );
        }
      }

      const providerId =
        explicitProvider !== undefined
          ? explicitProvider
          : parsedId.prefix === 'workspace'
            ? 'local'
            : parsedId.prefix !== undefined
              ? parsedId.prefix
              : await resolveDefaultWorkspaceProvider(
                  globalOpts.workspace,
                  deps.readDefaultProvider,
                );

      const problemManager = getProblemManager(globalOpts.workspace);

      if (providerId === 'local') {
        if (
          parsedId.prefix === 'workspace' ||
          parsedId.prefix === 'local' ||
          !POSITIVE_INT_STRING_REGEX.test(parsedId.value)
        ) {
          let record;
          try {
            record = await problemManager.resolveProblem(parsedId.raw);
          } catch (error) {
            if (
              error instanceof ProblemNotFoundError &&
              parsedId.prefix === 'local' &&
              POSITIVE_INT_STRING_REGEX.test(parsedId.value)
            ) {
              const numericId = Number(parsedId.value);
              const existingList = await problemManager.listProblems();
              const idOwner = existingList.problems.find((p) => p.metadata.id === numericId);
              if (idOwner) {
                throw new ConflictError(
                  `Workspace ID #${numericId} already belongs to provider "${idOwner.metadata.source.provider}". Use "workspace:${numericId}" to select it or pick an unused ID.`,
                );
              }
              const localRes = await runLocalPickFlow(numericId, options, globalOpts.workspace, {
                problemManager,
                isInteractive: deps.isInteractive ?? isInteractiveTerminal,
              });
              if (options.json) {
                console.log(
                  JSON.stringify(
                    {
                      provider: 'local',
                      created: localRes.created,
                      workspaceId: localRes.metadata.id,
                      problemDir: localRes.problemDir,
                      problem: localRes.metadata,
                    },
                    null,
                    2,
                  ),
                );
                return;
              }
              printLocalPickResult(localRes);
              return;
            }
            throw error;
          }

          const localRes = await problemManager.pickProblem({ id: record.metadata.id });
          if (options.json) {
            console.log(
              JSON.stringify(
                {
                  provider: 'local',
                  created: localRes.created,
                  workspaceId: localRes.metadata.id,
                  problemDir: localRes.problemDir,
                  problem: localRes.metadata,
                },
                null,
                2,
              ),
            );
            return;
          }
          printLocalPickResult(localRes);
          return;
        }

        const numericId = Number(parsedId.value);
        const localRes = await runLocalPickFlow(numericId, options, globalOpts.workspace, {
          problemManager,
          isInteractive: deps.isInteractive ?? isInteractiveTerminal,
        });
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                provider: 'local',
                created: localRes.created,
                workspaceId: localRes.metadata.id,
                problemDir: localRes.problemDir,
                problem: localRes.metadata,
              },
              null,
              2,
            ),
          );
          return;
        }
        printLocalPickResult(localRes);
        return;
      }

      const registry = getRegistry();
      const provider = registry.getProblemProvider(providerId);
      if (!provider.capabilities.remoteSearch) {
        throw new ProviderCapabilityError(provider.id, 'remoteSearch');
      }

      // Fail fast on uninitialized workspaces before performing remote fetches/hydration.
      await problemManager.listProblems();

      let detail: ProblemDetail;
      if (provider instanceof LeetCodeProblemProvider) {
        const normalized = await provider.fetchQuestionBySlug(parsedId.value);
        if (normalized.contentStatus === 'restricted_inferred') {
          await throwRestrictedContentError(provider.id, normalized.summary.slug, () =>
            getAuth().getStatus(),
          );
        }
        detail = adaptNormalizedQuestionToProblemDetail(normalized);
      } else {
        detail = await provider.getProblem(parsedId.value);
      }

      const hydrated = await problemManager.hydrateRemoteProblem({
        provider: provider.id,
        externalId: String(detail.id),
        detail,
        activate: options.activate,
      });

      if (options.json) {
        console.log(
          JSON.stringify(
            {
              provider: provider.id,
              created: hydrated.created,
              workspaceId: hydrated.workspaceId,
              problemDir: hydrated.problemDir,
              updatedFields: hydrated.updatedFields,
              problem: hydrated.metadata,
            },
            null,
            2,
          ),
        );
        return;
      }

      const verb = hydrated.created ? 'Imported new' : 'Updated existing';
      console.log(
        chalk.green(
          `${verb} problem #${hydrated.workspaceId} (${provider.id}:${hydrated.metadata.slug}): ${hydrated.metadata.title}`,
        ),
      );
      console.log(`  Directory: ${hydrated.problemDir}`);
      if (hydrated.metadata.source.url) {
        console.log(`  URL:       ${hydrated.metadata.source.url}`);
      }
      console.log(`  Updated:   ${hydrated.updatedFields.join(', ')}`);
    });

  problemCmd
    .command('daily')
    .description('Display the daily challenge from a remote provider (no workspace changes unless --import)')
    .option('-p, --provider <provider>', 'Provider ID (overrides workspace defaultProvider)')
    .option('--import', 'Import and hydrate the daily challenge into the current workspace')
    .option('--no-activate', 'When used with --import, hydrate without setting active problem')
    .option('--json', 'Output daily challenge details as JSON')
    .action(async (options: ProblemDailyCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const providerId = await resolveSelectedProvider(options.provider, globalOpts.workspace, deps);
      const registry = getRegistry();
      const provider = registry.getProblemProvider(providerId);
      if (!provider.capabilities.remoteSearch) {
        throw new ProviderCapabilityError(provider.id, 'remoteSearch');
      }

      if (typeof provider.getDailyChallenge !== 'function') {
        throw new ProviderCapabilityError(provider.id, 'dailyChallenge');
      }

      const shouldImport = Boolean(options.import);
      let date: string | undefined;
      let summary: ProblemSummary;
      let url: string | undefined;
      let detailToHydrate: ProblemDetail | undefined;

      if (provider instanceof LeetCodeProblemProvider) {
        const challenge = await provider.fetchDailyChallenge();
        date = challenge.date;
        summary = challenge.question.summary;
        url = challenge.question.url;

        if (shouldImport) {
          if (challenge.question.contentStatus === 'restricted_inferred') {
            await throwRestrictedContentError(provider.id, summary.slug, () =>
              getAuth().getStatus(),
            );
          }
          detailToHydrate = adaptNormalizedQuestionToProblemDetail(challenge.question);
        }
      } else {
        const fetched = await provider.getDailyChallenge();
        summary = {
          id: fetched.id,
          frontendId: fetched.frontendId,
          slug: fetched.slug,
          title: fetched.title,
          difficulty: fetched.difficulty,
          tags: fetched.tags,
          isPaidOnly: fetched.isPaidOnly,
        };
        url = fetched.url;
        if (shouldImport) {
          detailToHydrate = fetched;
        }
      }

      if (shouldImport && detailToHydrate) {
        const problemManager = getProblemManager(globalOpts.workspace);
        await problemManager.listProblems();
        const hydrated = await problemManager.hydrateRemoteProblem({
          provider: provider.id,
          externalId: String(detailToHydrate.id),
          detail: detailToHydrate,
          activate: options.activate,
        });

        if (options.json) {
          console.log(
            JSON.stringify(
              {
                provider: provider.id,
                ...(date !== undefined ? { date } : {}),
                ...(url !== undefined ? { url } : {}),
                imported: true,
                created: hydrated.created,
                workspaceId: hydrated.workspaceId,
                problemDir: hydrated.problemDir,
                updatedFields: hydrated.updatedFields,
                problem: hydrated.metadata,
              },
              null,
              2,
            ),
          );
          return;
        }

        const verb = hydrated.created ? 'Imported daily challenge' : 'Updated daily challenge';
        console.log(
          chalk.green(
            `${verb} #${hydrated.workspaceId} (${hydrated.metadata.frontendId}. ${hydrated.metadata.title})`,
          ),
        );
        if (date) {
          console.log(`  Date:       ${date}`);
        }
        console.log(`  Difficulty: ${hydrated.metadata.difficulty}`);
        if (url) {
          console.log(`  URL:        ${url}`);
        }
        console.log(`  Directory:  ${hydrated.problemDir}`);
        return;
      }

      if (options.json) {
        console.log(
          JSON.stringify(
            {
              provider: provider.id,
              ...(date !== undefined ? { date } : {}),
              ...(url !== undefined ? { url } : {}),
              imported: false,
              problem: summary,
            },
            null,
            2,
          ),
        );
        return;
      }

      console.log(
        chalk.bold(`Daily Challenge (${provider.id}${date ? ` — ${date}` : ''})`),
      );
      console.log(`  Frontend ID: ${summary.frontendId}`);
      console.log(`  Title:       ${summary.title}`);
      console.log(`  Slug:        ${summary.slug}`);
      console.log(`  Difficulty:  ${summary.difficulty}`);
      console.log(`  Paid-only:   ${summary.isPaidOnly ? 'yes' : 'no'}`);
      if (url) {
        console.log(`  URL:         ${url}`);
      }
    });
}
