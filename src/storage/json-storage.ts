import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  APPROACH_FILE_NAME,
  CURRENT_SCHEMA_VERSION,
  CUSTOM_TEST_FILE_NAME,
  EXAMPLES_TEST_FILE_NAME,
  PROBLEM_FILE_NAME,
  TEST_RESULTS_FILE_NAME,
} from '../config/defaults.js';
import {
  ApproachMetadataSchema,
  LanguagesConfigSchema,
  ProblemMetadataSchema,
  TestRunRecordSchema,
  TestSuiteFileSchema,
  WorkspaceConfigSchema,
  WorkspaceStateSchema,
  type ApproachMetadata,
  type LanguagesConfig,
  type ProblemMetadata,
  type TestRunRecord,
  type TestSuiteFile,
  type WorkspaceConfig,
  type WorkspaceState,
} from '../config/schema.js';
import { WorkspaceNotInitializedError } from '../core/errors.js';
import { getConfigPath, getLanguagesPath, getStatePath } from '../utils/paths.js';
import { atomicWriteJson, pathExists, readValidatedJson } from './atomic-fs.js';
import type {
  StorageBackend,
  StoredApproachRecord,
  StoredProblemRecord,
} from './storage.interface.js';

const TestResultsArraySchema = z.array(TestRunRecordSchema);

export class JsonStorageBackend implements StorageBackend {
  readonly backendName = 'json';
  readonly schemaVersion = CURRENT_SCHEMA_VERSION;
  readonly workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = path.resolve(workspaceRoot);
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
    await atomicWriteJson(getConfigPath(this.workspaceRoot), validated);
  }

  async readLanguageConfig(): Promise<LanguagesConfig> {
    await this.assertInitialized();
    return readValidatedJson(getLanguagesPath(this.workspaceRoot), LanguagesConfigSchema);
  }

  async writeLanguageConfig(config: LanguagesConfig): Promise<void> {
    const validated = LanguagesConfigSchema.parse(config);
    await atomicWriteJson(getLanguagesPath(this.workspaceRoot), validated);
  }

  async readState(): Promise<WorkspaceState> {
    await this.assertInitialized();
    return readValidatedJson(getStatePath(this.workspaceRoot), WorkspaceStateSchema);
  }

  async writeState(state: WorkspaceState): Promise<void> {
    const validated = WorkspaceStateSchema.parse(state);
    await atomicWriteJson(getStatePath(this.workspaceRoot), validated);
  }

  async listProblems(problemsRootDir: string): Promise<readonly StoredProblemRecord[]> {
    if (!(await pathExists(problemsRootDir))) {
      return [];
    }

    const entries = await readdir(problemsRootDir, { withFileTypes: true });
    const records: StoredProblemRecord[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const problemDir = path.join(problemsRootDir, entry.name);
      const metadataPath = path.join(problemDir, PROBLEM_FILE_NAME);
      if (!(await pathExists(metadataPath))) {
        continue;
      }
      const metadata = await this.readProblem(problemDir);
      records.push({ problemDir, metadata });
    }

    records.sort((a, b) => a.metadata.id - b.metadata.id);
    return records;
  }

  async readProblem(problemDir: string): Promise<ProblemMetadata> {
    return readValidatedJson(path.join(problemDir, PROBLEM_FILE_NAME), ProblemMetadataSchema);
  }

  async writeProblem(problemDir: string, metadata: ProblemMetadata): Promise<void> {
    const validated = ProblemMetadataSchema.parse(metadata);
    await atomicWriteJson(path.join(problemDir, PROBLEM_FILE_NAME), validated);
  }

  async listApproaches(approachesRootDir: string): Promise<readonly StoredApproachRecord[]> {
    if (!(await pathExists(approachesRootDir))) {
      return [];
    }

    const entries = await readdir(approachesRootDir, { withFileTypes: true });
    const records: StoredApproachRecord[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const approachDir = path.join(approachesRootDir, entry.name);
      const metadataPath = path.join(approachDir, APPROACH_FILE_NAME);
      if (!(await pathExists(metadataPath))) {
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

  async readTestCases(testsDir: string, kind: 'examples' | 'custom'): Promise<TestSuiteFile> {
    const fileName = kind === 'examples' ? EXAMPLES_TEST_FILE_NAME : CUSTOM_TEST_FILE_NAME;
    const filePath = path.join(testsDir, fileName);
    if (!(await pathExists(filePath))) {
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
    const existing = await this.readTestResults(testsDir);
    const validated = TestRunRecordSchema.parse(record);
    const updated = [...existing, validated];
    await atomicWriteJson(path.join(testsDir, TEST_RESULTS_FILE_NAME), updated);
  }

  async readTestResults(testsDir: string): Promise<readonly TestRunRecord[]> {
    const filePath = path.join(testsDir, TEST_RESULTS_FILE_NAME);
    if (!(await pathExists(filePath))) {
      return [];
    }
    return readValidatedJson(filePath, TestResultsArraySchema);
  }
}
