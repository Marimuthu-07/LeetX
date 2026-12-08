import type { ProblemSignature } from '../../config/schema.js';
import { LeetxError } from '../../core/errors.js';
import type { ProcessRunOptions, ProcessRunResult } from '../../utils/process.js';

export interface ProcessProbeDeps {
  readonly resolveExecutable: (command: string) => Promise<string | null>;
  readonly runProcess: (
    command: string,
    args: readonly string[],
    options?: ProcessRunOptions,
  ) => Promise<ProcessRunResult>;
  readonly timeoutMs?: number | undefined;
}

export function firstProbeLine(res: ProcessRunResult): string | undefined {
  const combined = [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n');
  return combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
}

export function classifyHarnessStderrOrigin(
  stderr: string,
  generatedFileNames: readonly string[],
  userEntryFileName: string,
): 'internal' | 'user' {
  const mentionsGenerated = generatedFileNames.some((file) => stderr.includes(file));
  const mentionsUser = stderr.includes(userEntryFileName);
  if (mentionsGenerated && !mentionsUser) {
    return 'internal';
  }
  return 'user';
}

export const SUPPORTED_PARAM_TYPES = [
  'int',
  'long',
  'double',
  'boolean',
  'char',
  'String',
  'int[]',
  'long[]',
  'double[]',
  'boolean[]',
  'char[]',
  'String[]',
  'int[][]',
  'String[][]',
  'char[][]',
  'List<Integer>',
  'List<String>',
  'List<List<Integer>>',
  'List<List<String>>',
  'ListNode',
  'TreeNode',
] as const;

export const SUPPORTED_SIGNATURE_TYPES = [...SUPPORTED_PARAM_TYPES, 'void'] as const;

export type SupportedParamType = (typeof SUPPORTED_PARAM_TYPES)[number];
export type SupportedSignatureType = (typeof SUPPORTED_SIGNATURE_TYPES)[number];

export const SUPPORTED_PARAM_TYPE_SET = new Set<string>(SUPPORTED_PARAM_TYPES);
export const SUPPORTED_SIGNATURE_TYPE_SET = new Set<string>(SUPPORTED_SIGNATURE_TYPES);

export const ARRAY_SIGNATURE_TYPES = new Set<string>([
  'int[]',
  'long[]',
  'double[]',
  'boolean[]',
  'char[]',
  'String[]',
  'int[][]',
  'String[][]',
  'char[][]',
]);

export const MUTABLE_SIGNATURE_TYPES = new Set<string>([
  ...ARRAY_SIGNATURE_TYPES,
  'List<Integer>',
  'List<String>',
  'List<List<Integer>>',
  'List<List<String>>',
  'ListNode',
  'TreeNode',
]);

export const IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function formatSupportedTypes(): string {
  return SUPPORTED_SIGNATURE_TYPES.join(', ');
}

export interface ValidatedSignature {
  readonly className: 'Solution';
  readonly methodName: string;
  readonly params: readonly { readonly name: string; readonly type: SupportedParamType }[];
  readonly returnType: SupportedSignatureType;
  readonly mutatedParamIndex: number;
  readonly effectiveReturnType: SupportedParamType;
  readonly usesListNode: boolean;
  readonly usesTreeNode: boolean;
}

export function validateLanguageIdentifier(
  name: string,
  label: string,
  keywords: ReadonlySet<string>,
  languageLabel: string,
): string {
  const trimmed = name.trim();
  if (!IDENTIFIER_REGEX.test(trimmed)) {
    throw new LeetxError(
      'INVALID_IDENTIFIER',
      `Invalid ${languageLabel} ${label} "${name}": must match ${IDENTIFIER_REGEX.source}.`,
    );
  }
  if (keywords.has(trimmed)) {
    throw new LeetxError(
      'INVALID_IDENTIFIER',
      `Invalid ${languageLabel} ${label} "${name}": ${languageLabel} reserved keyword is not allowed.`,
    );
  }
  return trimmed;
}

export function validateWhitelistedSignature(
  signature: ProblemSignature,
  options: {
    readonly languageLabel: string;
    readonly keywords: ReadonlySet<string>;
    readonly validateParamNames?: boolean;
  },
): ValidatedSignature {
  const { languageLabel, keywords, validateParamNames = false } = options;

  if (signature.kind !== 'function') {
    throw new LeetxError(
      'UNSUPPORTED_SIGNATURE_TYPE',
      `${languageLabel} runner supports only function-style problems ("design" problems are not supported). Supported ${languageLabel} types: ${formatSupportedTypes()}.`,
    );
  }

  const className = (signature.className ?? 'Solution').trim();
  if (className !== 'Solution') {
    throw new LeetxError(
      'UNSUPPORTED_SIGNATURE_TYPE',
      `${languageLabel} runner requires className "Solution", received "${className}". Supported ${languageLabel} types: ${formatSupportedTypes()}.`,
    );
  }

  const methodName = validateLanguageIdentifier(
    signature.methodName,
    'method name',
    keywords,
    languageLabel,
  );

  const params = signature.params.map((p) => {
    const paramName = validateParamNames
      ? validateLanguageIdentifier(p.name, 'parameter name', keywords, languageLabel)
      : p.name;

    if (p.type === 'void' || !SUPPORTED_PARAM_TYPE_SET.has(p.type)) {
      throw new LeetxError(
        'UNSUPPORTED_SIGNATURE_TYPE',
        `Unsupported ${languageLabel} parameter type "${p.type}" for "${p.name}". Supported ${languageLabel} types: ${formatSupportedTypes()}.`,
      );
    }
    return { name: paramName, type: p.type as SupportedParamType };
  });

  if (!SUPPORTED_SIGNATURE_TYPE_SET.has(signature.returnType)) {
    throw new LeetxError(
      'UNSUPPORTED_SIGNATURE_TYPE',
      `Unsupported ${languageLabel} return type "${signature.returnType}". Supported ${languageLabel} types: ${formatSupportedTypes()}.`,
    );
  }

  const returnType = signature.returnType as SupportedSignatureType;
  let mutatedParamIndex = -1;
  let effectiveReturnType: SupportedParamType;

  if (returnType === 'void') {
    if (signature.mutates !== undefined) {
      mutatedParamIndex = params.findIndex((p) => p.name === signature.mutates);
      if (mutatedParamIndex === -1) {
        throw new LeetxError(
          'UNSUPPORTED_SIGNATURE_TYPE',
          `Signature specifies mutates="${signature.mutates}", which does not match any parameter. Supported ${languageLabel} types: ${formatSupportedTypes()}.`,
        );
      }
      const targetType = params[mutatedParamIndex]!.type;
      if (!MUTABLE_SIGNATURE_TYPES.has(targetType)) {
        throw new LeetxError(
          'UNSUPPORTED_SIGNATURE_TYPE',
          `Cannot use mutates="${signature.mutates}" on non-mutable type "${targetType}"; expected an array or List type. Supported ${languageLabel} types: ${formatSupportedTypes()}.`,
        );
      }
      effectiveReturnType = targetType;
    } else {
      mutatedParamIndex = params.findIndex((p) => MUTABLE_SIGNATURE_TYPES.has(p.type));
      if (mutatedParamIndex === -1) {
        throw new LeetxError(
          'UNSUPPORTED_SIGNATURE_TYPE',
          `${languageLabel} "void" return type requires --mutates <param> or at least one mutable array/List parameter. Supported ${languageLabel} types: ${formatSupportedTypes()}.`,
        );
      }
      effectiveReturnType = params[mutatedParamIndex]!.type;
    }
  } else {
    if (signature.mutates !== undefined) {
      throw new LeetxError(
        'UNSUPPORTED_SIGNATURE_TYPE',
        `Signature specifies mutates="${signature.mutates}" with non-void return type "${returnType}". Supported ${languageLabel} types: ${formatSupportedTypes()}.`,
      );
    }
    effectiveReturnType = returnType as SupportedParamType;
  }

  const usesListNode =
    params.some((p) => p.type === 'ListNode') || returnType === 'ListNode';
  const usesTreeNode =
    params.some((p) => p.type === 'TreeNode') || returnType === 'TreeNode';

  return {
    className: 'Solution',
    methodName,
    params,
    returnType,
    mutatedParamIndex,
    effectiveReturnType,
    usesListNode,
    usesTreeNode,
  };
}

function assertSafeLongNumber(value: unknown, context: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new LeetxError(
      'UNSAFE_LONG_INTEGER',
      `${context} has value "${String(value)}" which is not a safe integer within ±${Number.MAX_SAFE_INTEGER} (2^53 - 1).`,
    );
  }
}

function assertSafeLongArray(value: unknown, context: string): void {
  if (value === null) {
    return;
  }
  if (!Array.isArray(value)) {
    throw new LeetxError('UNSAFE_LONG_INTEGER', `${context} expected an array for long[].`);
  }
  value.forEach((item, idx) => {
    assertSafeLongNumber(item, `${context}[${idx}]`);
  });
}

export function validateSignatureLongPrecision(
  validated: ValidatedSignature,
  caseId: string,
  args: readonly unknown[],
  expected: unknown,
): void {
  validated.params.forEach((param, index) => {
    if (param.type === 'long') {
      assertSafeLongNumber(
        args[index],
        `Test case "${caseId}" parameter "${param.name}" (long)`,
      );
    } else if (param.type === 'long[]') {
      assertSafeLongArray(
        args[index],
        `Test case "${caseId}" parameter "${param.name}" (long[])`,
      );
    }
  });

  if (validated.effectiveReturnType === 'long') {
    assertSafeLongNumber(expected, `Test case "${caseId}" expected return value (long)`);
  } else if (validated.effectiveReturnType === 'long[]') {
    assertSafeLongArray(expected, `Test case "${caseId}" expected value (long[])`);
  }
}
