import { readFile, unlink } from 'node:fs/promises';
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
  pathExists,
} from '../storage/atomic-fs.js';
import type { StorageBackend } from '../storage/storage.interface.js';
import {
  resolveApproachDir,
  resolveProblemSubdirs,
  resolveSubmissionLanguageDir,
} from '../utils/paths.js';
import type { ApproachManager } from './approach-manager.js';
import { ConflictError } from './errors.js';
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

  constructor(
    storage: StorageBackend,
    problemManager: ProblemManager,
    approachManager: ApproachManager,
  ) {
    this.storage = storage;
    this.problemManager = problemManager;
    this.approachManager = approachManager;
  }

  async promoteApproach(input: PromoteSubmissionInput): Promise<PromoteSubmissionResult> {
    const allowOverwrite = input.overwrite === true;
    const config = await this.storage.readConfig();
    const resolved = await this.approachManager.resolveSolutionFile({
      problemIdentifier: input.problemIdentifier,
      approachName: input.approachName,
      language: input.language,
      createLanguageIfMissing: false,
    });

    const subdirs = resolveProblemSubdirs(resolved.problemDir, config.directories);
    const submissionLangDir = resolveSubmissionLanguageDir(
      subdirs.submissionsDir,
      resolved.language.id,
    );
    const langState = resolved.approach.languages[resolved.language.id];
    const entryFile = langState?.entryFile ?? resolved.language.defaultEntryFile;
    const submissionFilePath = path.join(submissionLangDir, entryFile);

    const manifestPath = path.join(subdirs.submissionsDir, SUBMISSION_MANIFEST_FILE_NAME);
    const manifestExisted = await pathExists(manifestPath);
    const previousManifest = await this.storage.readSubmissionManifest(subdirs.submissionsDir);
    const previousApproach = resolved.approach;

    const alreadyExists = await pathExists(submissionFilePath);
    if (alreadyExists && !allowOverwrite) {
      throw new ConflictError(
        `Submission file already exists at "${submissionFilePath}". Pass --force (with confirmation) to overwrite it.`,
      );
    }

    const previousSubmissionContent =
      alreadyExists && allowOverwrite ? await readFile(submissionFilePath, 'utf8') : null;

    const sourceContent = await readFile(resolved.filePath, 'utf8');
    await ensureDir(submissionLangDir);

    if (allowOverwrite) {
      await atomicWriteText(submissionFilePath, sourceContent);
    } else {
      const created = await createFileExclusive(submissionFilePath, sourceContent);
      if (!created) {
        throw new ConflictError(
          `Refusing to overwrite existing submission file "${submissionFilePath}".`,
        );
      }
    }

    const restoreSubmissionFile = async (): Promise<void> => {
      if (previousSubmissionContent !== null) {
        await atomicWriteText(submissionFilePath, previousSubmissionContent).catch(() => {});
      } else {
        await unlink(submissionFilePath).catch(() => {});
      }
    };

    const restoreManifest = async (): Promise<void> => {
      if (manifestExisted) {
        await this.storage
          .writeSubmissionManifest(subdirs.submissionsDir, previousManifest)
          .catch(() => {});
      } else {
        await unlink(manifestPath).catch(() => {});
      }
    };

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

    try {
      await this.storage.writeSubmissionManifest(subdirs.submissionsDir, updatedManifest);
    } catch (error) {
      await restoreSubmissionFile();
      throw error;
    }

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

    try {
      await this.storage.writeApproach(resolved.approachDir, updatedApproach);
    } catch (error) {
      await restoreManifest();
      await restoreSubmissionFile();
      throw error;
    }

    // Clear submission candidate / submitted status on any displaced approach for this language.
    const previousOwnerName = previousManifest.entries[resolved.language.id]?.approachName;
    let displacedApproach: string | undefined;

    if (previousOwnerName && previousOwnerName !== resolved.approach.name) {
      const previousOwnerDir = resolveApproachDir(subdirs.approachesDir, previousOwnerName);
      if (await pathExists(path.join(previousOwnerDir, APPROACH_FILE_NAME))) {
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

        try {
          await this.storage.writeApproach(previousOwnerDir, updatedPreviousOwner);
          displacedApproach = previousOwnerName;
        } catch (error) {
          await this.storage.writeApproach(resolved.approachDir, previousApproach).catch(() => {});
          await restoreManifest();
          await restoreSubmissionFile();
          throw error;
        }
      }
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
  }

  async listSubmissions(problemIdentifier: number | string): Promise<readonly SubmissionManifestEntry[]> {
    const config = await this.storage.readConfig();
    const { problemDir } = await this.problemManager.resolveProblem(problemIdentifier);
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const manifest = await this.storage.readSubmissionManifest(subdirs.submissionsDir);
    return Object.values(manifest.entries);
  }
}
