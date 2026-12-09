import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApproachManager } from '../../src/core/approach-manager.js';
import {
  ApproachNotFoundError,
  ConflictError,
  InvalidIdentifierError,
  LeetxError,
  UnsupportedLanguageError,
} from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import { SubmissionManager } from '../../src/core/submission-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import { resolveLanguageDescriptor } from '../../src/languages/catalog.js';
import { pathExists } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';
import { parseEditorCommand } from '../../src/utils/editor.js';

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<{
  root: string;
  storage: JsonStorageBackend;
  workspace: WorkspaceManager;
  problems: ProblemManager;
  approaches: ApproachManager;
  submissions: SubmissionManager;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'leetx-phase2-'));
  tempDirs.push(root);
  const storage = new JsonStorageBackend(root);
  const workspace = new WorkspaceManager(root, storage);
  const problems = new ProblemManager(root, storage);
  const approaches = new ApproachManager(storage, problems);
  const submissions = new SubmissionManager(storage, problems, approaches);

  await workspace.initWorkspace({ defaultLanguage: 'java' });
  await problems.pickProblem({
    id: 1,
    title: 'Two Sum',
    difficulty: 'easy',
    tags: ['array', 'hash-table'],
  });

  return { root, storage, workspace, problems, approaches, submissions };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('language catalog & editor parsing', () => {
  it('resolves canonical language IDs and aliases', () => {
    expect(resolveLanguageDescriptor('py')?.id).toBe('python3');
    expect(resolveLanguageDescriptor('C++')?.id).toBe('cpp');
    expect(resolveLanguageDescriptor('ts')?.id).toBe('typescript');
    expect(resolveLanguageDescriptor('golang')?.id).toBe('go');
    expect(resolveLanguageDescriptor('brainfuck')).toBeUndefined();
  });

  it('parses editor commands with flags and quoted paths safely', () => {
    expect(parseEditorCommand('code --wait')).toEqual({
      executable: 'code',
      args: ['--wait'],
    });
    expect(parseEditorCommand('"/opt/My Editor/bin/ed" --no-fork')).toEqual({
      executable: '/opt/My Editor/bin/ed',
      args: ['--no-fork'],
    });
  });
});

describe('ApproachManager & SubmissionManager', () => {
  it('creates isolated approaches and multiple independent language directories', async () => {
    const { approaches, problems } = await makeTempWorkspace();

    const bruteJava = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'brute-force',
      language: 'java',
      timeComplexity: 'O(n^2)',
      spaceComplexity: 'O(1)',
    });
    expect(bruteJava.createdApproach).toBe(true);
    expect(bruteJava.solutionFilePath).toMatch(/approaches[/\\]brute-force[/\\]java[/\\]Solution\.java$/);

    const hashJava = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
      timeComplexity: 'O(n)',
      spaceComplexity: 'O(n)',
      activate: true,
    });
    expect(hashJava.createdApproach).toBe(true);

    // Add Python 3 to the same approach without touching Java
    await writeFile(hashJava.solutionFilePath, '// custom java solution\n', 'utf8');
    const hashPy = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'py',
    });
    expect(hashPy.createdApproach).toBe(false);
    expect(hashPy.addedLanguage).toBe('python3');
    expect(await readFile(hashJava.solutionFilePath, 'utf8')).toBe('// custom java solution\n');

    const details = await problems.getProblemDetails(1);
    expect(details.metadata.status).toBe('in_progress');
    expect(details.metadata.activeApproach).toBe('hashmap');
    expect(details.approaches).toHaveLength(2);
  });

  it('never overwrites an existing solution file and rejects unsupported languages', async () => {
    const { approaches } = await makeTempWorkspace();

    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'cpp',
    });
    await writeFile(added.solutionFilePath, '// user code must survive\n', 'utf8');

    await expect(
      approaches.addApproach({
        problemIdentifier: 1,
        name: 'hashmap',
        language: 'cpp',
      }),
    ).rejects.toThrow(ConflictError);

    expect(await readFile(added.solutionFilePath, 'utf8')).toBe('// user code must survive\n');

    await expect(
      approaches.addApproach({
        problemIdentifier: 1,
        name: 'other',
        language: 'unknown-lang',
      }),
    ).rejects.toThrow(UnsupportedLanguageError);
  });

  it('promotes an approach to submissions without overwriting or coupling experimental files', async () => {
    const { approaches, submissions, problems } = await makeTempWorkspace();

    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
    });
    await writeFile(added.solutionFilePath, 'class Solution { /* v1 */ }\n', 'utf8');

    const promoted = await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
    });

    expect(await readFile(promoted.submissionFilePath, 'utf8')).toBe('class Solution { /* v1 */ }\n');

    // Editing experimental file afterwards does not mutate promoted submission
    await writeFile(added.solutionFilePath, 'class Solution { /* v2 experiment */ }\n', 'utf8');
    expect(await readFile(promoted.submissionFilePath, 'utf8')).toBe('class Solution { /* v1 */ }\n');

    // Re-promoting without overwrite throws ConflictError
    await expect(
      submissions.promoteApproach({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'java',
      }),
    ).rejects.toThrow(ConflictError);

    // Explicit overwrite updates submission cleanly
    const overwritten = await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      overwrite: true,
    });
    expect(overwritten.overwritten).toBe(true);
    expect(await readFile(promoted.submissionFilePath, 'utf8')).toBe(
      'class Solution { /* v2 experiment */ }\n',
    );

    const details = await problems.getProblemDetails(1);
    expect(details.submissions).toHaveLength(1);
    expect(details.submissions[0]?.approachName).toBe('hashmap');
  });

  it('removes an approach cleanly while preserving other approaches and submissions', async () => {
    const { approaches, submissions } = await makeTempWorkspace();

    await approaches.addApproach({ problemIdentifier: 1, name: 'brute-force', language: 'java' });
    await approaches.addApproach({ problemIdentifier: 1, name: 'hashmap', language: 'java' });
    const promoted = await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
    });

    const removed = await approaches.removeApproach(1, 'brute-force');
    expect(removed.removedName).toBe('brute-force');
    expect(removed.nextActiveApproach).toBe('hashmap');

    const remaining = await approaches.listApproaches(1);
    expect(remaining.approaches.map((a) => a.metadata.name)).toEqual(['hashmap']);
    expect(await pathExists(promoted.submissionFilePath)).toBe(true);

    await expect(approaches.removeApproach(1, 'missing')).rejects.toThrow(ApproachNotFoundError);
  });

  it('appends notes without overwriting and reports workspace status', async () => {
    const { problems, approaches } = await makeTempWorkspace();
    await approaches.addApproach({ problemIdentifier: 1, name: 'hashmap', language: 'python3' });

    await problems.appendNote(1, 'Check duplicate elements edge case.');
    const notes = await problems.readNotes(1);
    expect(notes.content).toContain('# Notes: 1. Two Sum');
    expect(notes.content).toContain('Check duplicate elements edge case.');

    const status = await problems.getWorkspaceStatus();
    expect(status.totalProblems).toBe(1);
    expect(status.byStatus.in_progress).toBe(1);
    expect(status.byDifficulty.easy).toBe(1);
    expect(status.activeProblem?.metadata.id).toBe(1);
  });

  it('rejects traversal and symlinked approach directories during deletion', async () => {
    const { root, storage, approaches } = await makeTempWorkspace();
    const approachesRoot = path.join(root, 'problems', '0001-two-sum', 'approaches');

    const outsideDir = path.join(root, 'outside-secret');
    await mkdir(outsideDir, { recursive: true });
    const secretFile = path.join(outsideDir, 'keep.txt');
    await writeFile(secretFile, 'do not delete', 'utf8');

    // Direct storage traversal attempts must fail without touching outsideDir
    await expect(storage.stageApproachDir(approachesRoot, '../outside-secret')).rejects.toThrow(
      LeetxError,
    );
    await expect(storage.stageApproachDir(approachesRoot, '..')).rejects.toThrow(LeetxError);
    await expect(storage.stageApproachDir(approachesRoot, 'a/b')).rejects.toThrow(LeetxError);
    await expect(
      storage.removeStagedApproachDir(approachesRoot, path.join(approachesRoot, '../outside-secret')),
    ).rejects.toThrow(LeetxError);
    expect(await readFile(secretFile, 'utf8')).toBe('do not delete');

    // Symlinked approach directory must be rejected by both storage and ApproachManager
    const symlinkApproachDir = path.join(approachesRoot, 'evil-link');
    await symlink(outsideDir, symlinkApproachDir);

    await expect(storage.stageApproachDir(approachesRoot, 'evil-link')).rejects.toThrow(LeetxError);
    await expect(approaches.removeApproach(1, 'evil-link')).rejects.toThrow(LeetxError);
    expect(await readFile(secretFile, 'utf8')).toBe('do not delete');

    // ApproachManager also rejects traversal identifiers before touching filesystem
    await expect(approaches.addApproach({ problemIdentifier: 1, name: '../escape' })).rejects.toThrow(
      InvalidIdentifierError,
    );
    await expect(approaches.removeApproach(1, '../outside-secret')).rejects.toThrow(
      InvalidIdentifierError,
    );
  });

  it('rolls back metadata when removeApproach fails mid-operation', async () => {
    const { storage, approaches, problems } = await makeTempWorkspace();
    await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
      activate: true,
    });

    // Simulate failure when staging approach directory for deletion
    const spyDelete = vi
      .spyOn(storage, 'stageApproachDir')
      .mockRejectedValueOnce(new Error('Simulated deletion failure'));

    await expect(approaches.removeApproach(1, 'hashmap')).rejects.toThrow(
      'Simulated deletion failure',
    );
    spyDelete.mockRestore();

    const detailsAfterDeleteFail = await problems.getProblemDetails(1);
    const stateAfterDeleteFail = await storage.readState();
    expect(detailsAfterDeleteFail.metadata.activeApproach).toBe('hashmap');
    expect(stateAfterDeleteFail.activeApproach).toBe('hashmap');
    expect(detailsAfterDeleteFail.approaches.map((a) => a.name)).toEqual(['hashmap']);

    // Simulate failure in writeState after writeProblem
    const spyState = vi
      .spyOn(storage, 'writeState')
      .mockRejectedValueOnce(new Error('Simulated state write failure'));

    await expect(approaches.removeApproach(1, 'hashmap')).rejects.toThrow(
      'Simulated state write failure',
    );
    spyState.mockRestore();

    const detailsAfterStateFail = await problems.getProblemDetails(1);
    expect(detailsAfterStateFail.metadata.activeApproach).toBe('hashmap');
    expect(detailsAfterStateFail.approaches.map((a) => a.name)).toEqual(['hashmap']);
  });

  it('rolls back submission file and manifest when promoteApproach fails mid-operation', async () => {
    const { root, storage, approaches, submissions, problems } = await makeTempWorkspace();
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
    });
    await writeFile(added.solutionFilePath, 'class Solution { /* v1 */ }\n', 'utf8');

    const submissionFile = path.join(
      root,
      'problems',
      '0001-two-sum',
      'submissions',
      'java',
      'Solution.java',
    );
    const manifestFile = path.join(
      root,
      'problems',
      '0001-two-sum',
      'submissions',
      'manifest.json',
    );

    // 1. Fail on writeSubmissionManifest during fresh promote -> new submission file must be cleaned up
    const spyManifest = vi
      .spyOn(storage, 'writeSubmissionManifest')
      .mockRejectedValueOnce(new Error('Manifest write failed'));

    await expect(
      submissions.promoteApproach({ problemIdentifier: 1, approachName: 'hashmap', language: 'java' }),
    ).rejects.toThrow('Manifest write failed');
    spyManifest.mockRestore();

    expect(await pathExists(submissionFile)).toBe(false);
    expect(await pathExists(manifestFile)).toBe(false);

    // 2. Fail on writeApproach during fresh promote -> both manifest and submission file rolled back
    const spyApproach = vi
      .spyOn(storage, 'writeApproach')
      .mockRejectedValueOnce(new Error('Approach write failed'));

    await expect(
      submissions.promoteApproach({ problemIdentifier: 1, approachName: 'hashmap', language: 'java' }),
    ).rejects.toThrow('Approach write failed');
    spyApproach.mockRestore();

    expect(await pathExists(submissionFile)).toBe(false);
    expect(await pathExists(manifestFile)).toBe(false);
    const detailsUnchanged = await problems.getProblemDetails(1);
    expect(detailsUnchanged.approaches[0]?.isSubmissionCandidate).toBe(false);

    // 3. Succeed once, then fail on overwrite -> previous submission content must be restored
    await submissions.promoteApproach({ problemIdentifier: 1, approachName: 'hashmap', language: 'java' });
    await writeFile(added.solutionFilePath, 'class Solution { /* v2 */ }\n', 'utf8');

    const spyManifestOverwrite = vi
      .spyOn(storage, 'writeSubmissionManifest')
      .mockRejectedValueOnce(new Error('Overwrite manifest failed'));

    await expect(
      submissions.promoteApproach({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'java',
        overwrite: true,
      }),
    ).rejects.toThrow('Overwrite manifest failed');
    spyManifestOverwrite.mockRestore();

    expect(await readFile(submissionFile, 'utf8')).toBe('class Solution { /* v1 */ }\n');
  });

  it('rejects non-boolean overwrite values in direct SubmissionManager calls', async () => {
    const { approaches, submissions } = await makeTempWorkspace();
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
    });
    await writeFile(added.solutionFilePath, 'class Solution { /* original */ }\n', 'utf8');
    const promoted = await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
    });

    await writeFile(added.solutionFilePath, 'class Solution { /* new */ }\n', 'utf8');
    await expect(
      submissions.promoteApproach({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'java',
        overwrite: 'yes' as unknown as boolean,
      }),
    ).rejects.toThrow(ConflictError);
    expect(await readFile(promoted.submissionFilePath, 'utf8')).toBe(
      'class Solution { /* original */ }\n',
    );
  });

  it('maintains promotion consistency when displacing approaches and marking removed approaches stale', async () => {
    const { root, storage, approaches, submissions, problems } = await makeTempWorkspace();

    const bruteJava = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'brute-force',
      language: 'java',
      activate: true,
    });
    const brutePy = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'brute-force',
      language: 'python3',
    });
    const hashJava = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
    });

    await writeFile(bruteJava.solutionFilePath, '// brute java', 'utf8');
    await writeFile(brutePy.solutionFilePath, '# brute py', 'utf8');
    await writeFile(hashJava.solutionFilePath, '// hash java', 'utf8');

    // Promote brute-force in java and python3
    await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'brute-force',
      language: 'java',
    });
    await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'brute-force',
      language: 'python3',
    });

    // Displace java only with hashmap -> brute-force remains candidate because it owns python3
    const displaced = await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      overwrite: true,
    });
    expect(displaced.displacedApproach).toBe('brute-force');

    const details1 = await problems.getProblemDetails(1);
    const bruteMeta1 = details1.approaches.find((a) => a.name === 'brute-force');
    const hashMeta1 = details1.approaches.find((a) => a.name === 'hashmap');
    expect(bruteMeta1?.isSubmissionCandidate).toBe(true);
    expect(bruteMeta1?.languages.java?.status).toBe('stub');
    expect(bruteMeta1?.languages.python3?.status).toBe('submitted');
    expect(hashMeta1?.isSubmissionCandidate).toBe(true);
    expect(hashMeta1?.languages.java?.status).toBe('submitted');

    // Now promote hashmap in python3 too -> brute-force owns nothing and isSubmissionCandidate clears
    await approaches.addApproach({ problemIdentifier: 1, name: 'hashmap', language: 'python3' });
    await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      overwrite: true,
    });

    const details2 = await problems.getProblemDetails(1);
    const bruteMeta2 = details2.approaches.find((a) => a.name === 'brute-force');
    expect(bruteMeta2?.isSubmissionCandidate).toBe(false);
    expect(bruteMeta2?.languages.python3?.status).toBe('stub');

    // Removing promoted approach hashmap marks its manifest entries stale while keeping files
    const removed = await approaches.removeApproach(1, 'hashmap');
    expect(removed.staleSubmissionLanguages).toEqual(['java', 'python3']);

    const details3 = await problems.getProblemDetails(1);
    expect(details3.submissions.every((s) => s.stale === true)).toBe(true);
    expect(
      await pathExists(
        path.join(root, 'problems', '0001-two-sum', 'submissions', 'java', 'Solution.java'),
      ),
    ).toBe(true);
    expect(
      (await storage.readSubmissionManifest(path.join(root, 'problems', '0001-two-sum', 'submissions')))
        .entries.java?.staleReason,
    ).toContain('hashmap');
  });

  it('keeps resolveSolutionFile pure wrt state.json and updates state only on activateContext', async () => {
    const { storage, approaches } = await makeTempWorkspace();
    await approaches.addApproach({
      problemIdentifier: 1,
      name: 'brute-force',
      language: 'java',
      activate: true,
    });
    await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'python3',
    });

    const before = await storage.readState();
    expect(before.activeApproach).toBe('brute-force');

    const resolved = await approaches.resolveSolutionFile({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
    });
    expect(resolved.filePath).toContain(path.join('hashmap', 'python3', 'solution.py'));

    // State must be unchanged after pure resolveSolutionFile
    const afterResolve = await storage.readState();
    expect(afterResolve.activeApproach).toBe('brute-force');

    // Explicit activateContext updates state.json
    await approaches.activateContext(1, 'hashmap', 'python3');
    const afterActivate = await storage.readState();
    expect(afterActivate.activeApproach).toBe('hashmap');
    expect(afterActivate.activeLanguage).toBe('python3');
  });
});
