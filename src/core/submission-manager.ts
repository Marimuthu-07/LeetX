import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { CURRENT_SCHEMA_VERSION, SUBMISSION_MANIFEST_FILE_NAME } from '../config/defaults.js';
import {
  ApproachMetadataSchema,
  SubmissionManifestSchema,
  type SubmissionManifestEntry,
} from '../config/schema.js';
import {
  atomicWriteText,
  createFileExclusive,
  ensureDir,
  pathExists,
} from '../storage/atomic-fs.js';
import type { StorageBackend } from '../storage/storage.interface.js';
import { resolveProblemSubdirs, resolveSubmissionLanguageDir } from '../utils/paths.js';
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
    const entryFile =
      resolved.approach.languages[resolved.language.id]?.entryFile ??
      resolved.language.defaultEntryFile;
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

    const updatedApproach = ApproachMetadataSchema.parse({
      ...previousApproach,
      isSubmissionCandidate: true,
      updatedAt: now,
    });

    try {
      await this.storage.writeApproach(resolved.approachDir, updatedApproach);
    } catch (error) {
      if (manifestExisted) {
        await this.storage
          .writeSubmissionManifest(subdirs.submissionsDir, previousManifest)
          .catch(() => {});
      } else {
        await unlink(manifestPath).catch(() => {});
      }
      await restoreSubmissionFile();
      throw error;
    }

    return {
      problemId: resolved.problem.id,
      approachName: resolved.approach.name,
      languageId: resolved.language.id,
      sourceFilePath: resolved.filePath,
      submissionFilePath,
      overwritten: alreadyExists,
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
