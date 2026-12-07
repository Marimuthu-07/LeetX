import path from 'node:path';
import { ProblemManager } from '../core/problem-manager.js';
import { WorkspaceManager } from '../core/workspace-manager.js';
import { JsonStorageBackend } from '../storage/json-storage.js';

export interface CliContext {
  readonly workspaceRoot: string;
  readonly storage: JsonStorageBackend;
  readonly workspaceManager: WorkspaceManager;
  readonly problemManager: ProblemManager;
}

export function createCliContext(workspaceRoot?: string): CliContext {
  const resolvedRoot = path.resolve(workspaceRoot ?? process.cwd());
  const storage = new JsonStorageBackend(resolvedRoot);
  const workspaceManager = new WorkspaceManager(resolvedRoot, storage);
  const problemManager = new ProblemManager(resolvedRoot, storage);

  return {
    workspaceRoot: resolvedRoot,
    storage,
    workspaceManager,
    problemManager,
  };
}
