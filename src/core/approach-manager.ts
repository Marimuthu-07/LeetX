import { lstat, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  APPROACH_FILE_NAME,
  CURRENT_SCHEMA_VERSION,
  PROBLEM_FILE_NAME,
  STATE_FILE_NAME,
  SUBMISSION_MANIFEST_FILE_NAME,
} from '../config/defaults.js';
import {
  ApproachMetadataSchema,
  SubmissionManifestSchema,
  type ApproachMetadata,
  type ProblemMetadata,
  type SubmissionManifestEntry,
} from '../config/schema.js';
import {
  renderStarterTemplateWithInfo,
  resolveLanguageDescriptor,
  type LanguageDescriptor,
} from '../languages/catalog.js';
import {
  createFileExclusive,
  ensureDir,
  pathExistsStrict,
  removeIgnoringEnoent,
  resolveRealLockKey,
  verifyContainedDirectory,
  verifyRegularFileTarget,
  withInProcessLock,
} from '../storage/atomic-fs.js';
import type { StorageBackend } from '../storage/storage.interface.js';
import {
  resolveApproachDir,
  resolveApproachLanguageDir,
  resolveProblemSubdirs,
  validateApproachName,
  validateEntryFileName,
} from '../utils/paths.js';
import {
  ApproachNotFoundError,
  ConflictError,
  LeetxError,
  runRollback,
  UnsupportedLanguageError,
  type RollbackStep,
} from './errors.js';
import type { ProblemManager } from './problem-manager.js';

export interface AddApproachInput {
  readonly problemIdentifier: number | string;
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly summary?: string | undefined;
  readonly pattern?: string | undefined;
  readonly timeComplexity?: string | undefined;
  readonly spaceComplexity?: string | undefined;
  readonly language?: string | undefined;
  readonly activate?: boolean | undefined;
}

export interface AddApproachResult {
  readonly createdApproach: boolean;
  readonly addedLanguage: string;
  readonly approachDir: string;
  readonly solutionFilePath: string;
  readonly approach: ApproachMetadata;
  readonly problem: ProblemMetadata;
  readonly starterNote?: string | undefined;
}

export interface RemoveApproachResult {
  readonly removedName: string;
  readonly nextActiveApproach: string | null;
  readonly staleSubmissionLanguages: readonly string[];
}

export interface ResolveSolutionInput {
  readonly problemIdentifier?: number | string | undefined;
  readonly approachName?: string | undefined;
  readonly language?: string | undefined;
  readonly createLanguageIfMissing?: boolean | undefined;
}

export interface ResolvedSolutionFile {
  readonly problemDir: string;
  readonly problem: ProblemMetadata;
  readonly approachDir: string;
  readonly approach: ApproachMetadata;
  readonly language: LanguageDescriptor;
  readonly filePath: string;
  readonly created: boolean;
  readonly starterNote?: string | undefined;
}

export interface CompareLanguageSummary {
  readonly languageId: string;
  readonly entryFile: string;
  readonly status: 'stub' | 'wip' | 'passing' | 'submitted';
  readonly isSubmitted: boolean;
  readonly isStaleSubmission: boolean;
  readonly lastTestedAt?: string | undefined;
  readonly lastRunSummary?: {
    readonly passed: number;
    readonly total: number;
    readonly maxDurationMs: number;
  } | undefined;
}

export interface CompareApproachRow {
  readonly name: string;
  readonly displayName: string;
  readonly isActive: boolean;
  readonly pattern?: string | undefined;
  readonly complexity?: {
    readonly time: string;
    readonly space: string;
    readonly notes?: string | undefined;
  } | undefined;
  readonly isSubmissionCandidate: boolean;
  readonly mistakesCount: number;
  readonly languages: readonly CompareLanguageSummary[];
}

export interface CompareApproachesReport {
  readonly problem: {
    readonly id: number;
    readonly frontendId: string;
    readonly title: string;
    readonly difficulty: string;
    readonly status: string;
    readonly activeApproach: string | null;
  };
  readonly approaches: readonly CompareApproachRow[];
}

function getOptionalWorkspaceRoot(
  storage: StorageBackend,
  problemManager: ProblemManager,
): string | undefined {
  const fromStorage = (storage as { readonly workspaceRoot?: unknown }).workspaceRoot;
  if (typeof fromStorage === 'string' && fromStorage.length > 0) {
    return path.resolve(fromStorage);
  }
  const fromManager = (problemManager as { readonly workspaceRoot?: unknown }).workspaceRoot;
  if (typeof fromManager === 'string' && fromManager.length > 0) {
    return path.resolve(fromManager);
  }
  return undefined;
}

export class ApproachManager {
  private readonly storage: StorageBackend;
  private readonly problemManager: ProblemManager;
  private readonly removeFile: (filePath: string) => Promise<void>;
  private readonly ensureDirFn: (dirPath: string) => Promise<void>;
  private readonly removeEmptyDirFn: (dirPath: string) => Promise<void>;
  private readonly createFileExclusiveFn: (filePath: string, content: string) => Promise<boolean>;
  private readonly lstatFn: (targetPath: string) => Promise<unknown>;

  constructor(
    storage: StorageBackend,
    problemManager: ProblemManager,
    options?: {
      readonly removeFile?: ((filePath: string) => Promise<void>) | undefined;
      readonly ensureDir?: ((dirPath: string) => Promise<void>) | undefined;
      readonly removeEmptyDir?: ((dirPath: string) => Promise<void>) | undefined;
      readonly createFileExclusive?: ((filePath: string, content: string) => Promise<boolean>) | undefined;
      readonly lstat?: ((targetPath: string) => Promise<unknown>) | undefined;
    },
  ) {
    this.storage = storage;
    this.problemManager = problemManager;
    this.removeFile = options?.removeFile ?? ((filePath) => unlink(filePath));
    this.ensureDirFn = options?.ensureDir ?? ensureDir;
    this.removeEmptyDirFn = options?.removeEmptyDir ?? ((dirPath) => rmdir(dirPath));
    this.createFileExclusiveFn = options?.createFileExclusive ?? createFileExclusive;
    this.lstatFn = options?.lstat ?? ((targetPath) => lstat(targetPath));
  }

  async addApproach(input: AddApproachInput): Promise<AddApproachResult> {
    const config = await this.storage.readConfig();
    const { problemDir } = await this.problemManager.resolveProblem(
      input.problemIdentifier,
    );

    const normalizedName = validateApproachName(input.name);
    const rawLang = input.language ?? config.defaultLanguage;
    const descriptor = resolveLanguageDescriptor(rawLang);
    if (!descriptor) {
      throw new UnsupportedLanguageError(rawLang);
    }

    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const lockKey = `approach:${await resolveRealLockKey(subdirs.approachesDir)}`;

    return withInProcessLock(lockKey, async () => {
      const state = await this.storage.readState();
      const latestProblem = await this.storage.readProblem(problemDir);
      const approachDir = resolveApproachDir(subdirs.approachesDir, normalizedName);
      const langDir = resolveApproachLanguageDir(
        subdirs.approachesDir,
        normalizedName,
        descriptor.id,
      );
      const solutionFilePath = path.join(langDir, descriptor.defaultEntryFile);
      const approachJsonPath = path.join(approachDir, APPROACH_FILE_NAME);

      const approachExists = await pathExistsStrict(approachJsonPath, this.lstatFn);
      const now = new Date().toISOString();

      if (approachExists) {
        const existing = await this.storage.readApproach(approachDir);
        if (existing.languages[descriptor.id]) {
          throw new ConflictError(
            `Solution for approach "${normalizedName}" in "${descriptor.id}" already exists at "${solutionFilePath}". Existing solutions are never overwritten.`,
          );
        }

        const langDirExisted = await pathExistsStrict(langDir, this.lstatFn);
        const solutionFileExisted = await pathExistsStrict(solutionFilePath, this.lstatFn);
        const starter = renderStarterTemplateWithInfo(descriptor, {
          problemId: latestProblem.id,
          problemTitle: latestProblem.title,
          approachName: normalizedName,
          starterSnippet: latestProblem.starterSnippets[descriptor.id],
          signature: latestProblem.signature,
        });

        let createdLangDir = false;
        let createdSolutionFile = false;
        let wroteApproach = false;
        let wroteProblem = false;
        let wroteState = false;
        let updatedApproach!: ApproachMetadata;
        let updatedProblem!: ProblemMetadata;

        try {
          if (!langDirExisted) {
            createdLangDir = true;
          }
          await this.ensureDirFn(langDir);

          if (!solutionFileExisted) {
            createdSolutionFile = true;
          }
          const wrote = await this.createFileExclusiveFn(solutionFilePath, starter.code);
          if (!wrote) {
            createdSolutionFile = false;
            throw new ConflictError(
              `Refusing to overwrite existing solution file "${solutionFilePath}".`,
            );
          }

          updatedApproach = ApproachMetadataSchema.parse({
            ...existing,
            languages: {
              ...existing.languages,
              [descriptor.id]: {
                entryFile: descriptor.defaultEntryFile,
                status: 'stub',
                leetcodeAccepted: false,
              },
            },
            updatedAt: now,
          });

          wroteApproach = true;
          await this.storage.writeApproach(approachDir, updatedApproach);

          wroteProblem = true;
          updatedProblem = await this.syncProblemAfterApproachChange(
            problemDir,
            latestProblem,
            normalizedName,
            Boolean(input.activate),
            now,
          );

          if (state.activeProblemId === latestProblem.id) {
            wroteState = true;
            await this.storage.writeState({
              ...state,
              activeApproach: updatedProblem.activeApproach,
              activeLanguage: descriptor.id,
              updatedAt: now,
            });
          }
        } catch (error) {
          const steps: RollbackStep[] = [];
          if (wroteState) {
            steps.push({
              step: 'restore workspace state',
              resource: STATE_FILE_NAME,
              run: () => this.storage.writeState(state),
            });
          }
          if (wroteProblem) {
            steps.push({
              step: 'restore problem metadata',
              resource: path.join(problemDir, PROBLEM_FILE_NAME),
              run: () => this.storage.writeProblem(problemDir, latestProblem),
            });
          }
          if (wroteApproach) {
            steps.push({
              step: 'restore approach metadata',
              resource: approachJsonPath,
              run: () => this.storage.writeApproach(approachDir, existing),
            });
          }
          if (createdSolutionFile) {
            steps.push({
              step: 'remove created solution file',
              resource: solutionFilePath,
              run: () => removeIgnoringEnoent(this.removeFile, solutionFilePath),
            });
          }
          if (createdLangDir) {
            steps.push({
              step: 'remove created approach language directory',
              resource: langDir,
              run: () => removeIgnoringEnoent(this.removeEmptyDirFn, langDir),
            });
          }
          if (steps.length > 0) {
            await runRollback('Approach addition', error, steps);
          }
          throw error;
        }

        return {
          createdApproach: false,
          addedLanguage: descriptor.id,
          approachDir,
          solutionFilePath,
          approach: updatedApproach,
          problem: updatedProblem,
          starterNote: starter.fallbackNote,
        };
      }

      const approachDirExisted = await pathExistsStrict(approachDir, this.lstatFn);
      const langDirExisted = await pathExistsStrict(langDir, this.lstatFn);
      const solutionFileExisted = await pathExistsStrict(solutionFilePath, this.lstatFn);
      const starter = renderStarterTemplateWithInfo(descriptor, {
        problemId: latestProblem.id,
        problemTitle: latestProblem.title,
        approachName: normalizedName,
        starterSnippet: latestProblem.starterSnippets[descriptor.id],
        signature: latestProblem.signature,
      });

      let createdApproachDir = false;
      let createdLangDir = false;
      let createdSolutionFile = false;
      let wroteApproach = false;
      let wroteProblem = false;
      let wroteState = false;
      let approach!: ApproachMetadata;
      let updatedProblem!: ProblemMetadata;

      try {
        if (!approachDirExisted) {
          createdApproachDir = true;
        }
        if (!langDirExisted) {
          createdLangDir = true;
        }
        await this.ensureDirFn(langDir);

        if (!solutionFileExisted) {
          createdSolutionFile = true;
        }
        const wrote = await this.createFileExclusiveFn(solutionFilePath, starter.code);
        if (!wrote) {
          createdSolutionFile = false;
          throw new ConflictError(
            `Refusing to overwrite existing solution file "${solutionFilePath}".`,
          );
        }

        const complexity =
          input.timeComplexity || input.spaceComplexity
            ? {
                time: input.timeComplexity?.trim() || 'O(?)',
                space: input.spaceComplexity?.trim() || 'O(?)',
              }
            : undefined;

        approach = ApproachMetadataSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          name: normalizedName,
          displayName: input.displayName?.trim() || input.name.trim(),
          summary: input.summary?.trim() ?? '',
          pattern: input.pattern?.trim() || undefined,
          complexity,
          languages: {
            [descriptor.id]: {
              entryFile: descriptor.defaultEntryFile,
              status: 'stub',
              leetcodeAccepted: false,
            },
          },
          mistakes: [],
          isSubmissionCandidate: false,
          createdAt: now,
          updatedAt: now,
        });

        wroteApproach = true;
        await this.storage.writeApproach(approachDir, approach);

        const shouldActivate = input.activate ?? latestProblem.activeApproach === null;
        wroteProblem = true;
        updatedProblem = await this.syncProblemAfterApproachChange(
          problemDir,
          latestProblem,
          normalizedName,
          shouldActivate,
          now,
        );

        if (state.activeProblemId === latestProblem.id) {
          wroteState = true;
          await this.storage.writeState({
            ...state,
            activeApproach: updatedProblem.activeApproach,
            activeLanguage: descriptor.id,
            updatedAt: now,
          });
        }
      } catch (error) {
        const steps: RollbackStep[] = [];
        if (wroteState) {
          steps.push({
            step: 'restore workspace state',
            resource: STATE_FILE_NAME,
            run: () => this.storage.writeState(state),
          });
        }
        if (wroteProblem) {
          steps.push({
            step: 'restore problem metadata',
            resource: path.join(problemDir, PROBLEM_FILE_NAME),
            run: () => this.storage.writeProblem(problemDir, latestProblem),
          });
        }
        if (wroteApproach) {
          steps.push({
            step: 'remove created approach metadata',
            resource: approachJsonPath,
            run: () => removeIgnoringEnoent(this.removeFile, approachJsonPath),
          });
        }
        if (createdSolutionFile) {
          steps.push({
            step: 'remove created solution file',
            resource: solutionFilePath,
            run: () => removeIgnoringEnoent(this.removeFile, solutionFilePath),
          });
        }
        if (createdLangDir) {
          steps.push({
            step: 'remove created approach language directory',
            resource: langDir,
            run: () => removeIgnoringEnoent(this.removeEmptyDirFn, langDir),
          });
        }
        if (createdApproachDir) {
          steps.push({
            step: 'remove created approach directory',
            resource: approachDir,
            run: () => removeIgnoringEnoent(this.removeEmptyDirFn, approachDir),
          });
        }
        if (steps.length > 0) {
          await runRollback('Approach addition', error, steps);
        }
        throw error;
      }

      return {
        createdApproach: true,
        addedLanguage: descriptor.id,
        approachDir,
        solutionFilePath,
        approach,
        problem: updatedProblem,
        starterNote: starter.fallbackNote,
      };
    });
  }

  async listApproaches(problemIdentifier: number | string): Promise<{
    readonly problemDir: string;
    readonly problem: ProblemMetadata;
    readonly approaches: readonly {
      readonly approachDir: string;
      readonly metadata: ApproachMetadata;
    }[];
  }> {
    const config = await this.storage.readConfig();
    const { problemDir, metadata: problem } = await this.problemManager.resolveProblem(
      problemIdentifier,
    );
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const approaches = await this.storage.listApproaches(subdirs.approachesDir);

    return {
      problemDir,
      problem,
      approaches,
    };
  }

  async removeApproach(
    problemIdentifier: number | string,
    approachName: string,
  ): Promise<RemoveApproachResult> {
    const config = await this.storage.readConfig();
    const { problemDir } = await this.problemManager.resolveProblem(
      problemIdentifier,
    );
    const validatedName = validateApproachName(approachName);
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const lockKey = `approach:${await resolveRealLockKey(subdirs.approachesDir)}`;

    return withInProcessLock(lockKey, async () => {
      const state = await this.storage.readState();
      const problem = await this.storage.readProblem(problemDir);
      const approachDir = resolveApproachDir(subdirs.approachesDir, validatedName);

      let targetStat;
      try {
        targetStat = await lstat(approachDir);
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        if (err.code === 'ENOENT') {
          throw new ApproachNotFoundError(problem.id, validatedName);
        }
        throw error;
      }

      if (targetStat.isSymbolicLink()) {
        throw new LeetxError(
          'UNSAFE_PATH',
          `Refusing to remove symlinked approach directory "${approachDir}".`,
        );
      }

      if (!(await pathExistsStrict(path.join(approachDir, APPROACH_FILE_NAME), this.lstatFn))) {
        throw new ApproachNotFoundError(problem.id, validatedName);
      }

      const existingApproaches = await this.storage.listApproaches(subdirs.approachesDir);
      const remaining = existingApproaches.filter((a) => a.metadata.name !== validatedName);
      const now = new Date().toISOString();
      const nextActive =
        problem.activeApproach === validatedName
          ? (remaining[0]?.metadata.name ?? null)
          : problem.activeApproach;

      const updatedProblem: ProblemMetadata = {
        ...problem,
        activeApproach: nextActive,
        updatedAt: now,
      };

      const shouldUpdateState =
        state.activeProblemId === problem.id && state.activeApproach === validatedName;

      const previousManifest = await this.storage.readSubmissionManifest(subdirs.submissionsDir);
      const staleSubmissionLanguages: string[] = [];
      const updatedEntries: Record<string, SubmissionManifestEntry> = {};

      for (const [langId, entry] of Object.entries(previousManifest.entries)) {
        if (entry.approachName === validatedName && !entry.stale) {
          staleSubmissionLanguages.push(langId);
          updatedEntries[langId] = {
            ...entry,
            stale: true,
            staleReason: `Source approach "${validatedName}" was removed.`,
          };
        } else {
          updatedEntries[langId] = entry;
        }
      }

      const shouldUpdateManifest = staleSubmissionLanguages.length > 0;
      const updatedManifest = SubmissionManifestSchema.parse({
        ...previousManifest,
        entries: updatedEntries,
        updatedAt: now,
      });

      // Stage approach directory first so any metadata failure can restore both metadata and files.
      const stagedDir = await this.storage.stageApproachDir(subdirs.approachesDir, validatedName);

      let wroteProblem = false;
      let wroteState = false;
      let wroteManifest = false;

      try {
        wroteProblem = true;
        await this.storage.writeProblem(problemDir, updatedProblem);

        if (shouldUpdateState) {
          wroteState = true;
          await this.storage.writeState({
            ...state,
            activeApproach: nextActive,
            updatedAt: now,
          });
        }

        if (shouldUpdateManifest) {
          wroteManifest = true;
          await this.storage.writeSubmissionManifest(subdirs.submissionsDir, updatedManifest);
        }
      } catch (error) {
        const steps: RollbackStep[] = [];
        if (wroteManifest) {
          steps.push({
            step: 'restore submission manifest',
            resource: path.join(subdirs.submissionsDir, SUBMISSION_MANIFEST_FILE_NAME),
            run: () => this.storage.writeSubmissionManifest(subdirs.submissionsDir, previousManifest),
          });
        }
        if (wroteState) {
          steps.push({
            step: 'restore workspace state',
            resource: STATE_FILE_NAME,
            run: () => this.storage.writeState(state),
          });
        }
        if (wroteProblem) {
          steps.push({
            step: 'restore problem metadata',
            resource: path.join(problemDir, PROBLEM_FILE_NAME),
            run: () => this.storage.writeProblem(problemDir, problem),
          });
        }
        steps.push({
          step: 'restore staged approach directory',
          resource: stagedDir,
          run: () =>
            this.storage.restoreStagedApproachDir(subdirs.approachesDir, validatedName, stagedDir),
        });
        await runRollback('Approach removal', error, steps);
      }

      try {
        await this.storage.removeStagedApproachDir(subdirs.approachesDir, stagedDir);
      } catch (cleanupError) {
        const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new LeetxError(
          'STAGED_CLEANUP_FAILED',
          `Removed approach "${validatedName}" metadata, but failed to delete staged directory "${stagedDir}": ${detail}. Recover or remove "${stagedDir}" manually.`,
          1,
          cleanupError,
        );
      }

      return {
        removedName: validatedName,
        nextActiveApproach: nextActive,
        staleSubmissionLanguages,
      };
    });
  }

  /**
   * Explicitly updates workspace active problem, approach, and language in state.json.
   */
  async activateContext(problemId: number, approachName: string, languageId: string): Promise<void> {
    const state = await this.storage.readState();
    await this.storage.writeState({
      ...state,
      activeProblemId: problemId,
      activeApproach: approachName,
      activeLanguage: languageId,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * Purely resolves the isolated solution file path for a problem/approach/language.
   * Does not mutate state.json so read-only queries (e.g. `edit --print-path`) and `promote`
   * do not silently alter the active workspace context; callers intending to switch context
   * must call `activateContext()` explicitly.
   */
  async resolveSolutionFile(input: ResolveSolutionInput): Promise<ResolvedSolutionFile> {
    const config = await this.storage.readConfig();
    const state = await this.storage.readState();

    const targetProblemId = input.problemIdentifier ?? state.activeProblemId;
    if (targetProblemId === null || targetProblemId === undefined) {
      throw new ConflictError(
        'No problem specified and no active problem selected. Pass a problem ID or run "leetx pick <id>".',
      );
    }

    const { problemDir, metadata: problem } = await this.problemManager.resolveProblem(
      targetProblemId,
    );
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);

    const rawApproach =
      input.approachName ??
      problem.activeApproach ??
      (state.activeProblemId === problem.id ? state.activeApproach : null);

    if (!rawApproach) {
      throw new ConflictError(
        `No approach specified and problem #${problem.id} has no active approach. Run "leetx approach ${problem.id} add --name <name>".`,
      );
    }

    const approachName = validateApproachName(rawApproach);
    const approachDir = resolveApproachDir(subdirs.approachesDir, approachName);
    const approachJsonPath = path.join(approachDir, APPROACH_FILE_NAME);

    const rawLang = input.language ?? state.activeLanguage ?? config.defaultLanguage;
    const descriptor = resolveLanguageDescriptor(rawLang);
    if (!descriptor) {
      throw new UnsupportedLanguageError(rawLang);
    }

    const langDir = resolveApproachLanguageDir(subdirs.approachesDir, approachName, descriptor.id);
    const workspaceRoot = getOptionalWorkspaceRoot(this.storage, this.problemManager);
    const verifyDir = async (dirPath: string, allowMissing: boolean): Promise<void> => {
      await verifyContainedDirectory(dirPath, workspaceRoot ?? problemDir, {
        allowMissing,
        allowBaseSymlink: workspaceRoot !== undefined,
      });
    };

    if (!input.createLanguageIfMissing) {
      await verifyDir(subdirs.approachesDir, true);
      await verifyDir(approachDir, true);
      if (!(await pathExistsStrict(approachJsonPath, this.lstatFn))) {
        throw new ApproachNotFoundError(problem.id, approachName);
      }

      const approach = await this.storage.readApproach(approachDir);
      const existingLangState = approach.languages[descriptor.id];
      const entryFile = validateEntryFileName(
        existingLangState?.entryFile ?? descriptor.defaultEntryFile,
      );
      const filePath = path.join(langDir, entryFile);
      await verifyDir(langDir, true);
      const targetCheck = await verifyRegularFileTarget(filePath, langDir, {
        lstatFn: this.lstatFn,
      });

      if (!existingLangState || !targetCheck.exists) {
        throw new ConflictError(
          `Language "${descriptor.id}" has not been added to approach "${approachName}" for problem #${problem.id}. Run "leetx approach ${problem.id} add --name ${approachName} --lang ${descriptor.id}".`,
        );
      }

      return {
        problemDir,
        problem,
        approachDir,
        approach,
        language: descriptor,
        filePath,
        created: false,
        starterNote: undefined,
      };
    }

    const lockKey = `approach:${await resolveRealLockKey(subdirs.approachesDir)}`;
    return withInProcessLock(lockKey, async () => {
      await verifyDir(subdirs.approachesDir, true);
      await verifyDir(approachDir, true);
      if (!(await pathExistsStrict(approachJsonPath, this.lstatFn))) {
        throw new ApproachNotFoundError(problem.id, approachName);
      }

      const originalApproach = await this.storage.readApproach(approachDir);
      const lockedLangState = originalApproach.languages[descriptor.id];
      const lockedEntryFile = validateEntryFileName(
        lockedLangState?.entryFile ?? descriptor.defaultEntryFile,
      );
      const lockedFilePath = path.join(langDir, lockedEntryFile);

      await verifyDir(langDir, true);
      const existingTarget = await verifyRegularFileTarget(lockedFilePath, langDir, {
        lstatFn: this.lstatFn,
      });
      const fileExistsAlready = existingTarget.exists;
      if (lockedLangState && fileExistsAlready) {
        return {
          problemDir,
          problem,
          approachDir,
          approach: originalApproach,
          language: descriptor,
          filePath: lockedFilePath,
          created: false,
          starterNote: undefined,
        };
      }

      const langDirExisted = await pathExistsStrict(langDir, this.lstatFn);
      const now = new Date().toISOString();
      let createdLangDir = false;
      let createdSolutionFile = false;
      let wroteApproach = false;
      let finalApproach = originalApproach;
      let created = false;
      let starterNote: string | undefined;

      try {
        await verifyDir(langDir, true);
        if (!langDirExisted) {
          createdLangDir = true;
        }
        await this.ensureDirFn(langDir);
        await verifyDir(langDir, false);
        await verifyRegularFileTarget(lockedFilePath, langDir, { lstatFn: this.lstatFn });

        const starter = renderStarterTemplateWithInfo(descriptor, {
          problemId: problem.id,
          problemTitle: problem.title,
          approachName,
          starterSnippet: problem.starterSnippets[descriptor.id],
          signature: problem.signature,
        });
        starterNote = starter.fallbackNote;

        if (!fileExistsAlready) {
          createdSolutionFile = true;
        }
        created = await this.createFileExclusiveFn(lockedFilePath, starter.code);
        if (!created) {
          createdSolutionFile = false;
        }

        if (!lockedLangState) {
          const updatedApproach = ApproachMetadataSchema.parse({
            ...originalApproach,
            languages: {
              ...originalApproach.languages,
              [descriptor.id]: {
                entryFile: lockedEntryFile,
                status: 'stub',
                leetcodeAccepted: false,
              },
            },
            updatedAt: now,
          });
          wroteApproach = true;
          await this.storage.writeApproach(approachDir, updatedApproach);
          finalApproach = updatedApproach;
        }
      } catch (error) {
        const steps: RollbackStep[] = [];
        if (wroteApproach) {
          steps.push({
            step: 'restore approach metadata',
            resource: approachJsonPath,
            run: async () => {
              await verifyDir(approachDir, false);
              await verifyRegularFileTarget(approachJsonPath, approachDir, {
                lstatFn: this.lstatFn,
              });
              await this.storage.writeApproach(approachDir, originalApproach);
            },
          });
        }
        if (createdSolutionFile) {
          steps.push({
            step: 'remove created solution file',
            resource: lockedFilePath,
            run: async () => {
              await verifyDir(langDir, true);
              const check = await verifyRegularFileTarget(lockedFilePath, langDir, {
                lstatFn: this.lstatFn,
              });
              if (check.exists) {
                await removeIgnoringEnoent(this.removeFile, lockedFilePath);
              }
            },
          });
        }
        if (createdLangDir) {
          steps.push({
            step: 'remove created approach language directory',
            resource: langDir,
            run: async () => {
              await verifyDir(langDir, true);
              await removeIgnoringEnoent(this.removeEmptyDirFn, langDir);
            },
          });
        }
        if (steps.length > 0) {
          await runRollback('Solution file resolution', error, steps);
        }
        throw error;
      }

      return {
        problemDir,
        problem,
        approachDir,
        approach: finalApproach,
        language: descriptor,
        filePath: lockedFilePath,
        created,
        starterNote,
      };
    });
  }

  /**
   * Produces a read-only side-by-side comparison of approaches for a problem.
   */
  async compareApproaches(
    problemIdentifier?: number | string,
    filterNames?: readonly string[],
  ): Promise<CompareApproachesReport> {
    const config = await this.storage.readConfig();
    const { problemDir, metadata: problem } = await this.problemManager.resolveProblemOrActive(
      problemIdentifier,
    );
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const allApproaches = await this.storage.listApproaches(subdirs.approachesDir);
    const manifest = await this.storage.readSubmissionManifest(subdirs.submissionsDir);

    const normalizedFilter = filterNames?.map((name) => validateApproachName(name));
    const selected = normalizedFilter
      ? allApproaches.filter((a) => normalizedFilter.includes(a.metadata.name))
      : allApproaches;

    const rows: CompareApproachRow[] = selected.map(({ metadata }) => {
      const languages: CompareLanguageSummary[] = Object.entries(metadata.languages)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([languageId, langState]) => {
          const manifestEntry = manifest.entries[languageId];
          const ownsSubmission =
            manifestEntry !== undefined && manifestEntry.approachName === metadata.name;
          return {
            languageId,
            entryFile: langState.entryFile,
            status: langState.status,
            isSubmitted: ownsSubmission && !manifestEntry.stale,
            isStaleSubmission: ownsSubmission && Boolean(manifestEntry.stale),
            lastTestedAt: langState.lastTestedAt,
            lastRunSummary: langState.lastRunSummary,
          };
        });

      return {
        name: metadata.name,
        displayName: metadata.displayName,
        isActive: problem.activeApproach === metadata.name,
        pattern: metadata.pattern,
        complexity: metadata.complexity,
        isSubmissionCandidate: metadata.isSubmissionCandidate,
        mistakesCount: metadata.mistakes.length,
        languages,
      };
    });

    return {
      problem: {
        id: problem.id,
        frontendId: problem.frontendId,
        title: problem.title,
        difficulty: problem.difficulty,
        status: problem.status,
        activeApproach: problem.activeApproach,
      },
      approaches: rows,
    };
  }

  private async syncProblemAfterApproachChange(
    problemDir: string,
    problem: ProblemMetadata,
    approachName: string,
    activate: boolean,
    now: string,
  ): Promise<ProblemMetadata> {
    const nextStatus = problem.status === 'unstarted' ? 'in_progress' : problem.status;
    const nextActive = activate || problem.activeApproach === null ? approachName : problem.activeApproach;

    const updated: ProblemMetadata = {
      ...problem,
      status: nextStatus,
      activeApproach: nextActive,
      updatedAt: now,
    };
    await this.storage.writeProblem(problemDir, updated);
    return updated;
  }
}
