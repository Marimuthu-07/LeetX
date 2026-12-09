import type {
  ApproachMetadata,
  LanguagesConfig,
  ProblemMetadata,
  SubmissionManifest,
  TestRunRecord,
  TestSuiteFile,
  WorkspaceConfig,
  WorkspaceState,
} from '../config/schema.js';

export interface StoredProblemRecord {
  readonly problemDir: string;
  readonly metadata: ProblemMetadata;
}

export interface StoredApproachRecord {
  readonly approachDir: string;
  readonly metadata: ApproachMetadata;
}

export interface StorageBackend {
  readonly backendName: string;
  readonly schemaVersion: number;

  isInitialized(): Promise<boolean>;
  readConfig(): Promise<WorkspaceConfig>;
  writeConfig(config: WorkspaceConfig): Promise<void>;
  readLanguageConfig(): Promise<LanguagesConfig>;
  writeLanguageConfig(config: LanguagesConfig): Promise<void>;
  readState(): Promise<WorkspaceState>;
  writeState(state: WorkspaceState): Promise<void>;

  listProblems(problemsRootDir: string): Promise<readonly StoredProblemRecord[]>;
  readProblem(problemDir: string): Promise<ProblemMetadata>;
  writeProblem(problemDir: string, metadata: ProblemMetadata): Promise<void>;

  listApproaches(approachesRootDir: string): Promise<readonly StoredApproachRecord[]>;
  readApproach(approachDir: string): Promise<ApproachMetadata>;
  writeApproach(approachDir: string, metadata: ApproachMetadata): Promise<void>;
  stageApproachDir(approachesRootDir: string, approachName: string): Promise<string>;
  restoreStagedApproachDir(
    approachesRootDir: string,
    approachName: string,
    stagedDir: string,
  ): Promise<void>;
  removeStagedApproachDir(approachesRootDir: string, stagedDir: string): Promise<void>;

  readSubmissionManifest(submissionsDir: string): Promise<SubmissionManifest>;
  writeSubmissionManifest(submissionsDir: string, manifest: SubmissionManifest): Promise<void>;

  readTestCases(testsDir: string, kind: 'examples' | 'custom'): Promise<TestSuiteFile>;
  writeTestCases(testsDir: string, kind: 'examples' | 'custom', suite: TestSuiteFile): Promise<void>;
  appendTestResult(testsDir: string, record: TestRunRecord): Promise<void>;
  readTestResults(testsDir: string): Promise<readonly TestRunRecord[]>;
}
