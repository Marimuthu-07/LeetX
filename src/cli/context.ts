import path from 'node:path';
import { ApproachManager } from '../core/approach-manager.js';
import { ProblemManager } from '../core/problem-manager.js';
import { SetupManager } from '../core/setup-manager.js';
import { SubmissionManager } from '../core/submission-manager.js';
import { TestCaseManager } from '../core/test-case-manager.js';
import { WorkspaceManager } from '../core/workspace-manager.js';
import {
  createDefaultLanguageRegistry,
  type LanguageRegistry,
} from '../languages/registry.js';
import { JsonStorageBackend } from '../storage/json-storage.js';
import { LeetxTestRunner } from '../testing/test-runner.js';

export interface CliContext {
  readonly workspaceRoot: string;
  readonly storage: JsonStorageBackend;
  readonly languageRegistry: LanguageRegistry;
  readonly workspaceManager: WorkspaceManager;
  readonly problemManager: ProblemManager;
  readonly approachManager: ApproachManager;
  readonly submissionManager: SubmissionManager;
  readonly testCaseManager: TestCaseManager;
  readonly setupManager: SetupManager;
  readonly testRunner: LeetxTestRunner;
}

export function createCliContext(workspaceRoot?: string): CliContext {
  const resolvedRoot = path.resolve(workspaceRoot ?? process.cwd());
  const storage = new JsonStorageBackend(resolvedRoot);
  const languageRegistry = createDefaultLanguageRegistry();
  const workspaceManager = new WorkspaceManager(resolvedRoot, storage, languageRegistry);
  const problemManager = new ProblemManager(resolvedRoot, storage);
  const approachManager = new ApproachManager(storage, problemManager);
  const submissionManager = new SubmissionManager(storage, problemManager, approachManager);
  const testCaseManager = new TestCaseManager(storage, problemManager);
  const setupManager = new SetupManager({
    workspaceRoot: resolvedRoot,
    storage,
    problemManager,
    testCaseManager,
  });
  const testRunner = new LeetxTestRunner({
    storage,
    problemManager,
    approachManager,
    testCaseManager,
    registry: languageRegistry,
  });

  return {
    workspaceRoot: resolvedRoot,
    storage,
    languageRegistry,
    workspaceManager,
    problemManager,
    approachManager,
    submissionManager,
    testCaseManager,
    setupManager,
    testRunner,
  };
}
