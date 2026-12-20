import { lstat, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  APPROACH_FILE_NAME,
  CURRENT_SCHEMA_VERSION,
  SUBMISSION_MANIFEST_FILE_NAME,
} from '../config/defaults.js';
import {
  ApproachMetadataSchema,
  SubmissionManifestSchema,
  type ApproachMetadata,
  type SubmissionManifestEntry,
} from '../config/schema.js';
import {
  atomicWriteText,
  createFileExclusive,
  ensureDir,
  pathExistsStrict,
  readRegularFileSafely,
  removeIgnoringEnoent,
  resolveRealLockKey,
  verifyContainedDirectory,
  verifyRegularFileTarget,
  withInProcessLock,
} from '../storage/atomic-fs.js';
import type { StorageBackend } from '../storage/storage.interface.js';
import {
  resolveApproachDir,
  resolveProblemSubdirs,
  resolveSubmissionLanguageDir,
} from '../utils/paths.js';
import type { ApproachManager } from './approach-manager.js';
import { ConflictError, runRollback, type RollbackStep } from './errors.js';
import type { ProblemManager } from './problem-manager.js';

export interface PromoteSubmissionInput {
  readonly problemIdentifier: number | string;
  readonly approachName?: string | undefined;
  readonly language?: string | undefined;
  readonly overwrite?: boolean | undefined;
}

export interface PromoteSubmissionResult {
  readonly problemId: number;
  readonly approachName: string;
  readonly languageId: string;
  readonly sourceFilePath: string;
  readonly submissionFilePath: string;
  readonly overwritten: boolean;
  readonly displacedApproach?: string | undefined;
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

function revertSubmittedLanguageStatus(
  entry: ApproachMetadata['languages'][string],
): 'stub' | 'wip' | 'passing' {
  if (entry.lastRunSummary && entry.lastRunSummary.total > 0) {
    return entry.lastRunSummary.passed === entry.lastRunSummary.total ? 'passing' : 'wip';
  }
  return entry.lastTestedAt ? 'wip' : 'stub';
}

export class SubmissionManager {
  private readonly storage: StorageBackend;
  private readonly problemManager: ProblemManager;
  private readonly approachManager: ApproachManager;
  private readonly removeFileFn: (filePath: string) => Promise<void>;
  private readonly writeTextFileFn: (filePath: string, content: string) => Promise<void>;
  private readonly createFileExclusiveFn: (filePath: string, content: string) => Promise<boolean>;
  private readonly ensureDirFn: (dirPath: string) => Promise<void>;
  private readonly removeEmptyDirFn: (dirPath: string) => Promise<void>;
  private readonly lstatFn: (targetPath: string) => Promise<unknown>;

  constructor(
    storage: StorageBackend,
    problemManager: ProblemManager,
    approachManager: ApproachManager,
    options?: {
      readonly removeFile?: ((filePath: string) => Promise<void>) | undefined;
      readonly writeTextFile?: ((filePath: string, content: string) => Promise<void>) | undefined;
      readonly createFileExclusive?: ((filePath: string, content: string) => Promise<boolean>) | undefined;
      readonly ensureDir?: ((dirPath: string) => Promise<void>) | undefined;
      readonly removeEmptyDir?: ((dirPath: string) => Promise<void>) | undefined;
      readonly lstat?: ((targetPath: string) => Promise<unknown>) | undefined;
    },
  ) {
    this.storage = storage;
    this.problemManager = problemManager;
    this.approachManager = approachManager;
    this.removeFileFn = options?.removeFile ?? ((filePath) => unlink(filePath));
    this.writeTextFileFn = options?.writeTextFile ?? atomicWriteText;
    this.createFileExclusiveFn = options?.createFileExclusive ?? createFileExclusive;
    this.ensureDirFn = options?.ensureDir ?? ensureDir;
    this.removeEmptyDirFn = options?.removeEmptyDir ?? ((dirPath) => rmdir(dirPath));
    this.lstatFn = options?.lstat ?? ((targetPath) => lstat(targetPath));
  }

  /**
   * Promotes an approach solution into submissions/.
   * Shares the per-approaches-root single-process lock (`approach:<realApproachesDir>`) with
   * ApproachManager so promotion cannot race with approach addition or removal in one Node.js process.
   */
  async promoteApproach(input: PromoteSubmissionInput): Promise<PromoteSubmissionResult> {
    const allowOverwrite = input.overwrite === true;
    const config = await this.storage.readConfig();
    const { problemDir } = await this.problemManager.resolveProblem(input.problemIdentifier);
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const lockKey = `approach:${await resolveRealLockKey(subdirs.approachesDir)}`;

    return withInProcessLock(lockKey, async () => {
      const workspaceRoot = getOptionalWorkspaceRoot(this.storage, this.problemManager);
      const verifyDir = async (dirPath: string, allowMissing: boolean): Promise<void> => {
        await verifyContainedDirectory(dirPath, workspaceRoot ?? problemDir, {
          allowMissing,
          allowBaseSymlink: workspaceRoot !== undefined,
        });
      };

      const resolved = await this.approachManager.resolveSolutionFile({
        problemIdentifier: input.problemIdentifier,
        approachName: input.approachName,
        language: input.language,
        createLanguageIfMissing: false,
      });

      const submissionLangDir = resolveSubmissionLanguageDir(
        subdirs.submissionsDir,
        resolved.language.id,
      );
      const langState = resolved.approach.languages[resolved.language.id];
      const entryFile = langState?.entryFile ?? resolved.language.defaultEntryFile;
      const submissionFilePath = path.join(submissionLangDir, entryFile);

      await verifyDir(subdirs.submissionsDir, true);
      await verifyDir(submissionLangDir, true);

      const manifestPath = path.join(subdirs.submissionsDir, SUBMISSION_MANIFEST_FILE_NAME);
      const manifestCheck = await verifyRegularFileTarget(manifestPath, subdirs.submissionsDir, {
        lstatFn: this.lstatFn,
      });
      const manifestExisted = manifestCheck.exists;
      const previousManifest = await this.storage.readSubmissionManifest(subdirs.submissionsDir);
      const previousApproach = resolved.approach;

      const submissionTargetCheck = await verifyRegularFileTarget(
        submissionFilePath,
        submissionLangDir,
        { lstatFn: this.lstatFn },
      );
      const alreadyExists = submissionTargetCheck.exists;
      if (alreadyExists && !allowOverwrite) {
        throw new ConflictError(
          `Submission file already exists at "${submissionFilePath}". Pass --force (with confirmation) to overwrite it.`,
        );
      }

      const previousSubmissionContent =
        alreadyExists && allowOverwrite
          ? await readRegularFileSafely(submissionFilePath, { expectedDir: submissionLangDir })
          : null;

      await verifyDir(path.dirname(resolved.filePath), false);
      const sourceContent = await readRegularFileSafely(resolved.filePath, {
        expectedDir: path.dirname(resolved.filePath),
      });
      const now = new Date().toISOString();
      const relativeSource = path.relative(resolved.problemDir, resolved.filePath);

      const updatedManifest = SubmissionManifestSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        entries: {
          ...previousManifest.entries,
          [resolved.language.id]: {
            languageId: resolved.language.id,
            approachName: resolved.approach.name,
            sourceFile: relativeSource,
            entryFile,
            promotedAt: now,
          },
        },
        updatedAt: now,
      });

      const updatedLanguages = {
        ...previousApproach.languages,
        [resolved.language.id]: {
          ...(langState ?? { entryFile, leetcodeAccepted: false }),
          entryFile,
          status: 'submitted' as const,
        },
      };

      const updatedApproach = ApproachMetadataSchema.parse({
        ...previousApproach,
        languages: updatedLanguages,
        isSubmissionCandidate: true,
        updatedAt: now,
      });

      const previousOwnerName = previousManifest.entries[resolved.language.id]?.approachName;
      let previousOwnerRecord:
        | {
            readonly dir: string;
            readonly previous: ApproachMetadata;
            readonly updated: ApproachMetadata;
          }
        | undefined;

      if (previousOwnerName && previousOwnerName !== resolved.approach.name) {
        const previousOwnerDir = resolveApproachDir(subdirs.approachesDir, previousOwnerName);
        await verifyDir(previousOwnerDir, true);
        if (await pathExistsStrict(path.join(previousOwnerDir, APPROACH_FILE_NAME), this.lstatFn)) {
          const previousOwner = await this.storage.readApproach(previousOwnerDir);
          const stillOwnsAnotherLang = Object.values(updatedManifest.entries).some(
            (entry) => entry.approachName === previousOwnerName && !entry.stale,
          );
          const prevLangEntry = previousOwner.languages[resolved.language.id];
          const nextPrevLanguages = prevLangEntry
            ? {
                ...previousOwner.languages,
                [resolved.language.id]: {
                  ...prevLangEntry,
                  status:
                    prevLangEntry.status === 'submitted'
                      ? revertSubmittedLanguageStatus(prevLangEntry)
                      : prevLangEntry.status,
                },
              }
            : previousOwner.languages;

          const updatedPreviousOwner = ApproachMetadataSchema.parse({
            ...previousOwner,
            languages: nextPrevLanguages,
            isSubmissionCandidate: stillOwnsAnotherLang,
            updatedAt: now,
          });
          previousOwnerRecord = {
            dir: previousOwnerDir,
            previous: previousOwner,
            updated: updatedPreviousOwner,
          };
        }
      }

      const submissionsDirExisted = await pathExistsStrict(subdirs.submissionsDir, this.lstatFn);
      const submissionLangDirExisted = await pathExistsStrict(submissionLangDir, this.lstatFn);

      let createdSubmissionsDir = false;
      let createdSubmissionLangDir = false;
      let submissionFileMutated = false;
      let wroteManifest = false;
      let wroteApproach = false;
      let wrotePreviousOwner = false;
      let displacedApproach: string | undefined;

      try {
        if (!submissionsDirExisted) {
          createdSubmissionsDir = true;
        }
        if (!submissionLangDirExisted) {
          createdSubmissionLangDir = true;
        }
        await verifyDir(subdirs.submissionsDir, true);
        await verifyDir(submissionLangDir, true);
        await this.ensureDirFn(submissionLangDir);
        await verifyDir(submissionLangDir, false);
        await verifyRegularFileTarget(submissionFilePath, submissionLangDir, {
          lstatFn: this.lstatFn,
        });

        if (allowOverwrite) {
          // Production atomicWriteText writes via temp sibling + rename; mark mutated before calling
          // writeTextFileFn so rollback restores previousSubmissionContent if a writer mutates before failing.
          submissionFileMutated = true;
          await this.writeTextFileFn(submissionFilePath, sourceContent);
        } else {
          submissionFileMutated = true;
          const created = await this.createFileExclusiveFn(submissionFilePath, sourceContent);
          if (!created) {
            submissionFileMutated = false;
            throw new ConflictError(
              `Refusing to overwrite existing submission file "${submissionFilePath}".`,
            );
          }
        }

        await verifyDir(subdirs.submissionsDir, false);
        await verifyRegularFileTarget(manifestPath, subdirs.submissionsDir, {
          lstatFn: this.lstatFn,
        });
        wroteManifest = true;
        await this.storage.writeSubmissionManifest(subdirs.submissionsDir, updatedManifest);

        await verifyDir(resolved.approachDir, false);
        await verifyRegularFileTarget(
          path.join(resolved.approachDir, APPROACH_FILE_NAME),
          resolved.approachDir,
          { lstatFn: this.lstatFn },
        );
        wroteApproach = true;
        await this.storage.writeApproach(resolved.approachDir, updatedApproach);

        if (previousOwnerRecord) {
          await verifyDir(previousOwnerRecord.dir, false);
          await verifyRegularFileTarget(
            path.join(previousOwnerRecord.dir, APPROACH_FILE_NAME),
            previousOwnerRecord.dir,
            { lstatFn: this.lstatFn },
          );
          wrotePreviousOwner = true;
          await this.storage.writeApproach(previousOwnerRecord.dir, previousOwnerRecord.updated);
          displacedApproach = previousOwnerName;
        }
      } catch (error) {
        const steps: RollbackStep[] = [];
        if (wrotePreviousOwner && previousOwnerRecord) {
          const ownerDir = previousOwnerRecord.dir;
          const ownerPrev = previousOwnerRecord.previous;
          const ownerMetaPath = path.join(ownerDir, APPROACH_FILE_NAME);
          steps.push({
            step: 'restore displaced approach metadata',
            resource: ownerMetaPath,
            run: async () => {
              await verifyDir(ownerDir, false);
              await verifyRegularFileTarget(ownerMetaPath, ownerDir, { lstatFn: this.lstatFn });
              await this.storage.writeApproach(ownerDir, ownerPrev);
            },
          });
        }
        if (wroteApproach) {
          const approachMetaPath = path.join(resolved.approachDir, APPROACH_FILE_NAME);
          steps.push({
            step: 'restore promoted approach metadata',
            resource: approachMetaPath,
            run: async () => {
              await verifyDir(resolved.approachDir, false);
              await verifyRegularFileTarget(approachMetaPath, resolved.approachDir, {
                lstatFn: this.lstatFn,
              });
              await this.storage.writeApproach(resolved.approachDir, previousApproach);
            },
          });
        }
        if (wroteManifest) {
          if (manifestExisted) {
            steps.push({
              step: 'restore submission manifest',
              resource: manifestPath,
              run: async () => {
                await verifyDir(subdirs.submissionsDir, false);
                await verifyRegularFileTarget(manifestPath, subdirs.submissionsDir, {
                  lstatFn: this.lstatFn,
                });
                await this.storage.writeSubmissionManifest(subdirs.submissionsDir, previousManifest);
              },
            });
          } else {
            steps.push({
              step: 'remove created submission manifest',
              resource: manifestPath,
              run: async () => {
                await verifyDir(subdirs.submissionsDir, true);
                const check = await verifyRegularFileTarget(manifestPath, subdirs.submissionsDir, {
                  lstatFn: this.lstatFn,
                });
                if (check.exists) {
                  await removeIgnoringEnoent(this.removeFileFn, manifestPath);
                }
              },
            });
          }
        }
        if (submissionFileMutated) {
          if (previousSubmissionContent !== null) {
            const prevContent = previousSubmissionContent;
            steps.push({
              step: 'restore previous submission file',
              resource: submissionFilePath,
              run: async () => {
                await verifyDir(submissionLangDir, false);
                await verifyRegularFileTarget(submissionFilePath, submissionLangDir, {
                  lstatFn: this.lstatFn,
                });
                await this.writeTextFileFn(submissionFilePath, prevContent);
              },
            });
          } else {
            steps.push({
              step: 'remove created submission file',
              resource: submissionFilePath,
              run: async () => {
                await verifyDir(submissionLangDir, true);
                const check = await verifyRegularFileTarget(submissionFilePath, submissionLangDir, {
                  lstatFn: this.lstatFn,
                });
                if (check.exists) {
                  await removeIgnoringEnoent(this.removeFileFn, submissionFilePath);
                }
              },
            });
          }
        }
        if (createdSubmissionLangDir) {
          steps.push({
            step: 'remove created submission language directory',
            resource: submissionLangDir,
            run: async () => {
              await verifyDir(submissionLangDir, true);
              await removeIgnoringEnoent(this.removeEmptyDirFn, submissionLangDir);
            },
          });
        }
        if (createdSubmissionsDir) {
          steps.push({
            step: 'remove created submissions directory',
            resource: subdirs.submissionsDir,
            run: async () => {
              await verifyDir(subdirs.submissionsDir, true);
              await removeIgnoringEnoent(this.removeEmptyDirFn, subdirs.submissionsDir);
            },
          });
        }
        if (steps.length > 0) {
          await runRollback('Submission promotion', error, steps);
        }
        throw error;
      }

      return {
        problemId: resolved.problem.id,
        approachName: resolved.approach.name,
        languageId: resolved.language.id,
        sourceFilePath: resolved.filePath,
        submissionFilePath,
        overwritten: alreadyExists,
        displacedApproach,
      };
    });
  }

  async listSubmissions(problemIdentifier: number | string): Promise<readonly SubmissionManifestEntry[]> {
    const config = await this.storage.readConfig();
    const { problemDir } = await this.problemManager.resolveProblem(problemIdentifier);
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const manifest = await this.storage.readSubmissionManifest(subdirs.submissionsDir);
    return Object.values(manifest.entries);
  }
}
