import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProblemSignature } from '../../config/schema.js';
import { LeetxError } from '../../core/errors.js';
import {
  resolveExecutable,
  runProcess,
  type ProcessRunOptions,
  type ProcessRunResult,
} from '../../utils/process.js';
import type {
  CompileResult,
  ExecuteRequest,
  ExecuteResult,
  GeneratedHarness,
  HarnessRequest,
  LanguageAdapter,
  ToolchainStatus,
  ToolchainToolCheck,
} from '../language.interface.js';

export const JAVA_SUPPORTED_TYPES = [
  'int',
  'long',
  'double',
  'boolean',
  'String',
  'int[]',
  'int[][]',
  'String[]',
  'List<Integer>',
  'List<String>',
] as const;

export type JavaSupportedType = (typeof JAVA_SUPPORTED_TYPES)[number];

interface JavaTypeMapping {
  readonly classLiteral: string;
  readonly converterKey: JavaSupportedType;
}

const JAVA_TYPE_MAP = new Map<string, JavaTypeMapping>([
  ['int', { classLiteral: 'int.class', converterKey: 'int' }],
  ['long', { classLiteral: 'long.class', converterKey: 'long' }],
  ['double', { classLiteral: 'double.class', converterKey: 'double' }],
  ['boolean', { classLiteral: 'boolean.class', converterKey: 'boolean' }],
  ['String', { classLiteral: 'String.class', converterKey: 'String' }],
  ['int[]', { classLiteral: 'int[].class', converterKey: 'int[]' }],
  ['int[][]', { classLiteral: 'int[][].class', converterKey: 'int[][]' }],
  ['String[]', { classLiteral: 'String[].class', converterKey: 'String[]' }],
  ['List<Integer>', { classLiteral: 'java.util.List.class', converterKey: 'List<Integer>' }],
  ['List<String>', { classLiteral: 'java.util.List.class', converterKey: 'List<String>' }],
]);

const JAVA_IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const JAVA_KEYWORDS = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const',
  'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float',
  'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native',
  'new', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'strictfp',
  'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'try', 'void',
  'volatile', 'while', 'true', 'false', 'null', 'var', 'record', 'sealed', 'permits', 'yield',
  '_',
]);

export const JAVA_HARNESS_FILE_NAME = 'LeetxHarness.java';
export const JAVA_HARNESS_CLASS_NAME = 'LeetxHarness';
export const JAVA_COMPILE_TIMEOUT_MS = 30_000;
export const JAVA_JVM_FLAGS = [
  '-Xmx256m',
  '-XX:+UseSerialGC',
  '-XX:TieredStopAtLevel=1',
] as const;

export interface JavaProbeDeps {
  readonly resolveExecutable: (command: string) => Promise<string | null>;
  readonly runProcess: (
    command: string,
    args: readonly string[],
    options?: ProcessRunOptions,
  ) => Promise<ProcessRunResult>;
  readonly timeoutMs?: number | undefined;
}

const DEFAULT_JAVA_PROBE_DEPS: JavaProbeDeps = {
  resolveExecutable,
  runProcess,
  timeoutMs: 3000,
};

function firstLine(res: ProcessRunResult): string | undefined {
  const combined = [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n');
  return combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
}

/**
 * Strips // comments, /* comments, and string/char literals so package/class checks
 * are not confused by comments or literals.
 */
export function stripJavaCommentsAndLiterals(source: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      out.push(' ');
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      out.push(' ');
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out.push(' ');
      continue;
    }

    out.push(ch ?? '');
    i += 1;
  }
  return out.join('');
}

export function validateJavaIdentifier(name: string, label: string): string {
  const trimmed = name.trim();
  if (!JAVA_IDENTIFIER_REGEX.test(trimmed)) {
    throw new LeetxError(
      'INVALID_IDENTIFIER',
      `Invalid Java ${label} "${name}": must match ${JAVA_IDENTIFIER_REGEX.source}.`,
    );
  }
  if (JAVA_KEYWORDS.has(trimmed)) {
    throw new LeetxError(
      'INVALID_IDENTIFIER',
      `Invalid Java ${label} "${name}": Java reserved keyword is not allowed.`,
    );
  }
  return trimmed;
}

export function validateJavaSignature(signature: ProblemSignature): {
  readonly className: 'Solution';
  readonly methodName: string;
  readonly params: readonly { readonly name: string; readonly type: JavaSupportedType }[];
  readonly returnType: JavaSupportedType;
} {
  if (signature.kind !== 'function') {
    throw new LeetxError(
      'UNSUPPORTED_SIGNATURE_TYPE',
      `Java runner supports only function-style problems ("design" problems are not supported). Supported Java types: ${JAVA_SUPPORTED_TYPES.join(', ')}.`,
    );
  }

  const className = (signature.className ?? 'Solution').trim();
  if (className !== 'Solution') {
    throw new LeetxError(
      'UNSUPPORTED_SIGNATURE_TYPE',
      `Java runner requires className "Solution", received "${className}".`,
    );
  }

  const methodName = validateJavaIdentifier(signature.methodName, 'method name');

  const params = signature.params.map((p) => {
    const mapping = JAVA_TYPE_MAP.get(p.type);
    if (!mapping) {
      throw new LeetxError(
        'UNSUPPORTED_SIGNATURE_TYPE',
        `Unsupported Java parameter type "${p.type}" for "${p.name}". Supported Java types: ${JAVA_SUPPORTED_TYPES.join(', ')}.`,
      );
    }
    return { name: p.name, type: mapping.converterKey };
  });

  const retMapping = JAVA_TYPE_MAP.get(signature.returnType);
  if (!retMapping) {
    throw new LeetxError(
      'UNSUPPORTED_SIGNATURE_TYPE',
      `Unsupported Java return type "${signature.returnType}". Supported Java types: ${JAVA_SUPPORTED_TYPES.join(', ')}.`,
    );
  }

  return {
    className: 'Solution',
    methodName,
    params,
    returnType: retMapping.converterKey,
  };
}

export function validateJavaSource(sourceCode: string): void {
  const stripped = stripJavaCommentsAndLiterals(sourceCode);
  if (/\bpackage\s+[a-zA-Z_][\w.]*\s*;/.test(stripped)) {
    throw new LeetxError(
      'UNSUPPORTED_PACKAGE_DECLARATION',
      'Java solutions must not declare a `package ...;` statement. Remove the package declaration and retry.',
    );
  }
  if (!/\bclass\s+Solution\b/.test(stripped)) {
    throw new LeetxError(
      'MISSING_SOLUTION_CLASS',
      'Java solution file must declare `class Solution`.',
    );
  }
}

export function validateJavaLongPrecision(
  signature: ProblemSignature,
  caseId: string,
  args: readonly unknown[],
  expected: unknown,
): void {
  signature.params.forEach((param, index) => {
    if (param.type === 'long') {
      const value = args[index];
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        throw new LeetxError(
          'UNSAFE_LONG_INTEGER',
          `Test case "${caseId}" parameter "${param.name}" (long) has value "${String(value)}" which is not a safe integer within ±${Number.MAX_SAFE_INTEGER} (2^53 - 1).`,
        );
      }
    }
  });

  if (signature.returnType === 'long') {
    if (typeof expected !== 'number' || !Number.isSafeInteger(expected)) {
      throw new LeetxError(
        'UNSAFE_LONG_INTEGER',
        `Test case "${caseId}" expected return value (long) "${String(expected)}" is not a safe integer within ±${Number.MAX_SAFE_INTEGER} (2^53 - 1).`,
      );
    }
  }
}

export function classifyJavacErrorOrigin(
  stderr: string,
  userEntryFileName = 'Solution.java',
): 'compile' | 'internal' {
  const mentionsHarness = stderr.includes(JAVA_HARNESS_FILE_NAME);
  const mentionsUser = stderr.includes(userEntryFileName);
  if (mentionsHarness && !mentionsUser) {
    return 'internal';
  }
  return 'compile';
}

export function renderJavaHarnessSource(signature: ProblemSignature): string {
  const validated = validateJavaSignature(signature);
  const paramClassLiterals = validated.params
    .map((p) => JAVA_TYPE_MAP.get(p.type)!.classLiteral)
    .join(', ');
  const paramTypeNames = validated.params.map((p) => p.type).join(', ');
  const paramTypeArrayLiterals = validated.params
    .map((p) => JSON.stringify(p.type))
    .join(', ');
  const returnClassLiteral = JAVA_TYPE_MAP.get(validated.returnType)!.classLiteral;

  return `import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public final class ${JAVA_HARNESS_CLASS_NAME} {
    private static final String METHOD_NAME = ${JSON.stringify(validated.methodName)};
    private static final String PARAM_TYPE_DISPLAY = ${JSON.stringify(paramTypeNames)};
    private static final String[] PARAM_TYPE_NAMES = new String[] { ${paramTypeArrayLiterals} };
    private static final Class<?>[] PARAM_CLASSES = new Class<?>[] { ${paramClassLiterals} };
    private static final Class<?> RETURN_CLASS = ${returnClassLiteral};
    private static final String RETURN_TYPE_NAME = ${JSON.stringify(validated.returnType)};

    public static void main(String[] args) {
        if (args.length < 2) {
            System.err.println("Usage: ${JAVA_HARNESS_CLASS_NAME} <nonce> <case-json-file>");
            System.exit(2);
            return;
        }

        // Per-run random nonce prevents accidental collisions with normal stdout, not forgery by malicious user code.
        final String nonce = args[0];
        final String caseFile = args[1];
        final String startPrefix = "@@LEETX_" + nonce + "_START@@";
        final String resultPrefix = "@@LEETX_" + nonce + "_RESULT@@";

        String caseId = "unknown";
        PrintStream realOut = System.out;
        ByteArrayOutputStream userOutBuffer = new ByteArrayOutputStream();
        long startNanos = System.nanoTime();

        try {
            String rawJson = Files.readString(Path.of(caseFile), StandardCharsets.UTF_8);
            Object parsedRoot = new JsonParser(rawJson).parseValue();
            if (!(parsedRoot instanceof Map<?, ?>)) {
                throw new IllegalArgumentException("Case payload must be a JSON object.");
            }
            @SuppressWarnings("unchecked")
            Map<String, Object> root = (Map<String, Object>) parsedRoot;
            Object rawCaseId = root.get("caseId");
            if (!(rawCaseId instanceof String)) {
                throw new IllegalArgumentException("Missing string field 'caseId'.");
            }
            caseId = (String) rawCaseId;

            Object rawArgsObj = root.get("args");
            if (!(rawArgsObj instanceof List<?>)) {
                throw new IllegalArgumentException("Missing array field 'args'.");
            }
            List<?> rawArgs = (List<?>) rawArgsObj;
            if (rawArgs.size() != PARAM_TYPE_NAMES.length) {
                throw new IllegalArgumentException(
                    "Expected " + PARAM_TYPE_NAMES.length + " argument(s), got " + rawArgs.size() + "."
                );
            }

            Object[] convertedArgs = new Object[PARAM_TYPE_NAMES.length];
            for (int i = 0; i < PARAM_TYPE_NAMES.length; i++) {
                convertedArgs[i] = convertArg(rawArgs.get(i), PARAM_TYPE_NAMES[i], i);
            }

            Class<?> solClass = Class.forName("Solution");
            Method targetMethod;
            try {
                targetMethod = solClass.getDeclaredMethod(METHOD_NAME, PARAM_CLASSES);
            } catch (NoSuchMethodException missing) {
                emitResult(realOut, resultPrefix, caseId, false, null, "runtime",
                    "Solution." + METHOD_NAME + "(" + PARAM_TYPE_DISPLAY + ") not found",
                    0.0, "");
                return;
            }
            targetMethod.setAccessible(true);

            if (!RETURN_CLASS.equals(targetMethod.getReturnType())) {
                emitResult(realOut, resultPrefix, caseId, false, null, "runtime",
                    "Solution." + METHOD_NAME + "(" + PARAM_TYPE_DISPLAY + ") return type mismatch: expected "
                        + RETURN_TYPE_NAME + ", got " + targetMethod.getReturnType().getSimpleName(),
                    0.0, "");
                return;
            }

            Constructor<?> ctor = solClass.getDeclaredConstructor();
            ctor.setAccessible(true);
            Object instance = ctor.newInstance();

            realOut.println(startPrefix + "{\\"caseId\\":" + toJsonString(caseId) + "}");
            realOut.flush();

            startNanos = System.nanoTime();
            System.setOut(new PrintStream(userOutBuffer, true, StandardCharsets.UTF_8));
            Object returnValue;
            try {
                returnValue = targetMethod.invoke(instance, convertedArgs);
            } finally {
                System.setOut(realOut);
            }
            double durationMs = (System.nanoTime() - startNanos) / 1_000_000.0;
            String userStdout = userOutBuffer.toString(StandardCharsets.UTF_8);

            emitResult(realOut, resultPrefix, caseId, true, returnValue, null, null, durationMs, userStdout);
        } catch (InvocationTargetException ite) {
            System.setOut(realOut);
            double durationMs = (System.nanoTime() - startNanos) / 1_000_000.0;
            Throwable cause = ite.getCause() != null ? ite.getCause() : ite;
            String msg = cause.getClass().getName() + (cause.getMessage() != null ? ": " + cause.getMessage() : "");
            String userStdout = userOutBuffer.toString(StandardCharsets.UTF_8);
            emitResult(realOut, resultPrefix, caseId, false, null, "runtime", msg, durationMs, userStdout);
        } catch (Throwable err) {
            System.setOut(realOut);
            double durationMs = (System.nanoTime() - startNanos) / 1_000_000.0;
            String msg = err.getClass().getName() + (err.getMessage() != null ? ": " + err.getMessage() : "");
            String userStdout = userOutBuffer.toString(StandardCharsets.UTF_8);
            emitResult(realOut, resultPrefix, caseId, false, null, "runtime", msg, durationMs, userStdout);
        }
    }

    private static void emitResult(
        PrintStream out,
        String prefix,
        String caseId,
        boolean ok,
        Object actual,
        String errorKind,
        String errorMessage,
        double durationMs,
        String userStdout
    ) {
        StringBuilder sb = new StringBuilder();
        sb.append(prefix);
        sb.append("{\\"caseId\\":").append(toJsonString(caseId));
        sb.append(",\\"ok\\":").append(ok);
        sb.append(",\\"durationMs\\":").append(Math.round(durationMs * 1000.0) / 1000.0);
        sb.append(",\\"userStdout\\":").append(toJsonString(userStdout == null ? "" : userStdout));
        if (ok) {
            sb.append(",\\"actual\\":").append(serializeValue(actual, RETURN_TYPE_NAME));
        } else {
            sb.append(",\\"errorKind\\":").append(toJsonString(errorKind == null ? "runtime" : errorKind));
            sb.append(",\\"errorMessage\\":").append(toJsonString(errorMessage == null ? "Execution failed" : errorMessage));
        }
        sb.append("}");
        out.println(sb.toString());
        out.flush();
    }

    private static Object convertArg(Object raw, String type, int index) {
        switch (type) {
            case "int":
                return toInt(raw, "arg[" + index + "]");
            case "long":
                return toLong(raw, "arg[" + index + "]");
            case "double":
                return toDouble(raw, "arg[" + index + "]");
            case "boolean":
                if (!(raw instanceof Boolean)) {
                    throw new IllegalArgumentException("Expected boolean for arg[" + index + "].");
                }
                return raw;
            case "String":
                if (raw == null) {
                    return null;
                }
                if (!(raw instanceof String)) {
                    throw new IllegalArgumentException("Expected String for arg[" + index + "].");
                }
                return raw;
            case "int[]":
                return toIntArray(raw, "arg[" + index + "]");
            case "int[][]": {
                if (raw == null) {
                    return null;
                }
                if (!(raw instanceof List<?>)) {
                    throw new IllegalArgumentException("Expected array for int[][] arg[" + index + "].");
                }
                List<?> rows = (List<?>) raw;
                int[][] out = new int[rows.size()][];
                for (int r = 0; r < rows.size(); r++) {
                    out[r] = toIntArray(rows.get(r), "arg[" + index + "][" + r + "]");
                }
                return out;
            }
            case "String[]": {
                if (raw == null) {
                    return null;
                }
                if (!(raw instanceof List<?>)) {
                    throw new IllegalArgumentException("Expected array for String[] arg[" + index + "].");
                }
                List<?> items = (List<?>) raw;
                String[] out = new String[items.size()];
                for (int i = 0; i < items.size(); i++) {
                    Object item = items.get(i);
                    if (item != null && !(item instanceof String)) {
                        throw new IllegalArgumentException("Expected String element at arg[" + index + "][" + i + "].");
                    }
                    out[i] = (String) item;
                }
                return out;
            }
            case "List<Integer>": {
                if (raw == null) {
                    return null;
                }
                if (!(raw instanceof List<?>)) {
                    throw new IllegalArgumentException("Expected array for List<Integer> arg[" + index + "].");
                }
                List<?> items = (List<?>) raw;
                List<Integer> out = new ArrayList<>(items.size());
                for (int i = 0; i < items.size(); i++) {
                    Object item = items.get(i);
                    out.add(item == null ? null : toInt(item, "arg[" + index + "][" + i + "]"));
                }
                return out;
            }
            case "List<String>": {
                if (raw == null) {
                    return null;
                }
                if (!(raw instanceof List<?>)) {
                    throw new IllegalArgumentException("Expected array for List<String> arg[" + index + "].");
                }
                List<?> items = (List<?>) raw;
                List<String> out = new ArrayList<>(items.size());
                for (int i = 0; i < items.size(); i++) {
                    Object item = items.get(i);
                    if (item != null && !(item instanceof String)) {
                        throw new IllegalArgumentException("Expected String element at arg[" + index + "][" + i + "].");
                    }
                    out.add((String) item);
                }
                return out;
            }
            default:
                throw new IllegalArgumentException("Unsupported type: " + type);
        }
    }

    private static int[] toIntArray(Object raw, String label) {
        if (raw == null) {
            return null;
        }
        if (!(raw instanceof List<?>)) {
            throw new IllegalArgumentException("Expected array for " + label + ".");
        }
        List<?> items = (List<?>) raw;
        int[] out = new int[items.size()];
        for (int i = 0; i < items.size(); i++) {
            out[i] = toInt(items.get(i), label + "[" + i + "]");
        }
        return out;
    }

    private static int toInt(Object raw, String label) {
        if (!(raw instanceof JsonNumber)) {
            throw new IllegalArgumentException("Expected integer for " + label + ".");
        }
        JsonNumber num = (JsonNumber) raw;
        if (num.isDecimal) {
            throw new IllegalArgumentException("Expected integer (not decimal) for " + label + ": " + num.raw);
        }
        try {
            return Integer.parseInt(num.raw);
        } catch (NumberFormatException ex) {
            throw new IllegalArgumentException("Integer out of 32-bit range for " + label + ": " + num.raw);
        }
    }

    private static long toLong(Object raw, String label) {
        if (!(raw instanceof JsonNumber)) {
            throw new IllegalArgumentException("Expected long integer for " + label + ".");
        }
        JsonNumber num = (JsonNumber) raw;
        if (num.isDecimal) {
            throw new IllegalArgumentException("Expected integer (not decimal) for " + label + ": " + num.raw);
        }
        try {
            return Long.parseLong(num.raw);
        } catch (NumberFormatException ex) {
            throw new IllegalArgumentException("Long integer out of 64-bit range for " + label + ": " + num.raw);
        }
    }

    private static double toDouble(Object raw, String label) {
        if (raw instanceof String) {
            String s = (String) raw;
            if ("__LEETX_NAN__".equals(s)) return Double.NaN;
            if ("__LEETX_INF__".equals(s)) return Double.POSITIVE_INFINITY;
            if ("__LEETX_NEG_INF__".equals(s)) return Double.NEGATIVE_INFINITY;
        }
        if (!(raw instanceof JsonNumber)) {
            throw new IllegalArgumentException("Expected number for " + label + ".");
        }
        try {
            return Double.parseDouble(((JsonNumber) raw).raw);
        } catch (NumberFormatException ex) {
            throw new IllegalArgumentException("Invalid double for " + label + ": " + ((JsonNumber) raw).raw);
        }
    }

    private static String serializeValue(Object val, String type) {
        if (val == null) {
            return "null";
        }
        if (val instanceof Boolean || val instanceof Integer || val instanceof Long) {
            return String.valueOf(val);
        }
        if (val instanceof Double) {
            double d = (Double) val;
            if (Double.isNaN(d)) {
                return toJsonString("__LEETX_NAN__");
            }
            if (Double.isInfinite(d)) {
                return toJsonString(d > 0 ? "__LEETX_INF__" : "__LEETX_NEG_INF__");
            }
            return Double.toString(d);
        }
        if (val instanceof String) {
            return toJsonString((String) val);
        }
        if (val instanceof int[]) {
            int[] arr = (int[]) val;
            StringBuilder sb = new StringBuilder("[");
            for (int i = 0; i < arr.length; i++) {
                if (i > 0) sb.append(',');
                sb.append(arr[i]);
            }
            return sb.append(']').toString();
        }
        if (val instanceof int[][]) {
            int[][] grid = (int[][]) val;
            StringBuilder sb = new StringBuilder("[");
            for (int r = 0; r < grid.length; r++) {
                if (r > 0) sb.append(',');
                sb.append(serializeValue(grid[r], "int[]"));
            }
            return sb.append(']').toString();
        }
        if (val instanceof String[]) {
            String[] arr = (String[]) val;
            StringBuilder sb = new StringBuilder("[");
            for (int i = 0; i < arr.length; i++) {
                if (i > 0) sb.append(',');
                sb.append(arr[i] == null ? "null" : toJsonString(arr[i]));
            }
            return sb.append(']').toString();
        }
        if (val instanceof List<?>) {
            List<?> list = (List<?>) val;
            String elemType = "List<String>".equals(type) ? "String" : "int";
            StringBuilder sb = new StringBuilder("[");
            for (int i = 0; i < list.size(); i++) {
                if (i > 0) sb.append(',');
                sb.append(serializeValue(list.get(i), elemType));
            }
            return sb.append(']').toString();
        }
        throw new IllegalStateException("Unsupported return runtime value: " + val.getClass().getName());
    }

    private static String toJsonString(String s) {
        StringBuilder sb = new StringBuilder("\\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\\\\""); break;
                case '\\\\': sb.append("\\\\\\\\"); break;
                case '\\b': sb.append("\\\\b"); break;
                case '\\f': sb.append("\\\\f"); break;
                case '\\n': sb.append("\\\\n"); break;
                case '\\r': sb.append("\\\\r"); break;
                case '\\t': sb.append("\\\\t"); break;
                default:
                    if (c < 0x20) {
                        sb.append(String.format("\\\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        sb.append('"');
        return sb.toString();
    }

    private static final class JsonNumber {
        final String raw;
        final boolean isDecimal;

        JsonNumber(String raw, boolean isDecimal) {
            this.raw = raw;
            this.isDecimal = isDecimal;
        }
    }

    private static final class JsonParser {
        private final String input;
        private int pos = 0;

        JsonParser(String input) {
            this.input = input;
        }

        Object parseValue() {
            Object val = readValue();
            skipWhitespace();
            if (pos != input.length()) {
                throw error("Unexpected trailing character '" + input.charAt(pos) + "'");
            }
            return val;
        }

        private Object readValue() {
            skipWhitespace();
            if (pos >= input.length()) {
                throw error("Unexpected end of JSON input");
            }
            char c = input.charAt(pos);
            if (c == '"') return readString();
            if (c == '[') return readArray();
            if (c == '{') return readObject();
            if (c == 't') return readLiteral("true", Boolean.TRUE);
            if (c == 'f') return readLiteral("false", Boolean.FALSE);
            if (c == 'n') return readLiteral("null", null);
            if (c == '-' || (c >= '0' && c <= '9')) return readNumber();
            throw error("Unexpected character '" + c + "'");
        }

        private Object readLiteral(String literal, Object value) {
            if (!input.startsWith(literal, pos)) {
                throw error("Expected '" + literal + "'");
            }
            pos += literal.length();
            return value;
        }

        private String readString() {
            pos++; // skip opening quote
            StringBuilder sb = new StringBuilder();
            while (pos < input.length()) {
                char c = input.charAt(pos++);
                if (c == '"') {
                    return sb.toString();
                }
                if (c < 0x20) {
                    throw error("Unescaped control character in string");
                }
                if (c == '\\\\') {
                    if (pos >= input.length()) {
                        throw error("Unterminated escape sequence");
                    }
                    char esc = input.charAt(pos++);
                    switch (esc) {
                        case '"': sb.append('"'); break;
                        case '\\\\': sb.append('\\\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\\b'); break;
                        case 'f': sb.append('\\f'); break;
                        case 'n': sb.append('\\n'); break;
                        case 'r': sb.append('\\r'); break;
                        case 't': sb.append('\\t'); break;
                        case 'u':
                            if (pos + 4 > input.length()) {
                                throw error("Incomplete \\\\uXXXX escape");
                            }
                            String hex = input.substring(pos, pos + 4);
                            try {
                                sb.append((char) Integer.parseInt(hex, 16));
                            } catch (NumberFormatException ex) {
                                throw error("Invalid \\\\uXXXX escape: \\\\u" + hex);
                            }
                            pos += 4;
                            break;
                        default:
                            throw error("Invalid escape sequence '\\\\" + esc + "'");
                    }
                } else {
                    sb.append(c);
                }
            }
            throw error("Unterminated JSON string");
        }

        private JsonNumber readNumber() {
            int start = pos;
            boolean isDecimal = false;
            if (input.charAt(pos) == '-') {
                pos++;
            }
            if (pos >= input.length()) {
                throw error("Incomplete number");
            }
            if (input.charAt(pos) == '0') {
                pos++;
                if (pos < input.length() && Character.isDigit(input.charAt(pos))) {
                    throw error("Leading zeroes are not allowed in JSON numbers");
                }
            } else if (input.charAt(pos) >= '1' && input.charAt(pos) <= '9') {
                while (pos < input.length() && Character.isDigit(input.charAt(pos))) {
                    pos++;
                }
            } else {
                throw error("Invalid number");
            }

            if (pos < input.length() && input.charAt(pos) == '.') {
                isDecimal = true;
                pos++;
                if (pos >= input.length() || !Character.isDigit(input.charAt(pos))) {
                    throw error("Expected digit after decimal point");
                }
                while (pos < input.length() && Character.isDigit(input.charAt(pos))) {
                    pos++;
                }
            }

            if (pos < input.length() && (input.charAt(pos) == 'e' || input.charAt(pos) == 'E')) {
                isDecimal = true;
                pos++;
                if (pos < input.length() && (input.charAt(pos) == '+' || input.charAt(pos) == '-')) {
                    pos++;
                }
                if (pos >= input.length() || !Character.isDigit(input.charAt(pos))) {
                    throw error("Expected digit in exponent");
                }
                while (pos < input.length() && Character.isDigit(input.charAt(pos))) {
                    pos++;
                }
            }

            return new JsonNumber(input.substring(start, pos), isDecimal);
        }

        private List<Object> readArray() {
            pos++; // skip '['
            List<Object> list = new ArrayList<>();
            skipWhitespace();
            if (pos < input.length() && input.charAt(pos) == ']') {
                pos++;
                return list;
            }
            while (true) {
                list.add(readValue());
                skipWhitespace();
                if (pos >= input.length()) {
                    throw error("Unterminated array");
                }
                char next = input.charAt(pos++);
                if (next == ']') {
                    return list;
                }
                if (next != ',') {
                    throw error("Expected ',' or ']' in array");
                }
            }
        }

        private Map<String, Object> readObject() {
            pos++; // skip '{'
            Map<String, Object> map = new LinkedHashMap<>();
            skipWhitespace();
            if (pos < input.length() && input.charAt(pos) == '}') {
                pos++;
                return map;
            }
            while (true) {
                skipWhitespace();
                if (pos >= input.length() || input.charAt(pos) != '"') {
                    throw error("Expected string key in object");
                }
                String key = readString();
                skipWhitespace();
                if (pos >= input.length() || input.charAt(pos) != ':') {
                    throw error("Expected ':' after object key");
                }
                pos++;
                map.put(key, readValue());
                skipWhitespace();
                if (pos >= input.length()) {
                    throw error("Unterminated object");
                }
                char next = input.charAt(pos++);
                if (next == '}') {
                    return map;
                }
                if (next != ',') {
                    throw error("Expected ',' or '}' in object");
                }
            }
        }

        private void skipWhitespace() {
            while (pos < input.length()) {
                char c = input.charAt(pos);
                if (c == ' ' || c == '\\t' || c == '\\n' || c == '\\r') {
                    pos++;
                } else {
                    break;
                }
            }
        }

        private IllegalArgumentException error(String message) {
            return new IllegalArgumentException("Malformed JSON at position " + pos + ": " + message);
        }
    }
}
`;
}

export class JavaLanguageAdapter implements LanguageAdapter {
  readonly id = 'java' as const;
  readonly displayName = 'Java';
  readonly fileExtension = '.java';
  readonly defaultEntryFile = 'Solution.java';
  readonly leetcodeSlug = 'java';
  readonly capabilities = {
    compiled: true,
    localExecution: true,
    leetcodeSubmission: false,
    formatter: false,
  } as const;

  private readonly probeDeps: JavaProbeDeps;

  constructor(probeDeps: JavaProbeDeps = DEFAULT_JAVA_PROBE_DEPS) {
    this.probeDeps = probeDeps;
  }

  async detectRuntime(): Promise<ToolchainStatus> {
    const timeoutMs = this.probeDeps.timeoutMs ?? 3000;
    const [javaBin, javacBin] = await Promise.all([
      this.probeDeps.resolveExecutable('java'),
      this.probeDeps.resolveExecutable('javac'),
    ]);

    const [javaRes, javacRes] = await Promise.all([
      javaBin ? this.probeDeps.runProcess(javaBin, ['-version'], { timeoutMs }) : Promise.resolve(null),
      javacBin ? this.probeDeps.runProcess(javacBin, ['-version'], { timeoutMs }) : Promise.resolve(null),
    ]);

    const javaOk = Boolean(javaRes && javaRes.found && !javaRes.timedOut && javaRes.exitCode === 0);
    const javacOk = Boolean(javacRes && javacRes.found && !javacRes.timedOut && javacRes.exitCode === 0);
    const javaVer = javaRes ? firstLine(javaRes) : undefined;
    const javacVer = javacRes ? firstLine(javacRes) : undefined;

    const tools: ToolchainToolCheck[] = [
      { name: 'java', ok: javaOk, path: javaBin ?? undefined, version: javaVer },
      { name: 'javac', ok: javacOk, path: javacBin ?? undefined, version: javacVer },
    ];

    const missingTools: string[] = [];
    if (!javaOk) missingTools.push('java');
    if (!javacOk) missingTools.push('javac');

    let notes: string | undefined;
    if (javaRes?.timedOut || javacRes?.timedOut) {
      notes = 'Java toolchain probe timed out';
    } else if (javaOk && !javacOk) {
      notes = `JRE found (${javaVer ?? 'java'}), but javac compiler is missing`;
    } else if (!javaOk && javacOk) {
      notes = 'javac compiler found, but java runtime is missing';
    }

    return {
      languageId: 'java',
      available: javaOk && javacOk,
      runtimePath: javaBin ?? undefined,
      compilerPath: javacBin ?? undefined,
      version: javacVer ?? javaVer,
      missingTools,
      tools,
      notes,
    };
  }

  generateStarter(signature?: ProblemSignature): string {
    if (!signature) {
      return ['class Solution {', '    // TODO: Implement solve', '}', ''].join('\n');
    }
    const params = signature.params.map((p) => `${p.type} ${p.name}`).join(', ');
    return [
      'class Solution {',
      `    public ${signature.returnType} ${signature.methodName}(${params}) {`,
      '        // TODO: Implement',
      '    }',
      '}',
      '',
    ].join('\n');
  }

  async generateHarness(request: HarnessRequest): Promise<GeneratedHarness> {
    const source = renderJavaHarnessSource(request.signature);
    const entryFile = path.join(request.workDir, JAVA_HARNESS_FILE_NAME);
    await writeFile(entryFile, source, { encoding: 'utf8' });
    return {
      entryFile,
      extraFiles: [],
    };
  }

  async compile(sourceFiles: readonly string[], outDir: string): Promise<CompileResult> {
    const javacBin = await this.probeDeps.resolveExecutable('javac');
    if (!javacBin) {
      throw new LeetxError(
        'TOOLCHAIN_MISSING',
        'Cannot compile Java solution: "javac" was not found on PATH.',
      );
    }

    const res = await this.probeDeps.runProcess(
      javacBin,
      ['-encoding', 'UTF-8', '-proc:none', '-d', outDir, ...sourceFiles],
      { timeoutMs: JAVA_COMPILE_TIMEOUT_MS },
    );

    const success = res.found && !res.timedOut && res.exitCode === 0;
    return {
      success,
      artifactPath: success ? outDir : undefined,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs,
      diagnosticSummary: success
        ? undefined
        : res.timedOut
          ? `Java compilation timed out after ${JAVA_COMPILE_TIMEOUT_MS}ms`
          : res.stderr.trim() || res.stdout.trim() || 'javac failed',
    };
  }

  async execute(request: ExecuteRequest): Promise<ExecuteResult> {
    const javaBin = await this.probeDeps.resolveExecutable('java');
    if (!javaBin) {
      throw new LeetxError(
        'TOOLCHAIN_MISSING',
        'Cannot run Java solution: "java" runtime was not found on PATH.',
      );
    }

    const res = await this.probeDeps.runProcess(
      javaBin,
      [...JAVA_JVM_FLAGS, '-cp', request.artifactOrSourcePath, JAVA_HARNESS_CLASS_NAME],
      {
        cwd: request.workDir,
        stdin: request.stdin,
        timeoutMs: request.timeoutMs,
        maxOutputBytes: request.maxOutputBytes,
      },
    );

    return {
      exitCode: res.exitCode,
      signal: res.signal,
      timedOut: res.timedOut,
      stdoutTruncated: res.stdoutTruncated,
      stderrTruncated: res.stderrTruncated,
      outputLimitExceeded: res.outputLimitExceeded,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs,
    };
  }

  classifyError(
    stderr: string,
    exitCode: number | null,
  ): 'compile' | 'runtime' | 'timeout' | 'unknown' {
    if (stderr.includes('timed out')) {
      return 'timeout';
    }
    if (stderr.includes('error:') && stderr.includes('.java:')) {
      return 'compile';
    }
    if (exitCode !== null && exitCode !== 0) {
      return 'runtime';
    }
    return 'unknown';
  }
}
