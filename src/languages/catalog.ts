import type { ProblemSignature } from './language.interface.js';

export interface LanguageDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly fileExtension: string;
  readonly defaultEntryFile: string;
  readonly leetcodeSlug: string;
  readonly aliases: readonly string[];
}

export const SUPPORTED_LANGUAGES: readonly LanguageDescriptor[] = [
  {
    id: 'java',
    displayName: 'Java',
    fileExtension: '.java',
    defaultEntryFile: 'Solution.java',
    leetcodeSlug: 'java',
    aliases: ['java'],
  },
  {
    id: 'python3',
    displayName: 'Python 3',
    fileExtension: '.py',
    defaultEntryFile: 'solution.py',
    leetcodeSlug: 'python3',
    aliases: ['python', 'py', 'py3', 'python3'],
  },
  {
    id: 'cpp',
    displayName: 'C++',
    fileExtension: '.cpp',
    defaultEntryFile: 'solution.cpp',
    leetcodeSlug: 'cpp',
    aliases: ['c++', 'cpp', 'cxx'],
  },
  {
    id: 'c',
    displayName: 'C',
    fileExtension: '.c',
    defaultEntryFile: 'solution.c',
    leetcodeSlug: 'c',
    aliases: ['c'],
  },
  {
    id: 'javascript',
    displayName: 'JavaScript',
    fileExtension: '.js',
    defaultEntryFile: 'solution.js',
    leetcodeSlug: 'javascript',
    aliases: ['js', 'node', 'javascript'],
  },
  {
    id: 'typescript',
    displayName: 'TypeScript',
    fileExtension: '.ts',
    defaultEntryFile: 'solution.ts',
    leetcodeSlug: 'typescript',
    aliases: ['ts', 'typescript'],
  },
  {
    id: 'csharp',
    displayName: 'C#',
    fileExtension: '.cs',
    defaultEntryFile: 'Solution.cs',
    leetcodeSlug: 'csharp',
    aliases: ['cs', 'c#', 'dotnet', 'csharp'],
  },
  {
    id: 'go',
    displayName: 'Go',
    fileExtension: '.go',
    defaultEntryFile: 'solution.go',
    leetcodeSlug: 'golang',
    aliases: ['go', 'golang'],
  },
];

const BY_ID_OR_ALIAS = new Map<string, LanguageDescriptor>();
for (const lang of SUPPORTED_LANGUAGES) {
  BY_ID_OR_ALIAS.set(lang.id.toLowerCase(), lang);
  for (const alias of lang.aliases) {
    BY_ID_OR_ALIAS.set(alias.toLowerCase(), lang);
  }
}

export function resolveLanguageDescriptor(rawLanguage: string): LanguageDescriptor | undefined {
  return BY_ID_OR_ALIAS.get(rawLanguage.trim().toLowerCase());
}

/**
 * Generates an isolated, starter solution template for a problem/approach/language.
 * Execution/test harnesses are deferred to Phase 3 & 4.
 */
export function renderStarterTemplate(
  descriptor: LanguageDescriptor,
  options: {
    readonly problemTitle: string;
    readonly problemId: number;
    readonly approachName: string;
    readonly starterSnippet?: string | undefined;
    readonly signature?: ProblemSignature | undefined;
  },
): string {
  if (options.starterSnippet && options.starterSnippet.trim().length > 0) {
    return `${options.starterSnippet.trimEnd()}\n`;
  }

  const header = `Problem ${options.problemId}: ${options.problemTitle} (${options.approachName})`;
  const methodName = options.signature?.methodName ?? 'solve';

  switch (descriptor.id) {
    case 'java':
      return [
        `// ${header}`,
        'class Solution {',
        `    // TODO: Implement ${methodName}`,
        '}',
        '',
      ].join('\n');
    case 'python3':
      return [
        `# ${header}`,
        'class Solution:',
        `    def ${methodName}(self):`,
        '        pass',
        '',
      ].join('\n');
    case 'cpp':
      return [
        `// ${header}`,
        '#include <vector>',
        '',
        'class Solution {',
        'public:',
        `    // TODO: Implement ${methodName}`,
        '};',
        '',
      ].join('\n');
    case 'c':
      return [
        `// ${header}`,
        '#include <stddef.h>',
        '',
        `// TODO: Implement ${methodName}`,
        '',
      ].join('\n');
    case 'javascript':
      return [
        `// ${header}`,
        `export function ${methodName}() {`,
        '  // TODO: Implement',
        '}',
        '',
      ].join('\n');
    case 'typescript':
      return [
        `// ${header}`,
        `export function ${methodName}(): unknown {`,
        '  // TODO: Implement',
        '  return undefined;',
        '}',
        '',
      ].join('\n');
    case 'csharp':
      return [
        `// ${header}`,
        'public class Solution {',
        `    // TODO: Implement ${methodName}`,
        '}',
        '',
      ].join('\n');
    case 'go':
      return [
        `// ${header}`,
        'package solution',
        '',
        `// TODO: Implement ${methodName}`,
        '',
      ].join('\n');
    default:
      return `// ${header}\n`;
  }
}
