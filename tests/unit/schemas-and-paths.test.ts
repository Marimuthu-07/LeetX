import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ApproachMetadataSchema,
  ProblemMetadataSchema,
  WorkspaceConfigSchema,
} from '../../src/config/schema.js';
import { InvalidIdentifierError } from '../../src/core/errors.js';
import {
  formatProblemDirName,
  formatValidatedProblemDirName,
  resolveProblemSubdirs,
  slugify,
  validateApproachName,
  validateEntryFileName,
  validateProblemSlugInput,
} from '../../src/utils/paths.js';

describe('path helpers', () => {
  it('slugifies titles consistently', () => {
    expect(slugify('Two Sum')).toBe('two-sum');
    expect(slugify('  Valid Parentheses!!  ')).toBe('valid-parentheses');
    expect(slugify('3Sum Closest (Medium)')).toBe('3sum-closest-medium');
    expect(slugify('---')).toBe('problem');
  });

  it('formats zero-padded problem directory names', () => {
    expect(formatProblemDirName(1, 'Two Sum')).toBe('0001-two-sum');
    expect(formatProblemDirName(704, 'binary-search')).toBe('0704-binary-search');
    expect(formatProblemDirName(12345, 'huge-id', 4)).toBe('12345-huge-id');
  });

  it('resolves problem subdirectories from configured layout', () => {
    const subdirs = resolveProblemSubdirs('/tmp/ws/problems/0001-two-sum', {
      problemsDir: 'problems',
      approachesDir: 'my-approaches',
      submissionsDir: 'my-submissions',
      testsDir: 'my-tests',
    });

    expect(subdirs.approachesDir).toBe(path.join('/tmp/ws/problems/0001-two-sum', 'my-approaches'));
    expect(subdirs.submissionsDir).toBe(path.join('/tmp/ws/problems/0001-two-sum', 'my-submissions'));
    expect(subdirs.testsDir).toBe(path.join('/tmp/ws/problems/0001-two-sum', 'my-tests'));
  });

  it('validates approach names strictly and rejects traversal/unsafe characters', () => {
    expect(validateApproachName('hashmap')).toBe('hashmap');
    expect(validateApproachName('brute-force')).toBe('brute-force');
    expect(validateApproachName('Brute Force')).toBe('brute-force');
    expect(validateApproachName('hash_map')).toBe('hash-map');

    const invalidInputs = [
      '',
      '   ',
      '.',
      '..',
      '../evil',
      'a/b',
      'a\\b',
      'foo/../bar',
      'a.b',
      '.hidden',
      '-leading',
      'trailing-',
      'a--b',
      'bad$name',
      'bad\0name',
    ];
    for (const bad of invalidInputs) {
      expect(() => validateApproachName(bad)).toThrow(InvalidIdentifierError);
    }
  });

  it('validates entryFile strictly as a single filename without normalization', () => {
    expect(validateEntryFileName('Solution.java')).toBe('Solution.java');
    expect(validateEntryFileName('solution.py')).toBe('solution.py');
    expect(validateEntryFileName('my_sol-2.cpp')).toBe('my_sol-2.cpp');

    const invalidEntryFiles = [
      '',
      '   ',
      ' Solution.java',
      'Solution.java ',
      '.',
      '..',
      '.hidden',
      '../Solution.java',
      '..\\Solution.java',
      'foo..bar',
      'sub/Solution.java',
      'sub\\Solution.java',
      '/etc/passwd',
      '\\Windows\\System32\\cmd.exe',
      'C:Solution.java',
      'C:\\Solution.java',
      'Solution\0.java',
      'Solution\n.java',
    ];
    for (const bad of invalidEntryFiles) {
      expect(() => validateEntryFileName(bad)).toThrow();
      expect(() =>
        ApproachMetadataSchema.parse({
          name: 'hashmap',
          displayName: 'Hash Map',
          languages: {
            java: { entryFile: bad, status: 'stub' },
          },
          createdAt: '2026-12-07T12:00:00.000Z',
          updatedAt: '2026-12-07T12:00:00.000Z',
        }),
      ).toThrow();
    }
  });

  it('validates problem slugs strictly without breaking slugify() compatibility', () => {
    expect(validateProblemSlugInput({ id: 1, title: 'Two Sum' })).toEqual({
      title: 'Two Sum',
      slug: 'two-sum',
    });
    expect(validateProblemSlugInput({ id: 15, title: '3Sum (Medium)' })).toEqual({
      title: '3Sum (Medium)',
      slug: '3sum-medium',
    });
    expect(validateProblemSlugInput({ id: 42 })).toEqual({
      title: 'Problem 42',
      slug: 'problem-42',
    });
    expect(formatValidatedProblemDirName(1, 'two-sum')).toBe('0001-two-sum');

    expect(() => validateProblemSlugInput({ id: 1, title: '' })).toThrow(InvalidIdentifierError);
    expect(() => validateProblemSlugInput({ id: 1, title: '   ' })).toThrow(InvalidIdentifierError);
    expect(() => validateProblemSlugInput({ id: 1, title: '---' })).toThrow(InvalidIdentifierError);
    expect(() => validateProblemSlugInput({ id: 1, title: '../..' })).toThrow(
      InvalidIdentifierError,
    );
    expect(() => validateProblemSlugInput({ id: 1, slug: '../escape' })).toThrow(
      InvalidIdentifierError,
    );
    expect(() => validateProblemSlugInput({ id: 1, slug: 'a.b' })).toThrow(InvalidIdentifierError);
    expect(() => validateProblemSlugInput({ id: 1, slug: '' })).toThrow(InvalidIdentifierError);
  });
});

describe('Zod metadata schemas', () => {
  const now = '2026-12-07T12:00:00.000Z';

  it('validates workspace config with defaults', () => {
    const parsed = WorkspaceConfigSchema.parse({
      createdAt: now,
      updatedAt: now,
    });

    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.defaultLanguage).toBe('java');
    expect(parsed.directories.problemsDir).toBe('problems');
  });

  it('validates problem metadata and rejects invalid slugs or IDs', () => {
    const valid = ProblemMetadataSchema.parse({
      id: 1,
      frontendId: '1',
      slug: 'two-sum',
      title: 'Two Sum',
      difficulty: 'easy',
      source: { provider: 'local' },
      createdAt: now,
      updatedAt: now,
    });

    expect(valid.status).toBe('unstarted');
    expect(valid.revision.count).toBe(0);

    expect(() =>
      ProblemMetadataSchema.parse({
        id: -5,
        frontendId: '1',
        slug: 'Invalid Slug',
        title: 'Bad',
        difficulty: 'easy',
        source: { provider: 'local' },
        createdAt: now,
        updatedAt: now,
      }),
    ).toThrow();
  });

  it('validates approach metadata', () => {
    const approach = ApproachMetadataSchema.parse({
      name: 'hashmap',
      displayName: 'Hash Map',
      complexity: { time: 'O(n)', space: 'O(n)' },
      languages: {
        java: { entryFile: 'Solution.java', status: 'stub' },
      },
      createdAt: now,
      updatedAt: now,
    });

    expect(approach.languages.java?.entryFile).toBe('Solution.java');
    expect(approach.mistakes).toEqual([]);
  });
});
