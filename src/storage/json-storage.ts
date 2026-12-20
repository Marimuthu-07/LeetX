import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  APPROACH_FILE_NAME,
  CURRENT_SCHEMA_VERSION,
  CUSTOM_TEST_FILE_NAME,
  EXAMPLES_TEST_FILE_NAME,
  PROBLEM_FILE_NAME,
  SUBMISSION_MANIFEST_FILE_NAME,
  TEST_RESULTS_FILE_NAME,
} from '../config/defaults.js';
import {
  ApproachMetadataSchema,
  LanguagesConfigSchema,
  ProblemMetadataSchema,
  SubmissionManifestSchema,
  TestRunRecordSchema,
  TestSuiteFileSchema,
  WorkspaceConfigSchema,
  WorkspaceStateSchema,
  type ApproachMetadata,
  type LanguagesConfig,
  type ProblemMetadata,
  type SubmissionManifest,
  type TestRunRecord,
  type TestSuiteFile,
  type WorkspaceConfig,
  type WorkspaceState,
} from '../config/schema.js';
import {
  ConflictError,
  LeetxError,
  runRollback,
  StagedContainerCleanupError,
  WorkspaceNotInitializedError,
} from '../core/errors.js';
import { getConfigPath, getLanguagesPath, getLeetxDir, getStatePath } from '../utils/paths.js';
import {
  atomicWriteJson,
  isEnoentError,
  pathExists,
  pathExistsStrict,
  readValidatedJson,
  removeIgnoringEnoent,
  resolveRealLockKey,
  verifyContainedDirectory,
  verifyRegularFileTarget,
  withInProcessLock,
} from './atomic-fs.js';
import type {
  StorageBackend,
  StoredApproachRecord,
  StoredProblemRecord,
} from './storage.interface.js';

const TestResultsArraySchema = z.array(TestRunRecordSchema);

const STAGED_APPROACH_DIR_REGEX = /^\.staging-([a-z0-9]+(?:-[a-z0-9]+)*)-([0-9a-f]{32})$/;
const PROBLEM_DIR_NUMERIC_PREFIX_REGEX = /^(\d+)-/;

export interface DirectoryIdMismatch {
  readonly problemDir: string;
  readonly dirName: string;
  readonly directoryId: number;
  readonly metadataId: number;
}

export interface ProblemDirectoryIntegrityReport {
  readonly records: readonly StoredProblemRecord[];
  readonly directoryMismatches: readonly DirectoryIdMismatch[];
  readonly legacyNoncanonicalDirectories: readonly string[];
}

export function parseProblemDirectoryPrefixId(dirName: string): number | null {
  const match = PROBLEM_DIR_NUMERIC_PREFIX_REGEX.exec(dirName);
  if (!match?.[1]) {
    return null;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function assertProblemDirectoryIdConsistent(
  problemDir: string,
  metadata: ProblemMetadata,
): void {
  const dirName = path.basename(problemDir);
  const directoryId = parseProblemDirectoryPrefixId(dirName);
  if (directoryId !== null && directoryId !== metadata.id) {
    throw new ConflictError(
      `Problem directory "${dirName}" has ID prefix #${directoryId}, which disagrees with metadata workspace ID #${metadata.id}. Refusing to modify mismatched problem records.`,
      'PROBLEM_IDENTITY_MISMATCH',
    );
  }
}

export class JsonStorageBackend implements StorageBackend {
  readonly backendName = 'json';
  readonly schemaVersion = CURRENT_SCHEMA_VERSION;
  readonly workspaceRoot: string;
  private readonly generateStagingToken: () => string;
  private readonly renameDirFn: (oldPath: string, newPath: string) => Promise<void>;
  private readonly removeEmptyDirFn: (dirPath: string) => Promise<void>;

  constructor(
    workspaceRoot: string,
    options?: {
      readonly generateStagingToken?: (() => string) | undefined;
      readonly renameDir?: ((oldPath: string, newPath: string) => Promise<void>) | undefined;
      readonly removeEmptyDir?: ((dirPath: string) => Promise<void>) | undefined;
    },
  ) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.generateStagingToken =
      options?.generateStagingToken ?? (() => randomBytes(16).toString('hex'));
    this.renameDirFn = options?.renameDir ?? rename;
    this.removeEmptyDirFn = options?.removeEmptyDir ?? ((dirPath) => rmdir(dirPath));
  }

  private async ensureSafeLeetxDir(): Promise<void> {
    await verifyContainedDirectory(getLeetxDir(this.workspaceRoot), this.workspaceRoot, {
      allowMissing: true,
      allowBaseSymlink: true,
    });
  }

  async isInitialized(): Promise<boolean> {
    return pathExists(getConfigPath(this.workspaceRoot));
  }

  private async assertInitialized(): Promise<void> {
    if (!(await this.isInitialized())) {
      throw new WorkspaceNotInitializedError(this.workspaceRoot);
    }
  }

  async readConfig(): Promise<WorkspaceConfig> {
    await this.assertInitialized();
    return readValidatedJson(getConfigPath(this.workspaceRoot), WorkspaceConfigSchema);
  }

  async writeConfig(config: WorkspaceConfig): Promise<void> {
    const validated = WorkspaceConfigSchema.parse(config);
    await this.ensureSafeLeetxDir();
    await atomicWriteJson(getConfigPath(this.workspaceRoot), validated);
  }

  async readLanguageConfig(): Promise<LanguagesConfig> {
    await this.assertInitialized();
    return readValidatedJson(getLanguagesPath(this.workspaceRoot), LanguagesConfigSchema);
  }

  async writeLanguageConfig(config: LanguagesConfig): Promise<void> {
    const validated = LanguagesConfigSchema.parse(config);
    await this.ensureSafeLeetxDir();
    await atomicWriteJson(getLanguagesPath(this.workspaceRoot), validated);
  }

  async readState(): Promise<WorkspaceState> {
    await this.assertInitialized();
    return readValidatedJson(getStatePath(this.workspaceRoot), WorkspaceStateSchema);
  }

  async writeState(state: WorkspaceState): Promise<void> {
    const validated = WorkspaceStateSchema.parse(state);
    await this.ensureSafeLeetxDir();
    await atomicWriteJson(getStatePath(this.workspaceRoot), validated);
  }

  async listProblems(problemsRootDir: string): Promise<readonly StoredProblemRecord[]> {
    const dirCheck = await verifyContainedDirectory(problemsRootDir, this.workspaceRoot, {
      allowMissing: true,
      allowBaseSymlink: true,
    });
    if (!dirCheck.exists) {
      return [];
    }

    const entries = await readdir(problemsRootDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const records: StoredProblemRecord[] = [];
    const seenById = new Map<number, StoredProblemRecord>();

    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const problemDir = path.join(problemsRootDir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new LeetxError(
          'UNSAFE_PATH',
          `Refusing to access symlinked problem directory "${problemDir}".`,
        );
      }
      if (!entry.isDirectory()) {
        continue;
      }
      const metadataPath = path.join(problemDir, PROBLEM_FILE_NAME);
      const targetCheck = await verifyRegularFileTarget(metadataPath, problemDir);
      if (!targetCheck.exists) {
        continue;
      }
      const metadata = await this.readProblem(problemDir);
      const existing = seenById.get(metadata.id);
      if (existing) {
        throw new ConflictError(
          `Duplicate workspace problem ID #${metadata.id} found in directories "${path.basename(existing.problemDir)}" and "${entry.name}".`,
          'DUPLICATE_PROBLEM_ID',
        );
      }

      const record: StoredProblemRecord = { problemDir, metadata };
      seenById.set(metadata.id, record);
      records.push(record);
    }

    records.sort((a, b) => a.metadata.id - b.metadata.id);
    return records;
  }

  /**
   * Audits problem directory names against validated `problem.json` workspace IDs without
   * renaming, migrating, or rejecting legacy noncanonical directories during reads.
   */
  async inspectProblemIntegrity(problemsRootDir: string): Promise<ProblemDirectoryIntegrityReport> {
    const records = await this.listProblems(problemsRootDir);
    const directoryMismatches: DirectoryIdMismatch[] = [];
    const legacyNoncanonicalDirectories: string[] = [];

    for (const record of records) {
      const dirName = path.basename(record.problemDir);
      const directoryId = parseProblemDirectoryPrefixId(dirName);
      if (directoryId === null) {
        legacyNoncanonicalDirectories.push(dirName);
      } else if (directoryId !== record.metadata.id) {
        directoryMismatches.push({
          problemDir: record.problemDir,
          dirName,
          directoryId,
          metadataId: record.metadata.id,
        });
      }
    }

    return {
      records,
      directoryMismatches,
      legacyNoncanonicalDirectories,
    };
  }

  async readProblem(problemDir: string): Promise<ProblemMetadata> {
    return readValidatedJson(path.join(problemDir, PROBLEM_FILE_NAME), ProblemMetadataSchema);
  }

  async writeProblem(problemDir: string, metadata: ProblemMetadata): Promise<void> {
    const validated = ProblemMetadataSchema.parse(metadata);
    assertProblemDirectoryIdConsistent(problemDir, validated);
    await atomicWriteJson(path.join(problemDir, PROBLEM_FILE_NAME), validated);
  }

  async listApproaches(approachesRootDir: string): Promise<readonly StoredApproachRecord[]> {
    const dirCheck = await verifyContainedDirectory(approachesRootDir, this.workspaceRoot, {
      allowMissing: true,
      allowBaseSymlink: true,
    });
    if (!dirCheck.exists) {
      return [];
    }

    const entries = await readdir(approachesRootDir, { withFileTypes: true });
    const records: StoredApproachRecord[] = [];

    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const approachDir = path.join(approachesRootDir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new LeetxError(
          'UNSAFE_PATH',
          `Refusing to access symlinked approach directory "${approachDir}".`,
        );
      }
      if (!entry.isDirectory()) {
        continue;
      }
      const metadataPath = path.join(approachDir, APPROACH_FILE_NAME);
      const targetCheck = await verifyRegularFileTarget(metadataPath, approachDir);
      if (!targetCheck.exists) {
        continue;
      }
      const metadata = await this.readApproach(approachDir);
      records.push({ approachDir, metadata });
    }

    records.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
    return records;
  }

  async readApproach(approachDir: string): Promise<ApproachMetadata> {
    return readValidatedJson(path.join(approachDir, APPROACH_FILE_NAME), ApproachMetadataSchema);
  }

  async writeApproach(approachDir: string, metadata: ApproachMetadata): Promise<void> {
    const validated = ApproachMetadataSchema.parse(metadata);
    await atomicWriteJson(path.join(approachDir, APPROACH_FILE_NAME), validated);
  }

  private async validateApproachesRoot(approachesRootDir: string): Promise<string> {
    const resolvedRoot = path.resolve(approachesRootDir);
    const rootStat = await lstat(resolvedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to operate inside non-directory or symlinked approaches root "${resolvedRoot}".`,
      );
    }
    return realpath(resolvedRoot);
  }

  private async validateApproachTargetPath(
    approachesRootDir: string,
    approachName: string,
  ): Promise<{ readonly realRoot: string; readonly realTarget: string }> {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(approachName)) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to remove approach with non-canonical identifier "${approachName}".`,
      );
    }

    const resolvedRoot = path.resolve(approachesRootDir);
    const targetDir = path.resolve(resolvedRoot, approachName);
    const relative = path.relative(resolvedRoot, targetDir);
    if (relative !== approachName || path.isAbsolute(relative)) {
      throw new LeetxError('UNSAFE_PATH', `Refusing to remove unsafe approach path "${targetDir}".`);
    }

    const realRoot = await this.validateApproachesRoot(resolvedRoot);

    const targetStat = await lstat(targetDir);
    if (targetStat.isSymbolicLink()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to remove symlinked approach directory "${targetDir}".`,
      );
    }
    if (!targetStat.isDirectory()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to remove non-directory approach path "${targetDir}".`,
      );
    }

    const realTarget = await realpath(targetDir);
    if (
      path.relative(realRoot, realTarget) !== approachName ||
      path.dirname(realTarget) !== realRoot
    ) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Resolved path "${realTarget}" escapes approaches directory "${realRoot}".`,
      );
    }

    return { realRoot, realTarget };
  }

  private async validateStagedApproachPath(
    approachesRootDir: string,
    stagedDir: string,
    expectedApproachName?: string,
  ): Promise<{ readonly realRoot: string; readonly realStaged: string; readonly approachName: string }> {
    const realRoot = await this.validateApproachesRoot(approachesRootDir);
    const resolvedStaged = path.resolve(stagedDir);
    const stagingName = path.basename(resolvedStaged);
    const match = STAGED_APPROACH_DIR_REGEX.exec(stagingName);

    if (path.dirname(resolvedStaged) !== realRoot || !match?.[1]) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to operate on unsafe staged approach path "${stagedDir}".`,
      );
    }

    const stagedOwner = match[1];
    if (expectedApproachName !== undefined && stagedOwner !== expectedApproachName) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Staged directory "${stagedDir}" belongs to approach "${stagedOwner}", not "${expectedApproachName}".`,
      );
    }

    const stagedStat = await lstat(resolvedStaged);
    if (stagedStat.isSymbolicLink() || !stagedStat.isDirectory()) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to operate on symlinked or non-directory staged path "${resolvedStaged}".`,
      );
    }

    const realStaged = await realpath(resolvedStaged);
    if (path.dirname(realStaged) !== realRoot || path.basename(realStaged) !== stagingName) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Resolved staged path "${realStaged}" escapes approaches directory "${realRoot}".`,
      );
    }

    return { realRoot, realStaged, approachName: stagedOwner };
  }

  /**
   * Reserves an exclusive staging container directory via `mkdir(..., { recursive: false })`
   * (atomic `O_EXCL`-equivalent directory creation on POSIX and Windows) and moves the
   * validated approach directory inside it as `<stagingContainer>/<approachName>`.
   * Serialized per approaches root within one Node.js process.
   */
  async stageApproachDir(approachesRootDir: string, approachName: string): Promise<string> {
    const lockKey = `staging:${await resolveRealLockKey(approachesRootDir)}`;
    return withInProcessLock(lockKey, async () => {
      const { realRoot, realTarget } = await this.validateApproachTargetPath(
        approachesRootDir,
        approachName,
      );

      const token = this.generateStagingToken();
      if (!/^[0-9a-f]{32}$/.test(token)) {
        throw new LeetxError('UNSAFE_PATH', `Invalid staging token "${token}".`);
      }

      const stagingContainer = path.join(realRoot, `.staging-${approachName}-${token}`);
      try {
        await mkdir(stagingContainer, { recursive: false });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new ConflictError(
            `Staging directory "${stagingContainer}" already exists. Refusing to overwrite it.`,
          );
        }
        throw error;
      }

      const stagedTarget = path.join(stagingContainer, approachName);
      try {
        await this.renameDirFn(realTarget, stagedTarget);
      } catch (error) {
        await runRollback('Approach staging', error, [
          {
            step: 'remove empty staging container',
            resource: stagingContainer,
            run: () => removeIgnoringEnoent(this.removeEmptyDirFn, stagingContainer),
          },
        ]);
      }

      return stagingContainer;
    });
  }

  /**
   * Restores a staged approach directory back to `<approachesRoot>/<approachName>`.
   * Enforces a single-process mutation guarantee via `withInProcessLock('staging:...')` (paired
   * with `ApproachManager`/`SubmissionManager`'s `approach:` lock) and validates ownership prefix
   * (`.staging-<approachName>-<token>`) before moving the payload.
   *
   * Supported concurrency model: single Node.js process only. Because Node.js `fs.rename` does
   * not expose a portable `RENAME_NOREPLACE` flag, checking destination existence with `lstat`
   * followed by `rename` does NOT prevent an external OS process from creating an empty directory
   * at `destination` in the window between `lstat` and `rename`.
   */
  async restoreStagedApproachDir(
    approachesRootDir: string,
    approachName: string,
    stagedDir: string,
  ): Promise<void> {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(approachName)) {
      throw new LeetxError(
        'UNSAFE_PATH',
        `Refusing to restore approach with non-canonical identifier "${approachName}".`,
      );
    }

    const lockKey = `staging:${await resolveRealLockKey(approachesRootDir)}`;
    return withInProcessLock(lockKey, async () => {
      const { realRoot, realStaged } = await this.validateStagedApproachPath(
        approachesRootDir,
        stagedDir,
        approachName,
      );

      const stagedPayload = path.join(realStaged, approachName);
      const payloadStat = await lstat(stagedPayload);
      if (payloadStat.isSymbolicLink() || !payloadStat.isDirectory()) {
        throw new LeetxError(
          'UNSAFE_PATH',
          `Refusing to restore symlinked or non-directory staged payload "${stagedPayload}".`,
        );
      }

      const destination = path.join(realRoot, approachName);
      if (await pathExistsStrict(destination)) {
        throw new ConflictError(
          `Cannot restore staged approach to "${destination}" because the destination already exists.`,
        );
      }

      await this.renameDirFn(stagedPayload, destination);
      try {
        await removeIgnoringEnoent(this.removeEmptyDirFn, realStaged);
      } catch (cleanupError) {
        throw new StagedContainerCleanupError({
          stagedDir: realStaged,
          restoredDestination: destination,
          cause: cleanupError,
        });
      }
    });
  }

  async removeStagedApproachDir(approachesRootDir: string, stagedDir: string): Promise<void> {
    const lockKey = `staging:${await resolveRealLockKey(approachesRootDir)}`;
    return withInProcessLock(lockKey, async () => {
      const { realStaged } = await this.validateStagedApproachPath(approachesRootDir, stagedDir);
      await rm(realStaged, { recursive: true, force: false });
    });
  }

  async readSubmissionManifest(submissionsDir: string): Promise<SubmissionManifest> {
    await verifyContainedDirectory(submissionsDir, this.workspaceRoot, {
      allowMissing: true,
      allowBaseSymlink: true,
    });
    const filePath = path.join(submissionsDir, SUBMISSION_MANIFEST_FILE_NAME);
    const targetCheck = await verifyRegularFileTarget(filePath, submissionsDir);
    if (!targetCheck.exists) {
      return { schemaVersion: CURRENT_SCHEMA_VERSION, entries: {} };
    }
    return readValidatedJson(filePath, SubmissionManifestSchema);
  }

  async writeSubmissionManifest(
    submissionsDir: string,
    manifest: SubmissionManifest,
  ): Promise<void> {
    const validated = SubmissionManifestSchema.parse(manifest);
    await verifyContainedDirectory(submissionsDir, this.workspaceRoot, {
      allowMissing: true,
      allowBaseSymlink: true,
    });
    const filePath = path.join(submissionsDir, SUBMISSION_MANIFEST_FILE_NAME);
    await verifyRegularFileTarget(filePath, submissionsDir);
    await atomicWriteJson(filePath, validated);
  }

  async readTestCases(testsDir: string, kind: 'examples' | 'custom'): Promise<TestSuiteFile> {
    const fileName = kind === 'examples' ? EXAMPLES_TEST_FILE_NAME : CUSTOM_TEST_FILE_NAME;
    const filePath = path.join(testsDir, fileName);
    const targetCheck = await verifyRegularFileTarget(filePath, testsDir);
    if (!targetCheck.exists) {
      return { schemaVersion: CURRENT_SCHEMA_VERSION, cases: [] };
    }
    return readValidatedJson(filePath, TestSuiteFileSchema);
  }

  async writeTestCases(
    testsDir: string,
    kind: 'examples' | 'custom',
    suite: TestSuiteFile,
  ): Promise<void> {
    const fileName = kind === 'examples' ? EXAMPLES_TEST_FILE_NAME : CUSTOM_TEST_FILE_NAME;
    const validated = TestSuiteFileSchema.parse(suite);
    await atomicWriteJson(path.join(testsDir, fileName), validated);
  }

  async appendTestResult(testsDir: string, record: TestRunRecord): Promise<void> {
    await verifyContainedDirectory(testsDir, this.workspaceRoot, {
      allowMissing: true,
      allowBaseSymlink: true,
    });
    const existing = await this.readTestResults(testsDir);
    const validated = TestRunRecordSchema.parse(record);
    const updated = [...existing, validated];
    await verifyContainedDirectory(testsDir, this.workspaceRoot, {
      allowMissing: true,
      allowBaseSymlink: true,
    });
    const filePath = path.join(testsDir, TEST_RESULTS_FILE_NAME);
    await verifyRegularFileTarget(filePath, testsDir);
    await atomicWriteJson(filePath, updated);
  }

  async readTestResults(testsDir: string): Promise<readonly TestRunRecord[]> {
    await verifyContainedDirectory(testsDir, this.workspaceRoot, {
      allowMissing: true,
      allowBaseSymlink: true,
    });
    const filePath = path.join(testsDir, TEST_RESULTS_FILE_NAME);
    const targetCheck = await verifyRegularFileTarget(filePath, testsDir);
    if (!targetCheck.exists) {
      return [];
    }
    return readValidatedJson(filePath, TestResultsArraySchema);
  }
}
