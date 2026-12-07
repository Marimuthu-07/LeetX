import path from 'node:path';
import { ApproachManager } from '../core/approach-manager.js';
import { ProblemManager } from '../core/problem-manager.js';
import { SubmissionManager } from '../core/submission-manager.js';
import { WorkspaceManager } from '../core/workspace-manager.js';
import { JsonStorageBackend } from '../storage/json-storage.js';

export interface CliContext {
  readonly workspaceRoot: string;
  readonly storage: JsonStorageBackend;
  readonly workspaceManager: WorkspaceManager;
  readonly problemManager: ProblemManager;
  readonly approachManager: ApproachManager;
  readonly submissionManager: SubmissionManager;
}

export function createCliContext(workspaceRoot?: string): CliContext {
  const resolvedRoot = path.resolve(workspaceRoot ?? process.cwd());
  const storage = new JsonStorageBackend(resolvedRoot);
  const workspaceManager = new WorkspaceManager(resolvedRoot, storage);
  const problemManager = new ProblemManager(resolvedRoot, storage);
  const approachManager = new ApproachManager(storage, problemManager);
  const submissionManager = new SubmissionManager(storage, problemManager, approachManager);

  return {
    workspaceRoot: resolvedRoot,
    storage,
    workspaceManager,
    problemManager,
    approachManager,
    submissionManager,
  };
}
