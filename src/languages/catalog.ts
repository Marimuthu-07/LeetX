import type { ProblemSignature } from '../config/schema.js';
import { validateJavaSignature } from './adapters/java-harness.js';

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

export interface RenderedStarterResult {
  readonly code: string;
  readonly fallbackNote?: string | undefined;
}

export function renderJavaStarterCode(
  signature?: ProblemSignature,
  headerComment?: string,
): RenderedStarterResult {
  const commentLines = headerComment ? [`// ${headerComment}`] : [];

  if (!signature) {
    return {
      code: [
        ...commentLines,
        'class Solution {',
        '    // TODO: Implement solve',
        '}',
        '',
      ].join('\n'),
    };
  }

  try {
    const validated = validateJavaSignature(signature);
    const needsListImport =
      validated.returnType.startsWith('List<') ||
      validated.params.some((p) => p.type.startsWith('List<'));
    const importLines = needsListImport ? ['import java.util.*;', ''] : [];
    const params = validated.params.map((p) => `${p.type} ${p.name}`).join(', ');
    const bodyLine =
      validated.returnType === 'void'
        ? '        // TODO: Modify input in-place'
        : '        throw new UnsupportedOperationException("Not implemented yet");';

    return {
      code: [
        ...commentLines,
        ...importLines,
        'class Solution {',
        `    public ${validated.returnType} ${validated.methodName}(${params}) {`,
        bodyLine,
        '    }',
        '}',
        '',
      ].join('\n'),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      code: [
        ...commentLines,
        'class Solution {',
        `    // TODO: Implement ${signature.methodName}`,
        '}',
        '',
      ].join('\n'),
      fallbackNote: `Java signature starter fell back to generic stub (${reason})`,
    };
  }
}

export function renderStarterTemplateWithInfo(
  descriptor: LanguageDescriptor,
  options: {
    readonly problemTitle: string;
    readonly problemId: number;
    readonly approachName: string;
    readonly starterSnippet?: string | undefined;
    readonly signature?: ProblemSignature | undefined;
  },
): RenderedStarterResult {
  if (options.starterSnippet && options.starterSnippet.trim().length > 0) {
    return { code: `${options.starterSnippet.trimEnd()}\n` };
  }

  const header = `Problem ${options.problemId}: ${options.problemTitle} (${options.approachName})`;
  const sig = options.signature;
  const methodName = sig?.methodName ?? 'solve';
  const paramNames = sig ? sig.params.map((p) => p.name) : [];

  switch (descriptor.id) {
    case 'java':
      return renderJavaStarterCode(sig, header);
    case 'python3': {
      const pyParams = ['self', ...paramNames].join(', ');
      return {
        code: [
          `# ${header}`,
          'class Solution:',
          `    def ${methodName}(${pyParams}):`,
          '        pass',
          '',
        ].join('\n'),
      };
    }
    case 'cpp':
      return {
        code: [
          `// ${header}`,
          '#include <vector>',
          '',
          'class Solution {',
          'public:',
          `    // TODO: Implement ${methodName}(${paramNames.join(', ')})`,
          '};',
          '',
        ].join('\n'),
      };
    case 'c':
      return {
        code: [
          `// ${header}`,
          '#include <stddef.h>',
          '',
          `// TODO: Implement ${methodName}(${paramNames.join(', ')})`,
          '',
        ].join('\n'),
      };
    case 'javascript':
      return {
        code: [
          `// ${header}`,
          `export function ${methodName}(${paramNames.join(', ')}) {`,
          '  // TODO: Implement',
          '}',
          '',
        ].join('\n'),
      };
    case 'typescript': {
      const tsParams = paramNames.map((name) => `${name}: unknown`).join(', ');
      return {
        code: [
          `// ${header}`,
          `export function ${methodName}(${tsParams}): unknown {`,
          '  // TODO: Implement',
          '  return undefined;',
          '}',
          '',
        ].join('\n'),
      };
    }
    case 'csharp':
      return {
        code: [
          `// ${header}`,
          'public class Solution {',
          `    // TODO: Implement ${methodName}(${paramNames.join(', ')})`,
          '}',
          '',
        ].join('\n'),
      };
    case 'go':
      return {
        code: [
          `// ${header}`,
          'package solution',
          '',
          `// TODO: Implement ${methodName}(${paramNames.join(', ')})`,
          '',
        ].join('\n'),
      };
    default:
      return { code: `// ${header}\n` };
  }
}

/**
 * Generates an isolated, starter solution template for a problem/approach/language.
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
  return renderStarterTemplateWithInfo(descriptor, options).code;
}
