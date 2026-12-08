import type { ProblemSignature } from '../../config/schema.js';
import {
  formatSupportedTypes,
  SUPPORTED_PARAM_TYPES,
  SUPPORTED_SIGNATURE_TYPES,
  validateLanguageIdentifier,
  validateWhitelistedSignature,
  type SupportedParamType,
  type SupportedSignatureType,
  type ValidatedSignature,
} from './shared.js';

export const JAVA_SUPPORTED_PARAM_TYPES = SUPPORTED_PARAM_TYPES;
export const JAVA_SUPPORTED_TYPES = SUPPORTED_SIGNATURE_TYPES;

export type JavaSupportedParamType = SupportedParamType;
export type JavaSupportedType = SupportedSignatureType;

export function formatSupportedJavaTypes(): string {
  return formatSupportedTypes();
}

interface JavaTypeMapping {
  readonly classLiteral: string;
  readonly key: JavaSupportedType;
}

const JAVA_TYPE_MAP = new Map<string, JavaTypeMapping>([
  ['int', { classLiteral: 'int.class', key: 'int' }],
  ['long', { classLiteral: 'long.class', key: 'long' }],
  ['double', { classLiteral: 'double.class', key: 'double' }],
  ['boolean', { classLiteral: 'boolean.class', key: 'boolean' }],
  ['char', { classLiteral: 'char.class', key: 'char' }],
  ['String', { classLiteral: 'String.class', key: 'String' }],
  ['int[]', { classLiteral: 'int[].class', key: 'int[]' }],
  ['long[]', { classLiteral: 'long[].class', key: 'long[]' }],
  ['double[]', { classLiteral: 'double[].class', key: 'double[]' }],
  ['boolean[]', { classLiteral: 'boolean[].class', key: 'boolean[]' }],
  ['char[]', { classLiteral: 'char[].class', key: 'char[]' }],
  ['String[]', { classLiteral: 'String[].class', key: 'String[]' }],
  ['int[][]', { classLiteral: 'int[][].class', key: 'int[][]' }],
  ['String[][]', { classLiteral: 'String[][].class', key: 'String[][]' }],
  ['char[][]', { classLiteral: 'char[][].class', key: 'char[][]' }],
  ['List<Integer>', { classLiteral: 'java.util.List.class', key: 'List<Integer>' }],
  ['List<String>', { classLiteral: 'java.util.List.class', key: 'List<String>' }],
  ['List<List<Integer>>', { classLiteral: 'java.util.List.class', key: 'List<List<Integer>>' }],
  ['List<List<String>>', { classLiteral: 'java.util.List.class', key: 'List<List<String>>' }],
  ['ListNode', { classLiteral: 'ListNode.class', key: 'ListNode' }],
  ['TreeNode', { classLiteral: 'TreeNode.class', key: 'TreeNode' }],
  ['void', { classLiteral: 'void.class', key: 'void' }],
]);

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
export const JAVA_TYPES_FILE_NAME = 'LeetxTypes.java';

export type ValidatedJavaSignature = ValidatedSignature;

export function validateJavaIdentifier(name: string, label: string): string {
  return validateLanguageIdentifier(name, label, JAVA_KEYWORDS, 'Java');
}

export function validateJavaSignature(signature: ProblemSignature): ValidatedJavaSignature {
  return validateWhitelistedSignature(signature, {
    languageLabel: 'Java',
    keywords: JAVA_KEYWORDS,
  });
}

export function renderLeetxTypesSource(options: {
  readonly usesListNode: boolean;
  readonly usesTreeNode: boolean;
}): string {
  const parts: string[] = [];

  if (options.usesListNode) {
    parts.push(
      'class ListNode {',
      '    public int val;',
      '    public ListNode next;',
      '    public ListNode() {}',
      '    public ListNode(int val) { this.val = val; }',
      '    public ListNode(int val, ListNode next) { this.val = val; this.next = next; }',
      '}',
    );
  }

  if (options.usesTreeNode) {
    if (parts.length > 0) {
      parts.push('');
    }
    parts.push(
      'class TreeNode {',
      '    public int val;',
      '    public TreeNode left;',
      '    public TreeNode right;',
      '    public TreeNode() {}',
      '    public TreeNode(int val) { this.val = val; }',
      '    public TreeNode(int val, TreeNode left, TreeNode right) {',
      '        this.val = val;',
      '        this.left = left;',
      '        this.right = right;',
      '    }',
      '}',
    );
  }

  parts.push('');
  return parts.join('\n');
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
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedList;
import java.util.List;
import java.util.Map;
import java.util.Queue;
import java.util.Set;

public final class ${JAVA_HARNESS_CLASS_NAME} {
    private static final String METHOD_NAME = ${JSON.stringify(validated.methodName)};
    private static final String PARAM_TYPE_DISPLAY = ${JSON.stringify(paramTypeNames)};
    private static final String[] PARAM_TYPE_NAMES = new String[] { ${paramTypeArrayLiterals} };
    private static final Class<?>[] PARAM_CLASSES = new Class<?>[] { ${paramClassLiterals} };
    private static final Class<?> RETURN_CLASS = ${returnClassLiteral};
    private static final String RETURN_TYPE_NAME = ${JSON.stringify(validated.returnType)};
    private static final String EFFECTIVE_RETURN_TYPE_NAME = ${JSON.stringify(validated.effectiveReturnType)};
    private static final int MUTATED_PARAM_INDEX = ${validated.mutatedParamIndex};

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

            Object actualValue = MUTATED_PARAM_INDEX >= 0
                ? convertedArgs[MUTATED_PARAM_INDEX]
                : returnValue;

            emitResult(realOut, resultPrefix, caseId, true, actualValue, null, null, durationMs, userStdout);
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
            sb.append(",\\"actual\\":").append(serializeValue(actual, EFFECTIVE_RETURN_TYPE_NAME));
        } else {
            sb.append(",\\"errorKind\\":").append(toJsonString(errorKind == null ? "runtime" : errorKind));
            sb.append(",\\"errorMessage\\":").append(toJsonString(errorMessage == null ? "Execution failed" : errorMessage));
        }
        sb.append("}");
        out.println(sb.toString());
        out.flush();
    }

    private static Object convertArg(Object raw, String type, int index) {
        String label = "arg[" + index + "]";
        switch (type) {
            case "int":
                return toInt(raw, label);
            case "long":
                return toLong(raw, label);
            case "double":
                return toDouble(raw, label);
            case "boolean":
                return toBoolean(raw, label);
            case "char":
                return toChar(raw, label);
            case "String":
                return toStringVal(raw, label);
            case "int[]":
                return toIntArray(raw, label);
            case "long[]":
                return toLongArray(raw, label);
            case "double[]":
                return toDoubleArray(raw, label);
            case "boolean[]":
                return toBooleanArray(raw, label);
            case "char[]":
                return toCharArray(raw, label);
            case "String[]":
                return toStringArray(raw, label);
            case "int[][]": {
                if (raw == null) return null;
                if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for int[][] " + label + ".");
                List<?> rows = (List<?>) raw;
                int[][] out = new int[rows.size()][];
                for (int r = 0; r < rows.size(); r++) {
                    out[r] = toIntArray(rows.get(r), label + "[" + r + "]");
                }
                return out;
            }
            case "String[][]": {
                if (raw == null) return null;
                if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for String[][] " + label + ".");
                List<?> rows = (List<?>) raw;
                String[][] out = new String[rows.size()][];
                for (int r = 0; r < rows.size(); r++) {
                    out[r] = toStringArray(rows.get(r), label + "[" + r + "]");
                }
                return out;
            }
            case "char[][]": {
                if (raw == null) return null;
                if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for char[][] " + label + ".");
                List<?> rows = (List<?>) raw;
                char[][] out = new char[rows.size()][];
                for (int r = 0; r < rows.size(); r++) {
                    out[r] = toCharArray(rows.get(r), label + "[" + r + "]");
                }
                return out;
            }
            case "List<Integer>":
                return toIntList(raw, label);
            case "List<String>":
                return toStringList(raw, label);
            case "List<List<Integer>>": {
                if (raw == null) return null;
                if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for List<List<Integer>> " + label + ".");
                List<?> rows = (List<?>) raw;
                List<List<Integer>> out = new ArrayList<>(rows.size());
                for (int r = 0; r < rows.size(); r++) {
                    out.add(toIntList(rows.get(r), label + "[" + r + "]"));
                }
                return out;
            }
            case "List<List<String>>": {
                if (raw == null) return null;
                if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for List<List<String>> " + label + ".");
                List<?> rows = (List<?>) raw;
                List<List<String>> out = new ArrayList<>(rows.size());
                for (int r = 0; r < rows.size(); r++) {
                    out.add(toStringList(rows.get(r), label + "[" + r + "]"));
                }
                return out;
            }
${validated.usesListNode ? '            case "ListNode":\n                return toListNode(raw, label);' : ''}
${validated.usesTreeNode ? '            case "TreeNode":\n                return toTreeNode(raw, label);' : ''}
            default:
                throw new IllegalArgumentException("Unsupported type: " + type);
        }
    }

    private static boolean toBoolean(Object raw, String label) {
        if (!(raw instanceof Boolean)) {
            throw new IllegalArgumentException("Expected boolean for " + label + ".");
        }
        return (Boolean) raw;
    }

    private static char toChar(Object raw, String label) {
        if (!(raw instanceof String)) {
            throw new IllegalArgumentException("Expected 1-character string for char " + label + ".");
        }
        String s = (String) raw;
        if (s.length() != 1) {
            throw new IllegalArgumentException("Expected 1-character string for char " + label + ", got length " + s.length() + ".");
        }
        return s.charAt(0);
    }

    private static String toStringVal(Object raw, String label) {
        if (raw == null) return null;
        if (!(raw instanceof String)) {
            throw new IllegalArgumentException("Expected String for " + label + ".");
        }
        return (String) raw;
    }

    private static int[] toIntArray(Object raw, String label) {
        if (raw == null) return null;
        if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for " + label + ".");
        List<?> items = (List<?>) raw;
        int[] out = new int[items.size()];
        for (int i = 0; i < items.size(); i++) {
            out[i] = toInt(items.get(i), label + "[" + i + "]");
        }
        return out;
    }

    private static long[] toLongArray(Object raw, String label) {
        if (raw == null) return null;
        if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for " + label + ".");
        List<?> items = (List<?>) raw;
        long[] out = new long[items.size()];
        for (int i = 0; i < items.size(); i++) {
            out[i] = toLong(items.get(i), label + "[" + i + "]");
        }
        return out;
    }

    private static double[] toDoubleArray(Object raw, String label) {
        if (raw == null) return null;
        if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for " + label + ".");
        List<?> items = (List<?>) raw;
        double[] out = new double[items.size()];
        for (int i = 0; i < items.size(); i++) {
            out[i] = toDouble(items.get(i), label + "[" + i + "]");
        }
        return out;
    }

    private static boolean[] toBooleanArray(Object raw, String label) {
        if (raw == null) return null;
        if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for " + label + ".");
        List<?> items = (List<?>) raw;
        boolean[] out = new boolean[items.size()];
        for (int i = 0; i < items.size(); i++) {
            out[i] = toBoolean(items.get(i), label + "[" + i + "]");
        }
        return out;
    }

    private static char[] toCharArray(Object raw, String label) {
        if (raw == null) return null;
        if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for " + label + ".");
        List<?> items = (List<?>) raw;
        char[] out = new char[items.size()];
        for (int i = 0; i < items.size(); i++) {
            out[i] = toChar(items.get(i), label + "[" + i + "]");
        }
        return out;
    }

    private static String[] toStringArray(Object raw, String label) {
        if (raw == null) return null;
        if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for " + label + ".");
        List<?> items = (List<?>) raw;
        String[] out = new String[items.size()];
        for (int i = 0; i < items.size(); i++) {
            out[i] = toStringVal(items.get(i), label + "[" + i + "]");
        }
        return out;
    }

    private static List<Integer> toIntList(Object raw, String label) {
        if (raw == null) return null;
        if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for List<Integer> " + label + ".");
        List<?> items = (List<?>) raw;
        List<Integer> out = new ArrayList<>(items.size());
        for (int i = 0; i < items.size(); i++) {
            Object item = items.get(i);
            out.add(item == null ? null : toInt(item, label + "[" + i + "]"));
        }
        return out;
    }

    private static List<String> toStringList(Object raw, String label) {
        if (raw == null) return null;
        if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for List<String> " + label + ".");
        List<?> items = (List<?>) raw;
        List<String> out = new ArrayList<>(items.size());
        for (int i = 0; i < items.size(); i++) {
            out.add(toStringVal(items.get(i), label + "[" + i + "]"));
        }
        return out;
    }

${validated.usesListNode ? renderListNodeHelpers() : ''}
${validated.usesTreeNode ? renderTreeNodeHelpers() : ''}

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
            if ("ListNode".equals(type) || "TreeNode".equals(type)) {
                return "[]";
            }
            return "null";
        }
        if (val instanceof Boolean || val instanceof Integer || val instanceof Long) {
            return String.valueOf(val);
        }
        if (val instanceof Character) {
            return toJsonString(String.valueOf((Character) val));
        }
        if (val instanceof Double) {
            double d = (Double) val;
            if (Double.isNaN(d)) return toJsonString("__LEETX_NAN__");
            if (Double.isInfinite(d)) return toJsonString(d > 0 ? "__LEETX_INF__" : "__LEETX_NEG_INF__");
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
        if (val instanceof long[]) {
            long[] arr = (long[]) val;
            StringBuilder sb = new StringBuilder("[");
            for (int i = 0; i < arr.length; i++) {
                if (i > 0) sb.append(',');
                sb.append(arr[i]);
            }
            return sb.append(']').toString();
        }
        if (val instanceof double[]) {
            double[] arr = (double[]) val;
            StringBuilder sb = new StringBuilder("[");
            for (int i = 0; i < arr.length; i++) {
                if (i > 0) sb.append(',');
                sb.append(serializeValue(Double.valueOf(arr[i]), "double"));
            }
            return sb.append(']').toString();
        }
        if (val instanceof boolean[]) {
            boolean[] arr = (boolean[]) val;
            StringBuilder sb = new StringBuilder("[");
            for (int i = 0; i < arr.length; i++) {
                if (i > 0) sb.append(',');
                sb.append(arr[i]);
            }
            return sb.append(']').toString();
        }
        if (val instanceof char[]) {
            char[] arr = (char[]) val;
            StringBuilder sb = new StringBuilder("[");
            for (int i = 0; i < arr.length; i++) {
                if (i > 0) sb.append(',');
                sb.append(toJsonString(String.valueOf(arr[i])));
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
        if (val instanceof int[][]) {
            int[][] grid = (int[][]) val;
            StringBuilder sb = new StringBuilder("[");
            for (int r = 0; r < grid.length; r++) {
                if (r > 0) sb.append(',');
                sb.append(serializeValue(grid[r], "int[]"));
            }
            return sb.append(']').toString();
        }
        if (val instanceof String[][]) {
            String[][] grid = (String[][]) val;
            StringBuilder sb = new StringBuilder("[");
            for (int r = 0; r < grid.length; r++) {
                if (r > 0) sb.append(',');
                sb.append(serializeValue(grid[r], "String[]"));
            }
            return sb.append(']').toString();
        }
        if (val instanceof char[][]) {
            char[][] grid = (char[][]) val;
            StringBuilder sb = new StringBuilder("[");
            for (int r = 0; r < grid.length; r++) {
                if (r > 0) sb.append(',');
                sb.append(serializeValue(grid[r], "char[]"));
            }
            return sb.append(']').toString();
        }
        if (val instanceof List<?>) {
            List<?> list = (List<?>) val;
            String elemType;
            if ("List<List<Integer>>".equals(type)) {
                elemType = "List<Integer>";
            } else if ("List<List<String>>".equals(type)) {
                elemType = "List<String>";
            } else if ("List<String>".equals(type)) {
                elemType = "String";
            } else {
                elemType = "int";
            }
            StringBuilder sb = new StringBuilder("[");
            for (int i = 0; i < list.size(); i++) {
                if (i > 0) sb.append(',');
                sb.append(serializeValue(list.get(i), elemType));
            }
            return sb.append(']').toString();
        }
${validated.usesListNode ? '        if (val instanceof ListNode) return serializeListNode((ListNode) val);' : ''}
${validated.usesTreeNode ? '        if (val instanceof TreeNode) return serializeTreeNode((TreeNode) val);' : ''}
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

function renderListNodeHelpers(): string {
  return `
    private static ListNode toListNode(Object raw, String label) {
        if (raw == null) return null;
        if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for ListNode " + label + ".");
        List<?> items = (List<?>) raw;
        ListNode dummy = new ListNode(0);
        ListNode tail = dummy;
        for (int i = 0; i < items.size(); i++) {
            tail.next = new ListNode(toInt(items.get(i), label + "[" + i + "]"));
            tail = tail.next;
        }
        return dummy.next;
    }

    private static String serializeListNode(ListNode head) {
        Set<ListNode> visited = Collections.newSetFromMap(new IdentityHashMap<>());
        StringBuilder sb = new StringBuilder("[");
        ListNode cur = head;
        boolean first = true;
        while (cur != null) {
            if (!visited.add(cur)) {
                throw new IllegalStateException("Cycle detected while serializing ListNode output");
            }
            if (!first) sb.append(',');
            first = false;
            sb.append(cur.val);
            cur = cur.next;
        }
        return sb.append(']').toString();
    }`;
}

function renderTreeNodeHelpers(): string {
  return `
    private static TreeNode toTreeNode(Object raw, String label) {
        if (raw == null) return null;
        if (!(raw instanceof List<?>)) throw new IllegalArgumentException("Expected array for TreeNode " + label + ".");
        List<?> items = (List<?>) raw;
        if (items.isEmpty() || items.get(0) == null) return null;
        TreeNode root = new TreeNode(toInt(items.get(0), label + "[0]"));
        Queue<TreeNode> queue = new LinkedList<>();
        queue.add(root);
        int i = 1;
        while (!queue.isEmpty() && i < items.size()) {
            TreeNode node = queue.poll();
            if (i < items.size()) {
                Object leftVal = items.get(i++);
                if (leftVal != null) {
                    node.left = new TreeNode(toInt(leftVal, label + "[" + (i - 1) + "]"));
                    queue.add(node.left);
                }
            }
            if (i < items.size()) {
                Object rightVal = items.get(i++);
                if (rightVal != null) {
                    node.right = new TreeNode(toInt(rightVal, label + "[" + (i - 1) + "]"));
                    queue.add(node.right);
                }
            }
        }
        return root;
    }

    private static String serializeTreeNode(TreeNode root) {
        if (root == null) return "[]";
        Set<TreeNode> visited = Collections.newSetFromMap(new IdentityHashMap<>());
        List<Integer> out = new ArrayList<>();
        Queue<TreeNode> queue = new LinkedList<>();
        queue.add(root);
        visited.add(root);
        while (!queue.isEmpty()) {
            TreeNode node = queue.poll();
            if (node == null) {
                out.add(null);
                continue;
            }
            out.add(node.val);
            if (node.left != null) {
                if (!visited.add(node.left)) {
                    throw new IllegalStateException("Cycle detected while serializing TreeNode output");
                }
                queue.add(node.left);
            } else {
                queue.add(null);
            }
            if (node.right != null) {
                if (!visited.add(node.right)) {
                    throw new IllegalStateException("Cycle detected while serializing TreeNode output");
                }
                queue.add(node.right);
            } else {
                queue.add(null);
            }
        }
        int end = out.size();
        while (end > 0 && out.get(end - 1) == null) {
            end--;
        }
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < end; i++) {
            if (i > 0) sb.append(',');
            Integer v = out.get(i);
            sb.append(v == null ? "null" : v);
        }
        return sb.append(']').toString();
    }`;
}
